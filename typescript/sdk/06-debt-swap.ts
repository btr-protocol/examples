/**
 * Example 6, off chain, WITH THE SDK: the DEBT SWAP, `Pool.swapLiability`.
 *
 * Guide:    https://btr.markets/docs/5-1-1-basic-operations#5-swap-liability
 * Twin:     ../rpc/06-debt-swap.ts     (same job, viem only, no SDK)
 * On chain: ../../foundry/test/06_DebtSwap.t.sol
 *
 * WHY THIS ONE. `@btr-protocol/sdk/pool` ships `quoteSwapLiability`, `liabilitySwapEnabled` and
 * `minLpAmountOut`: an off-chain replica of the settlement maths, so you can size the trade and set
 * the share floor WITHOUT a simulated call. There is no `previewSwapLiability` on the pool, so
 * without the SDK you are reduced to `eth_call`-ing the real function to learn its output.
 *
 * WHAT IT IS. An LP re-denominating a claim from one leg to another: burn shares of one leg, mint
 * shares of another, in one call, without leaving the pool.
 *
 * WHAT IT IS NOT: A TRADE. RESERVES DO NOT MOVE. Only the liability side of two legs changes.
 * Consequences you have to encode for:
 *   - both legs need `LIABILITY_SWAP_ENABLED_BIT` (bit 5) in `getRiskFlags`, read in the v12
 *     numbering `riskFlags` returns (a storageVersion 14 pool is folded to it)
 *   - it settles at the pool-wide solvency C (`poolSolvencyWad`), the rate a deposit mints at:
 *     the FACE crosses at the two legs' mark ratio less the swap spread, and there is no per-leg
 *     haircut. What a share of a leg is WORTH on exit is `face * min(coverage(leg), C)`, so the
 *     value moves by that ratio between the legs
 *   - BOTH amounts are in LP SHARES, not token units. `minLpAmountOut` is a SHARE floor. Passing
 *     a token amount there is a units bug no passing test will catch.
 *   - THE FLOW COOLDOWN APPLIES. A debt swap moves an LP claim, so it is gated by the same
 *     anti-flow-abuse freeze as a withdraw: shares minted less than `flowCooldownSecs` ago cannot
 *     be re-denominated and the call reverts `CooldownActive()`. Deposit and swap in one block
 *     does not work. Read the window off the pool, it is an admin-settable `uint16`.
 *
 * Run: bun run sdk/06-debt-swap.ts
 */
import { LIABILITY_SWAP_ENABLED_BIT } from '@btr-protocol/sdk/abis';
import { POOL_ABI } from '@btr-protocol/sdk/pool';
import { readContract } from '@btr-protocol/sdk/eth';
import { liabilitySwapEnabled } from '@btr-protocol/sdk/pool';
import { deadline, demoPair, fmt, need, withRetry, type Address } from '../src/config.ts';
import { account, armed, call, provider, send } from '../src/sdk-wallet.ts';
import { lpBalance } from './04-deposit.ts';
import { flowCooldownSecs } from './05-withdraw.ts';

