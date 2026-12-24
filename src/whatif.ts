import { checkAccount, poolBreaksAt, type Account, type Holding, type Pool } from "./account.ts";
import { round, roundPrice } from "./analysis.ts";
import type { Market } from "./market.ts";
import { liquidationPrice } from "./perp.ts";

/** Hyperliquid's base fee for an order that fills at once. Accounts with a lower one pay less. */
const FEE = 0.00045;
export interface PlannedTrade { side: "long" | "short"; usd: number; leverage: number; margin: "shared" | "own" }
/** The trade cannot be added to this account, in words for whoever asked. */
export class NoRoom extends Error {}

const usd = (n: number) => `$${n.toFixed(2)}`;
const dir = (side: "long" | "short") => (side === "long" ? 1 : -1);
const signed = (h: Holding) => dir(h.side) * h.valueUsd;
/** Margin Hyperliquid keeps for a position: half of what it asks at the market's highest leverage. */
const keep = (value: number, maxLeverage: number) => value / (2 * maxLeverage);
const spare = (p: Pool) => p.equityUsd - p.maintenanceUsd;
const at = (h: Holding, move: number): Holding => ({ ...h, liquidationPrice: Number.isFinite(move) && move > -1 ? h.markPrice * (1 + move) : null });

/**
 * The account as it would be right after the trade. A liquidation price of a position that is already there is the exchange's own,
 * moved in step with the pool's spare money, so its tiers and rounding stay inside.
 */
export function withTrade(account: Account, m: Market, t: PlannedTrade, maxLeverage: Map<string, number>): { account: Account; feeUsd: number; marginUsd: number; freeUsd: number; result: Holding | null } {
  if (account.own.some((h) => h.coin === m.coin)) throw new NoRoom(`This account already has a position on ${m.coin} with its own margin. What happens when that one is changed cannot be worked out here`);
  const home = account.pools.find((p) => p.name === "unified account") ?? account.pools.find((p) => p.name.startsWith("trade.xyz") === m.coin.startsWith("xyz:"));
  if (!home) throw new NoRoom("This account has no money on that exchange");
  const held = home.holdings.find((h) => h.coin === m.coin), feeUsd = t.usd * FEE;
  if (held && t.margin === "own") throw new NoRoom(`The position on ${m.coin} shares its margin, so a trade on it cannot have its own`);
  const before = held ? signed(held) : 0, now = before + dir(t.side) * t.usd, value = Math.abs(now);
  const free = home.equityUsd - home.holdings.reduce((sum, h) => sum + h.marginUsd, 0);
  const marginUsd = value / t.leverage, need = marginUsd - (held?.marginUsd ?? 0) + feeUsd;
  // Making a position smaller is always allowed. Everything else needs free margin.
  if (value > Math.abs(before) && need > free) throw new NoRoom(`This trade needs ${usd(need)} of margin and fees, and ${usd(Math.max(0, free))} is free on the ${home.name}`);

  const base = { coin: m.coin, side: now < 0 ? "short" as const : "long" as const, valueUsd: value, markPrice: m.markPrice, leverage: t.leverage, margin: t.margin, marginUsd, profitUsd: held && Math.sign(now) === Math.sign(before) ? held.profitUsd * Math.min(1, value / held.valueUsd) : 0, fundingHourlyPct: m.fundingHourlyPct };
  if (t.margin === "own") {
    const one: Holding = { ...base, liquidationPrice: liquidationPrice(m.markPrice, dir(t.side), t.leverage, m.maxLeverage) };
    const pool = { ...home, equityUsd: home.equityUsd - marginUsd - feeUsd };
    return { account: { pools: account.pools.map((p) => (p === home ? moved(p, pool, maxLeverage) : p)), own: [...account.own, one] }, feeUsd, marginUsd, freeUsd: free - need, result: one };
  }
  const rest = home.holdings.filter((h) => h !== held), gone = value < 0.01;
  const pool: Pool = { ...home, equityUsd: home.equityUsd - feeUsd, maintenanceUsd: Math.max(0, home.maintenanceUsd + keep(value, m.maxLeverage) - keep(Math.abs(before), m.maxLeverage)), holdings: rest };
  const next = moved(home, pool, maxLeverage);
  const one = gone ? null : at({ ...base, liquidationPrice: null }, -spare(pool) / (now - keep(value, m.maxLeverage)));
  if (one) next.holdings = [...next.holdings, one];
  return { account: { pools: account.pools.map((p) => (p === home ? next : p)), own: account.own }, feeUsd, marginUsd: gone ? 0 : marginUsd, freeUsd: free - need, result: one };
}
/** The positions of `was` with the money of `pool` behind them. */
function moved(was: Pool, pool: Pool, maxLeverage: Map<string, number>): Pool {
  const old = spare(was), left = spare(pool);
  return { ...pool, holdings: pool.holdings.map((h) => {
    const move = h.liquidationPrice === null ? undefined : h.liquidationPrice / h.markPrice - 1;
    if (move !== undefined && move !== 0 && old > 0) return at(h, (move * left) / old);
    const most = maxLeverage.get(h.coin);
    return most ? at(h, -left / (signed(h) - keep(h.valueUsd, most))) : h;
  }) };
}

