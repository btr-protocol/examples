/**
 * Example 6, off chain, VANILLA JSON-RPC: the DEBT SWAP, `Pool.swapLiability`, with viem only.
 *
 * Guide:    https://btr.markets/docs/5-1-1-basic-operations#5-swap-liability
 * Twin:     ../sdk/06-debt-swap.ts     (same job, using @btr-protocol/sdk)
 * On chain: ../../foundry/test/06_DebtSwap.t.sol
 *
 * WHAT IT IS. An LP re-denominating a claim from one leg to another: burn shares of one leg, mint
 * shares of another, one call, without leaving the pool.
 *
 * WHAT IT IS NOT: A TRADE. RESERVES DO NOT MOVE. Only the liability side of two legs changes.
 *   - both legs need bit 5 (`LIABILITY_SWAP_ENABLED_BIT`) set in `getRiskFlags`, in the v12
 *     numbering `riskFlags` returns (a storageVersion 14 pool is folded to it)
 *   - it settles at the pool-wide solvency C (`poolSolvencyWad`), the rate a deposit mints at:
 *     the FACE crosses at the two legs' mark ratio less the swap spread, and there is no per-leg
 *     haircut. What a share of a leg is WORTH on exit is `face * min(coverage(leg), C)`, so the
 *     value moves by that ratio between the legs
 *   - BOTH amounts are LP SHARES, not token units. `minLpAmountOut` is a SHARE floor, and shares
 *     are NOT comparable across legs: the two legs carry different liquidity indexes. Compare
 *     VALUE with `previewWithdraw` on each side.
 *   - THE FLOW COOLDOWN APPLIES. A debt swap moves an LP claim, so the same anti-flow-abuse
 *     freeze that gates a withdraw gates this: shares minted less than `flowCooldownSecs` ago
 *     revert `CooldownActive()`. Deposit and swap in one block does not work. Read the window off
 *     the pool, it is an admin-settable `uint16`.
 *
 * THERE IS NO `previewSwapLiability`. The honest way to learn the output share count is to
 * `eth_call` the real function: a state-changing signature simulated, never mined.
 *
 * Run: bun run rpc/06-debt-swap.ts
 */
import { encodeFunctionData } from 'viem';
import { deadline, demoPair, fmt, need, withRetry, type Address } from '../src/config.ts';
import { POOL_ABI, armed, publicClient, send, senderOrPlaceholder, type Call } from '../src/viem-client.ts';
import { lpBalance } from './04-deposit.ts';
import { flowCooldownSecs, previewWithdraw } from './05-withdraw.ts';

export const LIABILITY_SWAP_ENABLED_BIT = 1 << 5;

/**
 * `v12Flags` of a storageVersion 14 leg: v14 keeps the v13 `Asset.flags` numbering (SWAP 1 << 1,
 * COOP 1 << 3, STALE_GRACE 1 << 4, PEGGED 1 << 5, EXOTIC 1 << 6, CLASS_ROWS 1 << 7, KNEE 1 << 8,
 * DEPEG 0x1e00 >> 9) and moves the swap and deposit gates out of the word, pool-wide. Port of the
 * back's `v12_of_v13` plus the gate bits of the front's `v12FlagsOfV13`.
 */
export function v12Flags(f: number, gates: { swapGated: boolean; depositGated: boolean }): number {
  const b = (n: number) => (f >> n) & 1;
  const depeg = (f & 0x1e00) >> 9;
  return (
    (f & 1) | (b(1) << 4) | (b(1) << 5) | (b(2) << 6) | (b(3) << 11) | (b(4) << 2) | (b(5) << 3) |
    (b(6) << 8) | (b(7) << 7) | (b(8) << 1) | (depeg << 12) |
    ((gates.swapGated ? 1 : 0) << 10) | ((gates.depositGated ? 1 : 0) << 9)
  );
}

