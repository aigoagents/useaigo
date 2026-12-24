// Runs one plan through the owner's Guard rules over past prices. Reads public prices, sends no order and needs no wallet.
import { z } from "zod";
import { judge, type Rules } from "./guard-rules.ts";
import type { Group, Perp } from "./orders.ts";

export const Plan = z.strictObject({
  coin: z.string().min(1).max(20).describe("Market name, for example BTC or NVDA"),
  side: z.enum(["long", "short"]),
  usd: z.number().positive().describe("Position value in USD, not the margin"),
  leverage: z.number().int().min(1),
  stopPct: z.number().min(0.1).max(50).describe("Stop loss, in percent away from the entry price"),
  targetPct: z.number().min(0.1).max(200).optional().describe("Take profit, in percent away from the entry price"),
  holdHours: z.number().int().min(1).max(336).default(24).describe("Close after this many hours if neither was reached"),
  days: z.number().int().min(3).max(90).default(30).describe("How many days back"),
});
export type Plan = z.output<typeof Plan>;
export interface Hour { time: number; open: number; high: number; low: number; close: number }
export interface Past { perp: Perp; hours: Hour[]; funding: { time: number; rate: number }[] }

const FEE = 0.00045, HOUR = 3_600_000;
const cents = (n: number) => Number(n.toFixed(2)), money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;

/** One position at a time: when it is closed, the plan tries again at the next hour. */
export function rehearse(plan: Plan, past: Past, rules: Rules) {
  const { perp, hours } = past, dir = plan.side === "long" ? 1 : -1;
  if (hours.length < 48) throw new Error(`${perp.label} is too new: not enough price history yet`);
  const rates = new Map(past.funding.map((f) => [Math.floor(f.time / HOUR), f.rate]));
  const trades: { openedAt: string; closedAt: string; entry: number; exit: number; end: "stop" | "target" | "time"; resultUsd: number }[] = [];
  const refused = new Map<string, { why: string; times: number }>(), days = new Map<string, { result: number; trades: number }>();
  const today = (time: number) => { const k = new Date(time).toISOString().slice(0, 10); if (!days.has(k)) days.set(k, { result: 0, trades: 0 }); return days.get(k)!; };
  let fees = 0, funding = 0, balance = 0, top = 0, fall = 0, asked = 0, row = 0, worstRow = 0;

  for (let i = 0; i < hours.length - 1;) {
    const start = hours[i]!, day = today(start.time), entry = start.open;
    const stop = entry * (1 - (dir * plan.stopPct) / 100), target = plan.targetPct === undefined ? undefined : entry * (1 + (dir * plan.targetPct) / 100);
    asked++;
    // The very function that decides in Guard. Only the prices are old.
    const verdict = target !== undefined && target <= 0 ? { say: "refuse" as const, why: "The take profit is below zero." } : judge(perp, { coin: perp.name, side: plan.side, usd: plan.usd, leverage: plan.leverage, stop, target, reason: "rehearsal" },
      { mark: entry, available: { long: Infinity, short: Infinity }, leverage: { value: plan.leverage, isolated: true }, position: undefined, waitingUsd: 0 }, { lossUsd: Math.max(0, -day.result), trades: day.trades, openUsd: 0 }, rules);
    if (verdict.say === "refuse") {
      const kind = verdict.why.replace(/\d[\d.,]*/g, ""), seen = refused.get(kind); // the same reason with other numbers is one reason, shown as it was the first time
      if (seen) seen.times++; else refused.set(kind, { why: verdict.why, times: 1 });
      i++; continue;
    }
    day.trades++;
    const value = verdict.plan.usd, size = value / entry;
    let end: "stop" | "target" | "time" = "time", exit = 0, paid = 0, j = i;
    for (; j < hours.length; j++) {
      const h = hours[j]!;
      if (j > i) paid += size * h.open * (rates.get(Math.floor(h.time / HOUR)) ?? 0) * dir;
      // When one hour touched both, nobody can know which came first, so the stop counts. A jump past the stop fills where the hour opened.
      if (dir > 0 ? h.low <= stop : h.high >= stop) { end = "stop"; exit = j > i && (dir > 0 ? h.open < stop : h.open > stop) ? h.open : stop; break; }
      if (target !== undefined && (dir > 0 ? h.high >= target : h.low <= target)) { end = "target"; exit = target; break; }
      if (j - i + 1 >= plan.holdHours || j === hours.length - 1) { exit = h.close; break; }
    }
    const fee = (value + size * exit) * FEE, result = (exit - entry) * size * dir - fee - paid, closed = hours[j]!;
    fees += fee; funding += paid; balance += result; top = Math.max(top, balance); fall = Math.max(fall, top - balance);
    row = result < 0 ? row + 1 : 0; worstRow = Math.max(worstRow, row);
    today(closed.time).result += result;
    trades.push({ openedAt: new Date(start.time).toISOString(), closedAt: new Date(closed.time + HOUR).toISOString(), entry, exit: Number(exit.toPrecision(7)), end, resultUsd: cents(result) });
    i = j + 1;
  }

  const wins = trades.filter((t) => t.resultUsd > 0), count = (e: string) => trades.filter((t) => t.end === e).length;
  const half = (hours[0]!.time + hours.at(-1)!.time) / 2, sum = (list: typeof trades) => cents(list.reduce((s, t) => s + t.resultUsd, 0));
  const notes: string[] = [];
  if (!trades.length) notes.push("Guard would have refused every single trade. Change the plan or the rules.");
  else {
    if (trades.length < 30) notes.push(`Only ${trades.length} trades. That is too few to tell skill from luck.`);
    const [early, late] = [sum(trades.filter((t) => Date.parse(t.openedAt) < half)), sum(trades.filter((t) => Date.parse(t.openedAt) >= half))];
    if (early * late < 0) notes.push(`The first half ended at ${money(early)} and the second at ${money(late)}, so the result depends on when it runs.`);
    if (balance < 0 && balance + fees > 0) notes.push("Without fees it would have ended above zero. The fees took it.");
    if (rules.askAboveUsd < plan.usd) notes.push("With these rules the owner approves each order. The rehearsal acts as if every one was approved at once.");
  }
  return {
    coin: perp.name, plan: { side: plan.side, usd: plan.usd, leverage: plan.leverage, stopPct: plan.stopPct, targetPct: plan.targetPct ?? null, holdHours: plan.holdHours },
    from: new Date(hours[0]!.time).toISOString(), to: new Date(hours.at(-1)!.time + HOUR).toISOString(),
    asked, trades: trades.length, refused: [...refused.values()].toSorted((a, b) => b.times - a.times),
    resultUsd: cents(balance), feesUsd: cents(fees), fundingUsd: cents(funding),
    wins: wins.length, losses: trades.length - wins.length, ended: { stop: count("stop"), target: count("target"), time: count("time") },
    worstDayUsd: cents(Math.min(0, ...[...days.values()].map((d) => d.result))), deepestFallUsd: cents(fall), mostLossesInARow: worstRow,
    lastTrades: trades.slice(-5), notes,
    method: `Hourly prices from Hyperliquid, one position at a time, entry at the hour's opening price, 0.045% fee each way, funding as it was settled. If one hour touched both stop and target, the stop counts. Real stops can fill worse than shown. The past does not say what comes next, and this is not advice.`,
  };
}

