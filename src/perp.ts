/** Limits on aigo Trade and aigo Guard while they are new. Applied on the owner's side before anything is signed. */
export const TRADE_CAPS = { maxPositionUsd: 50, maxLeverage: 3 };

/** aigo's fee on Hyperliquid, a "builder code". `tenthsBp` is in tenths of a basis point: 10 is 0.01%, and 100 (0.1%) is the most allowed. */
export interface TradeFee { builder: `0x${string}`; tenthsBp: number }
/** null means no fee. Before turning it on, the builder wallet needs 100 USDC on Hyperliquid, and the site and docs have to name the fee. */
export const TRADE_FEE: TradeFee | null = null;
export const feeUsd = (fee: TradeFee | null, positionUsd: number) => (fee ? (positionUsd * fee.tenthsBp) / 100_000 : 0);

/**
 * Isolated-margin liquidation estimate. Maintenance margin is half the initial margin at max leverage,
 * as Hyperliquid documents it. Margin tiers, fees and slippage are left out. null when there is none.
 */
export function liquidationPrice(entry: number, dir: 1 | -1, leverage: number, maxLeverage: number): number | null {
  const maintenance = 1 / (2 * maxLeverage);
  const raw = entry - (dir * entry * (1 / leverage - maintenance)) / (1 - maintenance * dir);
  return raw > 0 ? raw : null;
}
