import { round } from "./analysis.ts";
import type { FundingHour, Market } from "./market.ts";

/** Funding of this much a year, either way, counts as crowded. The market analysis uses the same line. */
export const CROWDED_PCT = 30;
/** Crowded stretches this close together count as one, so a single calm hour does not cut a long one in two. */
const GAP_HOURS = 3;
/** Fewer hours than this say nothing about what is usual. */
export const MIN_HOURS = 48;
const YEAR = 24 * 365;

type Side = "longs" | "shorts";
interface Stretch { side: Side; from: number; to: number; hours: number }

/** Every stretch in which one side paid a crowded rate, oldest first. `yearly` holds one rate an hour. */
export function stretches(yearly: number[]): Stretch[] {
  const list: Stretch[] = [];
  yearly.forEach((rate, i) => {
    if (Math.abs(rate) < CROWDED_PCT) return;
    const side: Side = rate > 0 ? "longs" : "shorts", last = list.at(-1);
    if (last && last.side === side && i - last.to <= GAP_HOURS + 1) { last.to = i; last.hours = i - last.from + 1; } else list.push({ side, from: i, to: i, hours: 1 });
  });
  return list;
}
const average = (all: number[]) => all.reduce((a, b) => a + b, 0) / all.length;
const middle = (all: number[]) => { const s = all.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** What a market's settled funding says about how long one side has been crowded, and how unusual that is for it. */
export function remember(market: Market, hours: FundingHour[]) {
  const yearly = hours.map((h) => h.hourlyPct * YEAR), n = hours.length, now = yearly[n - 1]!;
  const all = stretches(yearly), open = all.at(-1)?.to === n - 1 ? all.at(-1) : undefined, past = open ? all.slice(0, -1) : all;
  // How long the same side has paid, crowded or not.
  let paying = 0;
  while (paying < n && Math.sign(yearly[n - 1 - paying]!) === Math.sign(now)) paying++;
  const share = (side: Side) => round((yearly.filter((y) => (side === "longs" ? y >= CROWDED_PCT : y <= -CROWDED_PCT)).length / n) * 100, 1);
  const lower = yearly.filter((y) => y < now).length, same = yearly.filter((y) => y === now).length;
  const cost = (back: number) => round(hours.slice(-back).reduce((sum, h) => sum + h.hourlyPct, 0) * 10, 2); // percent of $1,000
  const time = (i: number) => new Date(hours[i]!.time).toISOString();

  const notes: string[] = [];
  if (open) {
    notes.push(`${open.side === "longs" ? "Longs" : "Shorts"} have been crowded for ${open.from === 0 ? "at least " : ""}${open.hours} hours.`);
    const before = past.filter((s) => s.side === open.side).map((s) => s.hours);
    if (before.length >= 3 && open.hours > Math.max(...before)) notes.push("That is longer than any earlier stretch in this history.");
    else if (before.length >= 3) notes.push(`Earlier stretches on this side usually lasted ${middle(before)} hours.`);
  } else if (past.length) notes.push(`Not crowded now. The last crowded stretch, on the side of the ${past.at(-1)!.side}, ended ${n - 1 - past.at(-1)!.to} hours ago.`);
  else notes.push("Neither side was crowded in this history.");
  if (Math.sign(market.fundingHourlyPct) * Math.sign(now) < 0) notes.push("The rate building up for the next hour has turned the other way.");

  return {
    coin: market.coin, market: market.market,
    fundingAnnualPct: round(now, 2), nextFundingAnnualPct: round(market.fundingAnnualPct, 2),
    crowded: open ? { side: open.side, hours: open.hours, since: time(open.from), sinceBefore: open.from === 0 } : null,
    samePayer: { side: now > 0 ? "longs" as const : now < 0 ? "shorts" as const : "nobody" as const, hours: now === 0 ? 0 : paying },
    /** 100 is the highest rate of the whole history, 0 the lowest. */
    rank: round(((lower + (same - 1) / 2) / Math.max(1, n - 1)) * 100, 0),
    averageAnnualPct: { day: round(average(yearly.slice(-24)), 2), week: round(average(yearly.slice(-168)), 2), all: round(average(yearly), 2) },
    crowdedShareOfTimePct: { longs: share("longs"), shorts: share("shorts") },
    earlierStretches: { count: past.length, typicalHours: past.length ? middle(past.map((s) => s.hours)) : null, longestHours: past.length ? Math.max(...past.map((s) => s.hours)) : null },
    /** What a $1,000 long would have paid. Below zero it was paid, and a short is the other way round. */
    longCostPer1000Usd: { day: cost(24), week: cost(168), all: cost(n) },
    hoursRead: n, readFrom: time(0), readTo: time(n - 1),
    notes,
    method: `Fixed rules on ${n} hours of funding that Hyperliquid settled. Crowded means ${CROWDED_PCT}% a year or more, and stretches at most ${GAP_HOURS} calm hours apart count as one. It describes the past and predicts nothing.`,
  };
}
