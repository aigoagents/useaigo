import type { Candle, Market } from "./market.ts";
import { liquidationPrice } from "./perp.ts";

export const round = (n: number, digits = 4) => Number(n.toFixed(digits));
/** Keeps useful precision for both BTC and fraction-of-a-cent coins. */
export const roundPrice = (n: number) => Number(n.toPrecision(7));

export function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  return values.slice(1).reduce((prev, v) => v * k + prev * (1 - k), values[0]!);
}

/** Average true range over the last `period` candles, simple mean. */
export function atr(candles: Candle[], period = 14): number {
  const ranges = candles.slice(1).map((c, i) => {
    const prev = candles[i]!.close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  }).slice(-period);
  return ranges.reduce((a, b) => a + b, 0) / ranges.length;
}

export const MIN_CANDLES = 60;

export function analyze(market: Market, candles: Candle[]) {
  const closes = candles.map((c) => c.close);
  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  const gapPct = (fast / slow - 1) * 100;
  const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i]!));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  const trend = Math.abs(gapPct) < 0.25 ? "flat" : gapPct > 0 ? "up" : "down";
  const f = market.fundingAnnualPct;

  const notes: string[] = [];
  if (f >= 30) notes.push("Longs pay a high funding rate, a sign that long positions are crowded.");
  if (f <= -30) notes.push("Shorts pay a high funding rate, a sign that short positions are crowded.");
  if (trend === "up" && f < 0) notes.push("Price trends up while shorts pay funding.");
  if (trend === "down" && f > 0) notes.push("Price trends down while longs still pay funding.");
  if (market.openInterestUsd > 0 && market.volume24hUsd < market.openInterestUsd * 0.2)
    notes.push("Volume is thin compared with open interest, so exits may slip.");

  return {
    coin: market.coin,
    market: market.market,
    markPrice: market.markPrice,
    trend,
    emaGapPct: round(gapPct),
    change24hPct: round(market.change24hPct),
    atrPct: round((atr(candles) / market.markPrice) * 100),
    volatilityAnnualPct: round(Math.sqrt(variance * 24 * 365) * 100, 2),
    fundingAnnualPct: round(f, 2),
    fundingPaidBy: f > 0 ? "longs" : f < 0 ? "shorts" : "nobody",
    openInterestUsd: Math.round(market.openInterestUsd),
    volume24hUsd: Math.round(market.volume24hUsd),
    notes,
    method: `Fixed rules on ${candles.length} hourly candles: EMA 20 against EMA 50, ATR 14, realised volatility.`,
  };
}

export interface PositionInput { side: "long" | "short"; leverage: number; marginUsd: number }

export function checkPosition(market: Market, candles: Candle[], input: PositionInput) {
  const dir = input.side === "long" ? 1 : -1;
  const price = market.markPrice;
  const notional = input.marginUsd * input.leverage;
  const liquidation = liquidationPrice(price, dir, input.leverage, market.maxLeverage); // a 1x long has none
  const distancePct = liquidation === null ? null : (Math.abs(liquidation - price) / price) * 100;
  const atrPct = (atr(candles) / price) * 100;
  const fundingDay = notional * (market.fundingHourlyPct / 100) * 24 * dir;
  return {
    coin: market.coin,
    market: market.market,
    side: input.side,
    leverage: input.leverage,
    marginUsd: input.marginUsd,
    notionalUsd: round(notional, 2),
    size: roundPrice(notional / price),
    entryPrice: price,
    liquidationPrice: liquidation === null ? null : roundPrice(liquidation),
    distanceToLiquidationPct: distancePct === null ? null : round(distancePct),
    distanceInHourlyAtr: distancePct === null || atrPct === 0 ? null : round(distancePct / atrPct, 1),
    fundingPerDayUsd: round(fundingDay),
    fundingDirection: fundingDay > 0 ? "you pay" : fundingDay < 0 ? "you receive" : "none",
    assumptions: "Isolated margin, entry at mark price, current funding rate held for a day. Margin tiers, fees and slippage are not included.",
  };
}
