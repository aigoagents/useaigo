import { spentToday, unitsToUsd } from "../src/budget.ts";
import { createBuyer } from "../src/buyer.ts";
import { limits as readLimits, readKey, run, site } from "./home.ts";

export type MarketGroup = "crypto" | "stocks" | "indices";
export interface Market {
  /** The exchange's own name: BTC, or xyz:NVDA for a stock. */
  coin: string;
  market: MarketGroup;
  markPrice: number;
  change24hPct: number;
  fundingHourlyPct: number;
  fundingAnnualPct: number;
  openInterestUsd: number;
  volume24hUsd: number;
  maxLeverage: number;
}
export interface Analysis {
  coin: string;
  market: MarketGroup;
  markPrice: number;
  trend: "up" | "down" | "flat";
  emaGapPct: number;
  change24hPct: number;
  /** A typical hourly move, in percent of the price. */
  atrPct: number;
  volatilityAnnualPct: number;
  fundingAnnualPct: number;
  fundingPaidBy: "longs" | "shorts" | "nobody";
  openInterestUsd: number;
  volume24hUsd: number;
  notes: string[];
  method: string;
}
export interface PositionCheck {
  coin: string;
  market: MarketGroup;
  side: "long" | "short";
  leverage: number;
  marginUsd: number;
  notionalUsd: number;
  size: number;
  entryPrice: number;
  /** null when the position has no liquidation price, such as a 1x long. */
  liquidationPrice: number | null;
  distanceToLiquidationPct: number | null;
  distanceInHourlyAtr: number | null;
  fundingPerDayUsd: number;
  fundingDirection: "you pay" | "you receive" | "none";
  assumptions: string;
}
export interface OrderCost {
  coin: string;
  market: MarketGroup;
  side: "buy" | "sell";
  usd: number;
  size: number;
  midPrice: number;
  averagePrice: number;
  worstPrice: number;
  spreadPct: number;
  /** How much worse than the middle price the whole order fills. Hyperliquid's own fee comes on top. */
  costPct: number;
  costUsd: number;
  bookTime: string;
  assumptions: string;
}
/** aigo's signature under what it delivered, to whom and when. Check one at useaigo.com/proof. */
export interface Receipt {
  format: string;
  payload: { version: number; network: string; resourceUrl: string; payer: string; issuedAt: number; transaction: string };
  signature: string;
}
/** An answer, when it was made, and what it cost. */
export type Paid<T> = T & { product: string; asOf: string; notice: string; paid: { transaction: string | undefined; receipt: Receipt | undefined } };

export interface AigoOptions {
  /** Key of a small wallet that holds USDC on Base. Left out: BUYER_PRIVATE_KEY, then the wallet made by `npx useaigo wallet`. */
  privateKey?: `0x${string}`;
  /** Most to pay for one answer, in USD. Default "0.02". */
  maxUsdPerCall?: string;
  /** Most to pay in one UTC day, in USD. Default "0.25". Every program on this computer that uses aigo counts toward the same day. */
  maxUsdPerDay?: string;
}
export interface Aigo {
  /** Free. Every market name aigo knows. Stocks include funds and indices. */
  names(): Promise<{ crypto: string[]; stocks: string[] }>;
  /** $0.005. Price, funding, open interest and volume for many markets. */
  marketData(query?: { market?: MarketGroup | "all"; sort?: "volume" | "openInterest" | "funding" | "change"; limit?: number }): Promise<Paid<{ markets: Market[] }>>;
  /** $0.01. Trend, volatility and who pays funding for one market. */
  analysis(query: { coin: string }): Promise<Paid<Analysis>>;
  /** $0.002. Estimated liquidation price and daily funding of a position that is not open yet. */
  positionCheck(query: { coin: string; side: "long" | "short"; leverage: number; margin: number }): Promise<Paid<PositionCheck>>;
  /** $0.003. What a market order of this size would cost to fill right now. */
  orderCost(query: { coin: string; side: "buy" | "sell"; usd: number }): Promise<Paid<OrderCost>>;
  /** Free. What this computer has booked for aigo today, such as "$0.017". */
  spentToday(): string;
}

/** Buys perp market answers from useaigo.com with x402. Pays real USDC on Base, only to aigo and only inside the limits. */
export function createAigo(options: AigoOptions = {}): Aigo {
  const limits = readLimits(options);
  const buy = async (path: string, query: object = {}): Promise<any> => {
    const key = readKey(options.privateKey);
    if (!key) throw new Error(`No wallet yet. Make one with: ${run} wallet`);
    const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    const { data, transaction, receipt } = await createBuyer(site, key, limits)(`${path}?${search}`);
    return { ...data, paid: { transaction, receipt } };
  };
  return {
    async names() {
      const res = await fetch(new URL("/api/board?all=1", site), { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`aigo answered ${res.status}`);
      const { coins, stocks } = await res.json() as { coins: string[]; stocks: string[] };
      return { crypto: coins, stocks };
    },
    marketData: (query) => buy("/v1/data/markets", query),
    analysis: (query) => buy("/v1/analysis", query),
    positionCheck: (query) => buy("/v1/tools/position-check", query),
    orderCost: (query) => buy("/v1/tools/order-cost", query),
    spentToday: () => unitsToUsd(spentToday(limits.ledgerFile)),
  };
}
