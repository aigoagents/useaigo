import { formatPrice, formatSize } from "@nktkas/hyperliquid/utils";
import { liquidationPrice } from "../src/perp.ts";

/** A reason the order was not sent, in words for the person trading. */
export class PlanError extends Error {}

export type Group = "crypto" | "stocks" | "indices";
/** `name` is what the exchange calls it (BTC, xyz:NVDA), `label` is what people call it, `index` is the asset id in orders. */
export interface Perp { index: number; name: string; label: string; group: Group; szDecimals: number; maxLeverage: number }
export interface Caps { maxPositionUsd: number; maxLeverage: number }
export interface Position { size: number; leverage: number; isolated: boolean }
export interface Snapshot {
  mark: number;
  available: { long: number; short: number }; // margin in USD
  leverage: { value: number; isolated: boolean }; // what the exchange has set for this market
  position: Position | undefined;
  waitingUsd: number; // orders on this market that could still open or add to a position
}
export interface Ticket {
  side: "long" | "short";
  type: "market" | "limit";
  usd: number;
  leverage: number;
  limitPrice?: number | undefined;
  stop?: number | undefined;
  target?: number | undefined;
}
type Trigger = { trigger: { isMarket: boolean; triggerPx: string; tpsl: "tp" | "sl" } };
type Limit = { limit: { tif: "Gtc" | "Ioc" } };
export interface WireOrder { a: number; b: boolean; p: string; s: string; r: boolean; t: Trigger | Limit; c?: `0x${string}` }
export interface Plan {
  setLeverage: number | undefined;
  orders: [WireOrder, ...WireOrder[]];
  grouping: "na" | "normalTpsl" | "positionTpsl";
  cloid: `0x${string}`;
  usd: number;
  margin: number;
  entry: number;
  worst: number;
  liquidation: number | null;
}

export const MIN_ORDER_USD = 10; // Hyperliquid's own minimum
const ENTRY_SLIPPAGE = 0.01;
const EXIT_SLIPPAGE = 0.03;
const TRIGGER_SLIPPAGE = 0.1; // a stop that does not fill is worse than a stop that fills badly
const usd = (n: number) => `$${n.toFixed(2)}`;

