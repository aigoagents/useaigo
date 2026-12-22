import { z } from "zod";
import { TRADE_CAPS } from "../src/perp.ts";
import { PlanError, planEntry, type Perp, type Plan, type Snapshot } from "./orders.ts";

/** What the owner allows. The highest values here are fixed in the code, so no setting can go past them. */
export const Rules = z.strictObject({
  markets: z.array(z.string().min(1).max(20)).min(1, "Name at least one market").max(20),
  maxPositionUsd: z.number().min(10).max(TRADE_CAPS.maxPositionUsd),
  maxTotalUsd: z.number().min(10).max(TRADE_CAPS.maxPositionUsd * 2),
  maxLeverage: z.number().int().min(1).max(TRADE_CAPS.maxLeverage),
  maxLossPerTradeUsd: z.number().min(0.1).max(25),
  maxLossPerDayUsd: z.number().min(0.1).max(50),
  maxTradesPerDay: z.number().int().min(1).max(50),
  askAboveUsd: z.number().min(0).max(TRADE_CAPS.maxPositionUsd), // 0 asks about every order
});
export type Rules = z.infer<typeof Rules>;
export const CAREFUL: Rules = { markets: ["BTC", "ETH"], maxPositionUsd: 25, maxTotalUsd: 50, maxLeverage: 2, maxLossPerTradeUsd: 2, maxLossPerDayUsd: 5, maxTradesPerDay: 5, askAboveUsd: 0 };

/** What an agent may ask for. Market orders only, and never without a stop loss. */
export const Proposal = z.strictObject({
  coin: z.string().min(1).max(20).describe("Market name, for example BTC or NVDA"),
  side: z.enum(["long", "short"]),
  usd: z.number().positive().describe("Position value in USD, not the margin. At least 10"),
  leverage: z.number().int().min(1),
  stop: z.number().positive().describe("Stop loss price. Required"),
  target: z.number().positive().optional().describe("Take profit price"),
  reason: z.string().trim().min(1).max(300).describe("One or two sentences the owner reads before deciding"),
});
export type Proposal = z.infer<typeof Proposal>;

/** Today, in UTC, for the whole account: the owner's own trades count too. */
export interface Day {
  lossUsd: number; // closed results minus fees, plus every open loss. Open profit does not buy more room
  trades: number;
  openUsd: number; // open positions and waiting orders on all markets
}
export interface Fill { coin: string; dir: string; closedPnl: string; fee: string; oid: number }
export interface Holding { positionValue: string; unrealizedPnl: string }

export function countDay(fills: Fill[], positions: Holding[], waitingUsd: number): Day {
  const perps = fills.filter((f) => !f.coin.startsWith("@") && !f.coin.includes("/")); // the rest are spot trades
  const closed = perps.reduce((sum, f) => sum + Number(f.closedPnl) - Number(f.fee), 0);
  const open = positions.reduce((sum, p) => sum + Math.min(0, Number(p.unrealizedPnl)), 0);
  const day = {
    lossUsd: Math.max(0, -(closed + open)),
    trades: new Set(perps.filter((f) => f.dir.startsWith("Open") || f.dir.includes(">")).map((f) => f.oid)).size,
    openUsd: positions.reduce((sum, p) => sum + Math.abs(Number(p.positionValue)), 0) + waitingUsd,
  };
  // A number that cannot be read must stop trading, not count as zero.
  if (!Object.values(day).every(Number.isFinite)) throw new PlanError("Today's results could not be read.");
  return day;
}

export type Verdict = { say: "refuse"; why: string } | { say: "ask" | "send"; why: string; plan: Plan; riskUsd: number };
const usd = (n: number) => `$${n.toFixed(2)}`;

/** Decides on one proposal. Fixed rules only, no AI model. */
export function judge(perp: Perp, p: Proposal, now: Snapshot, day: Day, rules: Rules): Verdict {
  const refuse = (why: string): Verdict => ({ say: "refuse", why });
  if (!rules.markets.includes(perp.name)) return refuse(`${perp.label} is not on the owner's list of markets.`);
  if (now.position && now.position.size !== 0) return refuse(`There is already a position on ${perp.label}. Close it first.`);
  if (now.waitingUsd > 0) return refuse(`There is already an order waiting on ${perp.label}.`);
  if (day.trades >= rules.maxTradesPerDay) return refuse(`Today already has ${day.trades} trades. The limit is ${rules.maxTradesPerDay}.`);
  let plan: Plan;
  try { plan = planEntry(perp, { side: p.side, type: "market", usd: p.usd, leverage: p.leverage, stop: p.stop, target: p.target }, now, rules); }
  catch (e) { if (e instanceof PlanError) return refuse(e.message); throw e; }

  if (day.openUsd + plan.usd > rules.maxTotalUsd + 0.005) return refuse(`This would bring all open positions to ${usd(day.openUsd + plan.usd)}. The limit is ${usd(rules.maxTotalUsd)}.`);
  const riskUsd = (Math.abs(plan.entry - p.stop) / plan.entry) * plan.usd;
  if (riskUsd > rules.maxLossPerTradeUsd) return refuse(`At its stop loss this trade loses ${usd(riskUsd)}. The limit per trade is ${usd(rules.maxLossPerTradeUsd)}.`);
  if (day.lossUsd + riskUsd > rules.maxLossPerDayUsd) return refuse(`Today is down ${usd(day.lossUsd)} and this trade could lose ${usd(riskUsd)} more. The limit per day is ${usd(rules.maxLossPerDayUsd)}.`);
  return plan.usd > rules.askAboveUsd
    ? { say: "ask", why: rules.askAboveUsd === 0 ? "The owner approves every order." : `Orders above ${usd(rules.askAboveUsd)} need the owner.`, plan, riskUsd }
    : { say: "send", why: "Inside every rule.", plan, riskUsd };
}