/** Prices and funding straight from Hyperliquid's public API. */
export async function readPast(plan: Plan, ask: typeof fetch = fetch, now = Date.now()): Promise<Past> {
  const info = async <T>(body: object): Promise<T> => {
    const res = await ask("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    if (!res?.ok) throw new Error("Hyperliquid did not answer. Try again in a minute");
    return await res.json() as T;
  };
  type Board = { universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] };
  const [main, stocks] = await Promise.all([info<Board>({ type: "meta" }), info<Board>({ type: "meta", dex: "xyz" })]);
  const pick = (b: Board, name: string) => b.universe.find((u) => !u.isDelisted && u.name === name) ?? b.universe.find((u) => !u.isDelisted && u.name.toLowerCase() === name.toLowerCase());
  const u = (plan.coin.includes(":") ? undefined : pick(main, plan.coin)) ?? pick(stocks, plan.coin.includes(":") ? plan.coin : `xyz:${plan.coin}`);
  if (!u) throw new Error(`No perp market called "${plan.coin}"`);
  const group: Group = u.name.includes(":") ? "stocks" : "crypto";
  const perp: Perp = { index: 0, name: u.name, label: u.name.split(":").at(-1)!, group, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage };
  // Only hours that are over: the one running now has no real high and low yet.
  const end = Math.floor(now / HOUR) * HOUR, start = end - plan.days * 24 * HOUR;
  const candles = await info<{ t: number; o: string; h: string; l: string; c: string }[]>({ type: "candleSnapshot", req: { coin: u.name, interval: "1h", startTime: start, endTime: end - 1 } });
  const hours = candles.filter((c) => c.t >= start && c.t < end).map((c) => ({ time: c.t, open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c) }));
  if (!hours.every((h) => [h.open, h.high, h.low, h.close].every((n) => Number.isFinite(n) && n > 0))) throw new Error("Hyperliquid sent prices that could not be read");
  const funding: Past["funding"] = [];
  for (let from = start; from < end;) { // 500 hours at a time
    const part = await info<{ time: number; fundingRate: string }[]>({ type: "fundingHistory", coin: u.name, startTime: from, endTime: end });
    funding.push(...part.map((f) => ({ time: f.time, rate: Number(f.fundingRate) })));
    if (part.length < 500) break;
    from = part.at(-1)!.time + 1;
  }
  if (!funding.every((f) => Number.isFinite(f.rate))) throw new Error("Hyperliquid sent funding that could not be read");
  return { perp, hours, funding };
}