export function newCloid(): `0x${string}` {
  return `0x${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function positive(value: number | undefined, name: string): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) throw new PlanError(`${name} must be a number above zero.`);
  return value;
}

function exits(perp: Perp, dir: 1 | -1, size: string, entry: number, liquidation: number | null, stop?: number, target?: number): WireOrder[] {
  const make = (price: number, tpsl: "tp" | "sl"): WireOrder => ({
    a: perp.index, b: dir < 0, p: formatPrice(String(price * (1 - dir * TRIGGER_SLIPPAGE)), perp.szDecimals), s: size, r: true,
    t: { trigger: { isMarket: true, triggerPx: formatPrice(String(price), perp.szDecimals), tpsl } },
  });
  const list: WireOrder[] = [];
  if (target !== undefined) {
    positive(target, "Take profit");
    if ((target - entry) * dir <= 0) throw new PlanError(`Take profit must be ${dir > 0 ? "above" : "below"} ${entry}.`);
    list.push(make(target, "tp"));
  }
  if (stop !== undefined) {
    positive(stop, "Stop loss");
    if ((entry - stop) * dir <= 0) throw new PlanError(`Stop loss must be ${dir > 0 ? "below" : "above"} ${entry}.`);
    if (liquidation !== null && (stop - liquidation) * dir <= 0) throw new PlanError(`Stop loss is past the liquidation price, about ${formatPrice(String(liquidation), perp.szDecimals)}. It would never run.`);
    list.push(make(stop, "sl"));
  }
  return list;
}

/** Turns a ticket into exact orders, or explains why not. Nothing is signed or sent here. */
export function planEntry(perp: Perp, t: Ticket, now: Snapshot, caps: Caps): Plan {
  const dir = t.side === "long" ? 1 : -1;
  const mark = positive(now.mark, "The market price");
  positive(t.usd, "Order size");
  const top = Math.min(caps.maxLeverage, perp.maxLeverage);
  if (!Number.isInteger(t.leverage) || t.leverage < 1 || t.leverage > top) throw new PlanError(`Leverage on ${perp.label} goes from 1x to ${top}x here.`);

  let entry = mark;
  let price = formatPrice(String(mark * (1 + dir * ENTRY_SLIPPAGE)), perp.szDecimals);
  if (t.type === "limit") {
    price = formatPrice(String(positive(t.limitPrice, "Limit price")), perp.szDecimals);
    entry = Number(price);
    if ((entry / mark - 1) * dir > ENTRY_SLIPPAGE) throw new PlanError(`That limit is more than 1% worse than the market price of ${mark}. Check the price.`);
  }

  const held = now.position && now.position.size !== 0 ? now.position : undefined;
  if (held) {
    if (Math.sign(held.size) !== dir) throw new PlanError(`You are ${held.size > 0 ? "long" : "short"} ${perp.label}. Close that position first.`);
    if (!held.isolated || held.leverage !== t.leverage) throw new PlanError(`Your open ${perp.label} position uses ${held.leverage}x ${held.isolated ? "isolated" : "cross"} margin. ${held.isolated && held.leverage <= top ? `Set leverage to ${held.leverage}x to add to it.` : "It cannot be added to here."}`);
  }

  let size: string;
  try { size = formatSize(String(t.usd / entry), perp.szDecimals); } catch { throw new PlanError(`That is less than the smallest ${perp.label} order.`); }
  const value = Number(size) * entry;
  if (value < MIN_ORDER_USD) throw new PlanError(`Rounded to ${perp.label}'s size step this order is worth ${usd(value)}. The smallest order is ${usd(MIN_ORDER_USD)}, so try a little more.`);
  const total = Math.abs(held?.size ?? 0) * mark + now.waitingUsd + value;
  if (total > caps.maxPositionUsd + 0.005) throw new PlanError(`This would bring ${perp.label} to ${usd(total)}, counting open positions and waiting orders. The limit is ${usd(caps.maxPositionUsd)}.`);
  const margin = value / t.leverage;
  if (margin > now.available[t.side]) throw new PlanError(`This needs ${usd(margin)} of margin and ${usd(now.available[t.side])} is available.${perp.group !== "crypto" && now.available[t.side] === 0 ? " Hyperliquid can keep stock margin apart from crypto margin. Turn on Unified account in its settings, or move USDC to XYZ there." : ""}`);

  const liquidation = liquidationPrice(entry, dir, t.leverage, perp.maxLeverage);
  const extra = exits(perp, dir, size, entry, liquidation, t.stop, t.target);
  const cloid = newCloid();
  return {
    setLeverage: now.leverage.isolated && now.leverage.value === t.leverage ? undefined : t.leverage,
    orders: [{ a: perp.index, b: dir > 0, p: price, s: size, r: false, t: { limit: { tif: t.type === "market" ? "Ioc" : "Gtc" } }, c: cloid }, ...extra],
    grouping: extra.length ? "normalTpsl" : "na",
    cloid, usd: value, margin, entry, worst: Number(price), liquidation,
  };
}

/** Closes the whole position. Never blocked by limits, and can only reduce. */
export function planClose(perp: Perp, size: string, mark: number): Plan {
  const dir = Number(size) > 0 ? 1 : -1;
  const price = formatPrice(String(positive(mark, "The market price") * (1 - dir * EXIT_SLIPPAGE)), perp.szDecimals);
  const s = size.replace("-", "");
  if (!(Number(s) > 0)) throw new PlanError("That position is already closed.");
  const cloid = newCloid();
  return {
    setLeverage: undefined, grouping: "na", cloid, usd: Number(s) * mark, margin: 0, entry: mark, worst: Number(price), liquidation: null,
    orders: [{ a: perp.index, b: dir < 0, p: price, s, r: true, t: { limit: { tif: "Ioc" } }, c: cloid }],
  };
}

/** Adds a stop loss, a take profit or both to an open position. */
export function planExits(perp: Perp, size: string, mark: number, liquidation: number | null, stop?: number, target?: number): Plan {
  const dir = Number(size) > 0 ? 1 : -1;
  const list = exits(perp, dir, size.replace("-", ""), positive(mark, "The market price"), liquidation, stop, target);
  const [first, ...rest] = list;
  if (!first) throw new PlanError("Fill in a stop loss, a take profit or both.");
  const cloid = newCloid();
  return { setLeverage: undefined, grouping: "positionTpsl", cloid, usd: Math.abs(Number(size)) * mark, margin: 0, entry: mark, worst: mark, liquidation, orders: [{ ...first, c: cloid }, ...rest] };
}
