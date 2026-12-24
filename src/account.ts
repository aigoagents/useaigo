import { round, roundPrice } from "./analysis.ts";

export interface Holding {
  coin: string;
  side: "long" | "short";
  valueUsd: number; // always positive
  markPrice: number;
  leverage: number;
  /** "shared": the whole pool stands behind it. "own": only the margin set aside for it. */
  margin: "shared" | "own";
  marginUsd: number;
  profitUsd: number;
  /** What the exchange itself reports, or null when it sees none. */
  liquidationPrice: number | null;
  fundingHourlyPct: number | null;
}
/** Money that stands behind several positions at once. They are liquidated together. */
export interface Pool { name: string; equityUsd: number; maintenanceUsd: number; holdings: Holding[] }
export interface Account { pools: Pool[]; own: Holding[] }

const direction = (h: Holding) => (h.side === "long" ? 1 : -1);
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);

/**
 * How far every price in the pool has to move, together and by the same percentage, until nothing is left above the maintenance margin.
 * Profit grows with the net value and the margin needed grows with prices, so at most one direction leads there. undefined: neither does.
 */
export function poolBreaksAt(pool: Pool): number | undefined {
  const spare = pool.equityUsd - pool.maintenanceUsd;
  if (!pool.holdings.length) return undefined;
  if (spare <= 0) return 0;
  const pull = sum(pool.holdings.map((h) => direction(h) * h.valueUsd)) - pool.maintenanceUsd;
  const move = -spare / pull;
  return Number.isFinite(move) && move > -1 ? move : undefined;
}

/** Relative move of this one market until liquidation, while all others stand still. */
const distance = (h: Holding) => (h.liquidationPrice === null ? undefined : h.liquidationPrice / h.markPrice - 1);
/** The most positions one answer lists. */
export const LISTED = 50;

export function checkAccount(account: Account) {
  const all = [...account.pools.flatMap((p) => p.holdings), ...account.own];
  const value = (side: Holding["side"]) => sum(all.filter((h) => h.side === side).map((h) => h.valueUsd));
  const long = value("long"), short = value("short"), gross = long + short;
  const equity = sum(account.pools.map((p) => p.equityUsd)) + sum(account.own.map((h) => h.marginUsd));
  const funded = all.filter((h) => h.fundingHourlyPct !== null);
  const funding = sum(funded.map((h) => h.valueUsd * direction(h) * (h.fundingHourlyPct! / 100) * 24));

  const rows = all.map((h) => ({ h, move: distance(h) })).toSorted((a, b) => Math.abs(a.move ?? Infinity) - Math.abs(b.move ?? Infinity) || b.h.valueUsd - a.h.valueUsd);
  const positions = rows.map(({ h, move }) => ({
    coin: h.coin, side: h.side, valueUsd: round(h.valueUsd, 2), shareOfAllPct: round((h.valueUsd / gross) * 100, 2),
    leverage: h.leverage, margin: h.margin, profitUsd: round(h.profitUsd, 2), markPrice: roundPrice(h.markPrice),
    liquidationPrice: h.liquidationPrice === null ? null : roundPrice(h.liquidationPrice),
    moveToLiquidationPct: move === undefined ? null : round(move * 100, 2),
  }));

  const closest = positions[0];

  // Every market moves by the same percentage: who falls over first on the way down, and who on the way up?
  const breaks = [
    ...account.pools.map((p) => ({ what: p.name, coins: p.holdings.map((h) => h.coin), move: poolBreaksAt(p) })),
    ...account.own.map((h) => ({ what: `${h.coin} ${h.side}, own margin`, coins: [h.coin], move: distance(h) })),
  ];
  const first = (way: 1 | -1) => {
    const hit = breaks.filter((b) => b.move !== undefined && (b.move === 0 || Math.sign(b.move) === way)).toSorted((a, b) => Math.abs(a.move!) - Math.abs(b.move!))[0];
    return hit ? { movePct: round(hit.move! * 100, 2), breaks: hit.what, positions: hit.coins.length } : null;
  };

  return {
    equityUsd: round(equity, 2), longUsd: round(long, 2), shortUsd: round(short, 2), netUsd: round(long - short, 2),
    totalLeverage: equity > 0 ? round(gross / equity, 2) : null,
    fundingPerDayUsd: round(funding, 2),
    fundingDirection: funding > 0 ? "you pay" : funding < 0 ? "you receive" : "none",
    positionCount: all.length,
    breaksFirst: closest === undefined || closest.moveToLiquidationPct === null ? null : { coin: closest.coin, side: closest.side, liquidationPrice: closest.liquidationPrice, movePct: closest.moveToLiquidationPct },
    ifAllMarketsFall: first(-1),
    ifAllMarketsRise: first(1),
    pools: account.pools.filter((p) => p.holdings.length).map((p) => ({ name: p.name, positions: p.holdings.length, equityUsd: round(p.equityUsd, 2), maintenanceUsd: round(p.maintenanceUsd, 2), spareUsd: round(p.equityUsd - p.maintenanceUsd, 2) })),
    positions: positions.slice(0, LISTED),
    assumptions: "Liquidation prices are Hyperliquid's own and hold while the other markets stand still. The fall and rise figures move every market by the same percentage at once. Covers Hyperliquid's main exchange and trade.xyz. Fees, funding still to come and the larger margin tiers a growing position can reach are not included.",
  };
}