const short = (a: Account) => {
  const { equityUsd, longUsd, shortUsd, netUsd, totalLeverage, fundingPerDayUsd, positionCount, breaksFirst, ifAllMarketsFall, ifAllMarketsRise } = checkAccount(a);
  return { equityUsd, longUsd, shortUsd, netUsd, totalLeverage, fundingPerDayUsd, positionCount, breaksFirst, ifAllMarketsFall, ifAllMarketsRise };
};
/** The account before and after one planned trade. */
export function whatIf(account: Account, m: Market, t: PlannedTrade, maxLeverage: Map<string, number>) {
  const next = withTrade(account, m, t, maxLeverage), before = short(account), after = short(next.account), one = next.result;
  const notes: string[] = [];
  if (!one) notes.push(`This closes the position on ${m.coin}.`);
  for (const [way, a, b] of [["fall", before.ifAllMarketsFall, after.ifAllMarketsFall], ["rise", before.ifAllMarketsRise, after.ifAllMarketsRise]] as const) {
    if (!a && b) notes.push(`Before, no ${way} of all markets would liquidate anything. After, ${Math.abs(b.movePct)}% would.`);
    else if (a && !b) notes.push(`After, no ${way} of all markets would liquidate anything. Before, ${Math.abs(a.movePct)}% would.`);
    else if (a && b && a.movePct !== b.movePct) notes.push(`If all markets ${way} together, the first liquidation comes at ${Math.abs(b.movePct)}% instead of ${Math.abs(a.movePct)}%.`);
  }
  const broken = next.account.pools.some((p) => p.holdings.length && poolBreaksAt(p) === 0);
  if (broken) notes.push("The money left would not even cover the margin the exchange keeps. This trade could be liquidated at once.");
  return {
    trade: { coin: m.coin, market: m.market, side: t.side, usd: round(t.usd, 2), leverage: t.leverage, margin: t.margin, price: roundPrice(m.markPrice), openingFeeUsd: round(next.feeUsd) },
    position: one && {
      side: one.side, valueUsd: round(one.valueUsd, 2), marginUsd: round(next.marginUsd, 2),
      liquidationPrice: one.liquidationPrice === null ? null : roundPrice(one.liquidationPrice), moveToLiquidationPct: one.liquidationPrice === null ? null : round((one.liquidationPrice / one.markPrice - 1) * 100, 2),
    },
    freeMarginAfterUsd: round(next.freeUsd, 2),
    before, after, notes,
    assumptions: "The trade fills at the mark price and pays Hyperliquid's base fee of 0.045%. Liquidation prices that are already there come from the exchange and move with the money left. The new one uses the first margin tier, so a very large position is liquidated earlier. Slippage and funding still to come are not included. Nothing was sent.",
  };
}
