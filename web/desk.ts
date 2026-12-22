import { ApiRequestError, ExchangeClient, InfoClient, type IRequestTransport } from "@nktkas/hyperliquid";
import type { AbstractWallet } from "@nktkas/hyperliquid/signing";
import { TRADE_FEE, type TradeFee } from "../src/perp.ts";
import type { Group, Perp, Plan, Snapshot } from "./orders.ts";

export type Address = `0x${string}`;
export interface Outcome {
  state: "filled" | "waiting" | "refused" | "unknown";
  text: string;
  warning?: string;
}
type Transport = IRequestTransport<"info" | "exchange">;

/** How long the exchange may still accept an order after it was signed. */
const ORDER_LIFE_MS = 15_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Stock and index perps are run by trade.xyz on its own order books inside Hyperliquid. */
const STOCK_DEX = "xyz";
const USDC_TOKEN = 0;
type Listed = { name: string; szDecimals: number; maxLeverage: number; isDelisted?: true };

/** The position in the full list decides the asset id, so number first and filter after. */
function number(universe: Listed[], first: number, group: (name: string) => Group | undefined): Perp[] {
  return universe.flatMap((u, i): Perp[] => {
    const g = group(u.name);
    return u.isDelisted || !g ? [] : [{ index: first + i, name: u.name, label: u.name.split(":").at(-1)!, group: g, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage }];
  });
}
export async function listCrypto(transport: Transport): Promise<Perp[]> {
  return number((await new InfoClient({ transport }).meta()).universe, 0, () => "crypto");
}
export async function listStocks(transport: Transport): Promise<Perp[]> {
  const info = new InfoClient({ transport });
  const [dexs, meta, categories] = await Promise.all([info.perpDexs(), info.meta({ dex: STOCK_DEX }), info.perpCategories()]);
  const dex = dexs.findIndex((d) => d?.name === STOCK_DEX);
  if (dex < 1 || meta.collateralToken !== USDC_TOKEN) throw new Error("Stock markets changed on Hyperliquid");
  const kinds = new Map<string, string>(categories);
  return number(meta.universe, 100_000 + dex * 10_000, (name) => {
    const kind = kinds.get(name);
    return name.startsWith(`${STOCK_DEX}:`) && (kind === "stocks" || kind === "indices") ? kind : undefined;
  });
}

export async function accountExists(transport: Transport, user: Address): Promise<boolean> {
  return (await new InfoClient({ transport }).userRole({ user })).role !== "missing";
}
/** Positions and orders on the crypto books and the stock books together. */
export async function readAccount(transport: Transport, user: Address) {
  const info = new InfoClient({ transport });
  const [crypto, stocks, a, b] = await Promise.all([
    info.clearinghouseState({ user }), info.clearinghouseState({ user, dex: STOCK_DEX }),
    info.frontendOpenOrders({ user }), info.frontendOpenOrders({ user, dex: STOCK_DEX }),
  ]);
  return { time: crypto.time, positions: [...crypto.assetPositions, ...stocks.assetPositions].map((p) => p.position), orders: [...a, ...b] };
}
export type Account = Awaited<ReturnType<typeof readAccount>>;

/** Everything an order depends on, read fresh from the exchange. */
export async function snapshot(transport: Transport, user: Address, perp: Perp): Promise<Snapshot> {
  const [asset, { positions, orders }] = await Promise.all([new InfoClient({ transport }).activeAssetData({ user, coin: perp.name }), readAccount(transport, user)]);
  const held = positions.find((p) => p.coin === perp.name);
  return {
    mark: Number(asset.markPx),
    available: { long: Number(asset.availableToTrade[0]), short: Number(asset.availableToTrade[1]) },
    leverage: { value: asset.leverage.value, isolated: asset.leverage.type === "isolated" },
    position: held && { size: Number(held.szi), leverage: held.leverage.value, isolated: held.leverage.type === "isolated" },
    waitingUsd: orders.filter((o) => o.coin === perp.name && !o.reduceOnly).reduce((sum, o) => sum + Number(o.sz) * Number(o.limitPx), 0),
  };
}

/** Lets a key that lives in this tab place orders for a day. It cannot withdraw or send money. */
export async function approveKey(transport: Transport, wallet: AbstractWallet, agentAddress: Address, validUntil: number, name = "aigo"): Promise<void> {
  await new ExchangeClient({ transport, wallet }).approveAgent({ agentAddress, agentName: `${name} valid_until ${validUntil}` });
}
export async function keyIsApproved(transport: Transport, user: Address, agentAddress: Address): Promise<boolean> {
  const agents = await new InfoClient({ transport }).extraAgents({ user });
  return agents.some((a) => a.address.toLowerCase() === agentAddress.toLowerCase() && (a.validUntil ?? Infinity) > Date.now());
}