/** `getRiskFlags` as a v12-numbered word, the numbering every constant in this file is written in. */
export async function riskFlags(p: Address, tk: Address): Promise<number> {
  const raw = Number(await withRetry(() =>
    publicClient.readContract({ address: p, abi: POOL_ABI, functionName: 'getRiskFlags', args: [tk] }),
  ));
  const version = await withRetry(() =>
    publicClient.readContract({ address: p, abi: POOL_ABI, functionName: 'storageVersion' }),
  );
  if (version !== 14n) return raw;
  const [swapGated, depositGated] = await Promise.all([
    withRetry(() => publicClient.readContract({ address: p, abi: POOL_ABI, functionName: 'swapGated' })),
    withRetry(() => publicClient.readContract({ address: p, abi: POOL_ABI, functionName: 'depositGated' })),
  ]);
  return v12Flags(raw, { swapGated, depositGated });
}

/** Check the gate BEFORE building the call: the revert does not say which leg was the problem. */
export async function assertLegsEnabled(p: Address, tokenIn: Address, tokenOut: Address) {
  for (const [name, tk] of [['tokenIn', tokenIn], ['tokenOut', tokenOut]] as const) {
    const flags = await riskFlags(p, tk);
    if (!(flags & LIABILITY_SWAP_ENABLED_BIT)) {
      throw new Error(`${name} ${tk}: liability swap disabled (flags=${flags})`);
    }
  }
}

/** Simulate the real call to learn the output SHARE count. */
export async function simulateShareOut(
  p: Address, tokenIn: Address, tokenOut: Address, lpAmountIn: bigint, from: Address,
) {
  const { result } = await publicClient.simulateContract({
    address: p, abi: POOL_ABI, functionName: 'swapLiability',
    args: [tokenIn, tokenOut, lpAmountIn, 0n, deadline()], account: from,
  });
  return result as bigint;
}

export const debtSwapCall = (
  p: Address, tokenIn: Address, tokenOut: Address, lpAmountIn: bigint, minLpAmountOut: bigint,
): Call => ({
  to: p,
  data: encodeFunctionData({
    abi: POOL_ABI, functionName: 'swapLiability',
    args: [tokenIn, tokenOut, lpAmountIn, minLpAmountOut, deadline()],
  }),
  label: 'swapLiability',
});

if (import.meta.main) {
  const [a, b] = need(demoPair(), 'pool with two non-base legs');
  const p = a.pool;
  const from = a.token;
  const to = b.token;
  const user = senderOrPlaceholder;

  await assertLegsEnabled(p, from, to);
  console.log(`pool        ${p}`);
  console.log(`legs        ${a.symbol} -> ${b.symbol}, both liability-swap enabled`);
  console.log(`cooldown    ${await flowCooldownSecs(p)}s   (shares minted inside it cannot be re-denominated)`);

  const shares = await lpBalance(p, user, from);
  console.log(`lp balance  ${fmt(shares)} ${a.symbol} shares`);
  if (shares === 0n) {
    console.log('nothing to re-denominate. Run rpc/04-deposit.ts first (against a fork).');
    process.exit(0);
  }

  let quoted: bigint;
  try {
    quoted = await simulateShareOut(p, from, to, shares, user);
  } catch (e) {
    console.error(`simulation reverted: ${(e as Error).message.split('\n')[0]}`);
    console.error('`CooldownActive()` (0xaa9a98df) means the shares are still inside the flow');
    console.error('cooldown printed above. Anything else: check the risk flags on both legs.');
    process.exit(1);
  }

  const [valueIn] = await previewWithdraw(p, from, shares);
  const [valueOut] = await previewWithdraw(p, to, quoted);
  const minLpAmountOut = (quoted * 9_990n) / 10_000n; // 10 bps, in SHARES

  console.log(`shares out  ${fmt(quoted)} ${b.symbol} shares  (floor ${fmt(minLpAmountOut)})`);
  console.log(`value in    ${fmt(valueIn, a.decimals)}`);
  console.log(`value out   ${fmt(valueOut, b.decimals)}`);

  await send([debtSwapCall(p, from, to, shares, minLpAmountOut)]);
  if (armed) {
    console.log(`\n${a.symbol} shares ${fmt(await lpBalance(p, user, from))}`);
    console.log(`${b.symbol} shares ${fmt(await lpBalance(p, user, to))}`);
  }
}
