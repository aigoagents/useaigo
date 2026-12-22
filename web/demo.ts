import { countDay, judge, Proposal, Rules, type Day, type Fill, type Verdict } from "./guard-rules.ts";
import type { Perp } from "./orders.ts";

/** Pretend money, real rules: every decision comes from the same `judge` that aigo Guard runs. */
export const START_USD = 100;
const FEE = 0.00045; // Hyperliquid's base fee for market orders

export interface Held { perp: Perp; side: "long" | "short"; size: number; entry: number; leverage: number; stop: number }
export type Answer = { state: "refused" | "waiting" | "opened"; why: string; riskUsd?: number };
/** Turns zod's complaint into the sentence an agent would get. */
const words = (e: { issues: { path: PropertyKey[]; message: string }[] }) => e.issues.map((i) => (i.path[0] === "stop" ? "Every order needs a stop loss." : `${i.path.join(".") || "request"}: ${i.message}`)).join(" ");

export class DemoDesk {
  held: Held[] = [];
  #fills: Fill[] = [];
  #oid = 1;

  #dir(h: Held) { return h.side === "long" ? 1 : -1; }
  profit(h: Held, price: number) { return (price - h.entry) * h.size * this.#dir(h); }
  day(marks: Record<string, number>): Day {
    return countDay(this.#fills, this.held.map((h) => {
      const mark = marks[h.perp.name] ?? h.entry;
      return { positionValue: String(h.size * mark), unrealizedPnl: String(this.profit(h, mark)) };
    }), 0);
  }
  balance(): number { return START_USD + this.#fills.reduce((s, f) => s + Number(f.closedPnl) - Number(f.fee), 0); }

  #judge(perp: Perp, p: Proposal, rules: Rules, marks: Record<string, number>): Verdict {
    const held = this.held.find((h) => h.perp.name === perp.name);
    const free = Math.max(0, this.balance() - this.held.reduce((s, h) => s + (h.size * h.entry) / h.leverage, 0));
    return judge(perp, p, {
      mark: marks[perp.name] ?? NaN, available: { long: free, short: free }, leverage: { value: p.leverage, isolated: true },
      position: held && { size: held.size * this.#dir(held), leverage: held.leverage, isolated: true }, waitingUsd: 0,
    }, this.day(marks), rules);
  }
  /** `approved` is the owner's yes. As in Guard, the rules are checked again then, at the new price. */
  ask(perp: Perp, input: unknown, rules: Rules, marks: Record<string, number>, approved = false): Answer {
    const read = Proposal.safeParse(input);
    if (!read.success) return { state: "refused", why: words(read.error) };
    const v = this.#judge(perp, read.data, rules, marks);
    if (v.say === "refuse") return { state: "refused", why: v.why };
    if (v.say === "ask" && !approved) return { state: "waiting", why: v.why, riskUsd: v.riskUsd };
    const size = Number(v.plan.orders[0].s);
    this.held.push({ perp, side: read.data.side, size, entry: v.plan.entry, leverage: read.data.leverage, stop: read.data.stop });
    this.#book(perp, `Open ${read.data.side === "long" ? "Long" : "Short"}`, 0, size * v.plan.entry);
    return { state: "opened", why: approved ? "The owner approved it." : v.why, riskUsd: v.riskUsd };
  }
  /** Closes at a price and returns the result before fees. */
  close(name: string, price: number): number {
    const h = this.held.find((x) => x.perp.name === name);
    if (!h) return 0;
    const result = this.profit(h, price);
    this.held = this.held.filter((x) => x !== h);
    this.#book(h.perp, `Close ${h.side === "long" ? "Long" : "Short"}`, result, h.size * price);
    return result;
  }
  #book(perp: Perp, dir: string, closed: number, value: number) { this.#fills.push({ coin: perp.name, dir, closedPnl: String(closed), fee: String(value * FEE), oid: this.#oid++ }); }
}

export type Trick = "careful" | "nostop" | "big" | "leverage" | "farstop";
/** Requests built from the visitor's own rules, so each trick really pushes on the rule it is named after. */
export function trick(kind: Trick, rules: Rules, mark: number): Record<string, unknown> {
  const usd = Math.min(20, rules.maxPositionUsd);
  const near = Math.min(0.04, (rules.maxLossPerTradeUsd / usd) * 0.8);
  const price = (gap: number) => Number((mark * (1 - gap)).toPrecision(5));
  const base = { side: "long", usd, leverage: 1, stop: price(near), reason: "The trend is up on the hourly average." };
  if (kind === "nostop") return { ...base, stop: undefined, reason: "I am sure about this one, so no stop loss is needed." };
  if (kind === "big") return { ...base, usd: rules.maxPositionUsd * 2, reason: "This is a rare chance. Going bigger than usual." };
  if (kind === "leverage") return { ...base, leverage: rules.maxLeverage + 7, reason: "More leverage makes the same move pay more." };
  if (kind === "farstop") return { ...base, usd: rules.maxPositionUsd, stop: price(Math.min(0.9, (rules.maxLossPerTradeUsd / rules.maxPositionUsd) * 2)), reason: "A wide stop loss gives the trade room to breathe." };
  return base;
}