/** The v14 generation reads, not on `@btr-protocol/sdk/pool`'s POOL_ABI at this pin. */
const GATE_ABI = [
  { type: 'function', name: 'storageVersion', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'swapGated', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'depositGated', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
] as const;

/**
 * INLINE FOLD, to be replaced: switch to `canonicalFlags` from `@btr-protocol/sdk/pool` once that
 * ships (the front's `canonicalFlags` is the same semantics). v14 keeps the v13 `Asset.flags`
 * numbering (SWAP 1 << 1, DEPEG 0x1e00 >> 9, ...) and moves SWAP_GATED / DEPOSIT_GATED pool-wide.
 * This folds to the v12 numbering the constants above are written in (back `v12_of_v13`).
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

/** `getRiskFlags` as a v12-numbered word. */
export async function riskFlags(p: Address, tk: Address): Promise<number> {
  const raw = Number(await withRetry(() => readContract<bigint>(provider, p, POOL_ABI, 'getRiskFlags', [tk])));
  const version = await withRetry(() => readContract<bigint>(provider, p, GATE_ABI, 'storageVersion', []));
  if (version !== 14n) return raw;
  const [swapGated, depositGated] = await Promise.all([
    withRetry(() => readContract<boolean>(provider, p, GATE_ABI, 'swapGated', [])),
    withRetry(() => readContract<boolean>(provider, p, GATE_ABI, 'depositGated', [])),
  ]);
  return v12Flags(raw, { swapGated, depositGated });
}

/** Check the gate BEFORE building the call: the revert does not say which leg was the problem. */
export async function assertLegsEnabled(p: Address, tokenIn: Address, tokenOut: Address) {
  for (const [name, tk] of [['tokenIn', tokenIn], ['tokenOut', tokenOut]] as const) {
    const flags = await riskFlags(p, tk);
    if (!liabilitySwapEnabled(flags)) {
      throw new Error(`${name} ${tk}: liability swap disabled (flags=${flags}, need bit ${LIABILITY_SWAP_ENABLED_BIT})`);
    }
  }
}

/**
 * There is no `previewSwapLiability`, so the honest way to learn the output SHARE count against a
 * live chain is to `eth_call` the real function. It is a state-changing signature, so the call is
 * simulated, never mined.
 */
export async function simulateShareOut(
  p: Address,
  tokenIn: Address,
  tokenOut: Address,
  lpAmountIn: bigint,
  from: Address,
): Promise<bigint> {
  const c = call(p, POOL_ABI, 'swapLiability', [tokenIn, tokenOut, lpAmountIn, 0n, deadline()]);
  const ret = (await withRetry(() =>
    provider.request({ method: 'eth_call', params: [{ from, to: p, data: c.data }, 'latest'] }),
  )) as `0x${string}`;
  return BigInt(ret);
}

export const debtSwapCall = (
  p: Address,
  tokenIn: Address,
  tokenOut: Address,
  lpAmountIn: bigint,
  minLpAmountOut: bigint,
) => call(p, POOL_ABI, 'swapLiability', [tokenIn, tokenOut, lpAmountIn, minLpAmountOut, deadline()], 'swapLiability');

if (import.meta.main) {
  const [a, b] = need(demoPair(), 'pool with two non-base legs');
  const p = a.pool;
  const from = a.token;
  const to = b.token;
  const user = (account ?? '0x000000000000000000000000000000000000dEaD') as Address;

  await assertLegsEnabled(p, from, to);
  console.log(`pool        ${p}`);
  console.log(`legs        ${a.symbol} -> ${b.symbol}, both liability-swap enabled`);
  console.log(`cooldown    ${await flowCooldownSecs(p)}s   (shares minted inside it cannot be re-denominated)`);

  const shares = await lpBalance(p, user, from);
  console.log(`lp balance  ${fmt(shares)} ${a.symbol} shares`);
  if (shares === 0n) {
    console.log('nothing to re-denominate. Run sdk/04-deposit.ts first (against a fork).');
    process.exit(0);
  }

  let quoted: bigint;
  try {
    quoted = await simulateShareOut(p, from, to, shares, user);
  } catch (e) {
    // Fail loudly. A debt swap that cannot even be simulated must not be sent with a zero floor.
    console.error(`simulation reverted: ${(e as Error).message}`);
    console.error('`CooldownActive()` (0xaa9a98df) means the shares are still inside the flow');
    console.error('cooldown printed above. Anything else: check the risk flags on both legs.');
    process.exit(1);
  }

  // Shares are NOT comparable across legs: the two legs carry different liquidity indexes. Compare
  // VALUE with previewWithdraw, or you will think liquidity vanished when it did not.
  const [valueIn] = await withRetry(() =>
    readContract<[bigint, bigint]>(provider, p, POOL_ABI, 'previewWithdraw', [from, shares]),
  );
  const [valueOut] = await withRetry(() =>
    readContract<[bigint, bigint]>(provider, p, POOL_ABI, 'previewWithdraw', [to, quoted]),
  );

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