/** The owner's main wallet allows the fee once, up to this rate. The trading key cannot do it. */
export async function feeIsApproved(transport: Transport, user: Address, fee: TradeFee): Promise<boolean> {
  return (await new InfoClient({ transport }).maxBuilderFee({ user, builder: fee.builder })) >= fee.tenthsBp;
}
export async function approveFee(transport: Transport, wallet: AbstractWallet, fee: TradeFee): Promise<void> {
  await new ExchangeClient({ transport, wallet }).approveBuilderFee({ builder: fee.builder, maxFeeRate: `${fee.tenthsBp / 1000}%` });
}

/** Every fill since a moment. The exchange cuts long lists, so a full page means the total is not known. */
export async function fillsSince(transport: Transport, user: Address, startTime: number) {
  const fills = await new InfoClient({ transport }).userFillsByTime({ user, startTime });
  if (fills.length >= 2000) throw new Error("There are too many trades today to add up.");
  return fills;
}

export function readStatuses(response: unknown): Outcome {
  const r = response as { status?: string; response?: unknown };
  if (typeof r?.response === "string") return { state: "refused", text: r.response };
  const statuses = (r?.response as { data?: { statuses?: unknown[] } } | undefined)?.data?.statuses;
  if (!statuses?.length) return { state: "unknown", text: "The exchange sent an answer aigo does not understand." };
  const errorOf = (s: unknown) => (s && typeof s === "object" && "error" in s ? String((s as { error: unknown }).error) : undefined);
  const first = statuses[0];
  const refused = errorOf(first);
  if (refused) return { state: "refused", text: refused };
  const lost = statuses.slice(1).map(errorOf).filter((e) => e !== undefined);
  const warning = lost.length ? { warning: `The stop loss or take profit was refused: ${lost.join("; ")}. Set it again on the position, or close it.` } : {};
  if (first && typeof first === "object" && "filled" in first) {
    const f = (first as { filled: { totalSz: string; avgPx: string } }).filled;
    return { state: "filled", text: `Filled ${f.totalSz} at ${f.avgPx}.`, ...warning };
  }
  return { state: "waiting", text: "The order is waiting on the exchange.", ...warning };
}

/**
 * Sends a plan once. It never sends the same order again by itself: if the answer gets lost,
 * it waits until the order can no longer be accepted and asks the exchange what became of it.
 * Only an order that opens a position carries the fee. If the owner takes back their yes to the fee,
 * closing and stop losses must still work.
 */
export async function send(transport: Transport, agent: AbstractWallet, user: Address, plan: Plan, clockSkewMs = 0, wait = sleep, fee: TradeFee | null = TRADE_FEE): Promise<Outcome> {
  const exchange = new ExchangeClient({ transport, wallet: agent });
  const asset = plan.orders[0].a;
  const builder = fee && !plan.orders[0].r ? { builder: { b: fee.builder, f: fee.tenthsBp } } : {};
  if (plan.setLeverage !== undefined) {
    try { await exchange.updateLeverage({ asset, isCross: false, leverage: plan.setLeverage }); }
    catch (e) { return { state: "refused", text: `No order was sent, because leverage could not be set. ${e instanceof ApiRequestError ? e.message : "The exchange did not answer."}` }; }
  }
  try {
    return readStatuses(await exchange.order({ orders: plan.orders, grouping: plan.grouping, ...builder }, { expiresAfter: Date.now() + clockSkewMs + ORDER_LIFE_MS }));
  } catch (e) {
    if (e instanceof ApiRequestError) return readStatuses(e.response);
  }
  await wait(ORDER_LIFE_MS + 2_000);
  try {
    const found = await new InfoClient({ transport }).orderStatus({ user, oid: plan.cloid });
    if (found.status === "unknownOid") return { state: "refused", text: "The order never reached the exchange. Nothing was opened." };
    return { state: found.order.status === "filled" ? "filled" : found.order.status === "open" ? "waiting" : "refused", text: `The connection dropped, but the exchange has the order. Its status is "${found.order.status}".` };
  } catch {
    return { state: "unknown", text: "The connection dropped and the order could not be checked. Look at your positions on Hyperliquid before trying again." };
  }
}

export async function cancel(transport: Transport, agent: AbstractWallet, asset: number, oid: number): Promise<void> {
  await new ExchangeClient({ transport, wallet: agent }).cancel({ cancels: [{ a: asset, o: oid }] });
}
