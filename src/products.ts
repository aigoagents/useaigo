import { z } from "zod";
import { checkAccount, type Account } from "./account.ts";
import { analyze, checkPosition, MIN_CANDLES, round } from "./analysis.ts";
import { BOOK_STEPS, orderCost } from "./depth.ts";
import { UnsupportedAccount, UpstreamError, type Book, type Candle, type FundingHour, type Market, type MarketSource } from "./market.ts";
import { MIN_HOURS, remember } from "./memory.ts";
import { checkSeller, type SellerRecord } from "./seller.ts";
import { checkToken, NotAToken, type TokenTest } from "./token.ts";
import { NoRoom, whatIf, type PlannedTrade } from "./whatif.ts";

/** Everything the answers are made from: the exchange, and USDC payments on Base. */
export interface Source extends MarketSource { seller(address: string): Promise<SellerRecord>; token(address: string, usd: number): Promise<TokenTest>; /** Opens a live view. Without it none is sold. */ live?(coins: string[]): { pass: string; until: string } }

/** One payment, then a look every few seconds until the time is up. */
export const LIVE = { minutes: 30, coins: 5, everySeconds: 5, stream: "/v1/live/stream" } as const;
/** One market in a look. */
export interface LiveRow { coin: string; market: Market["market"]; markPrice: number; change24hPct: number; fundingAnnualPct: number; crowded: "longs" | "shorts" | "nobody"; openInterestUsd: number; volume24hUsd: number }

export class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface Product {
  id: "data" | "analysis" | "tool" | "depth" | "account" | "seller" | "token" | "memory" | "whatif" | "live";
  name: string;
  path: string;
  priceUsd: string;
  description: string;
  params: Record<string, string>;
  example: string;
  tags: string[];
  /** What the catalog shows agents: a valid request and an example answer. */
  sample: { input: Record<string, string | number>; output: Record<string, unknown> };
  query: z.ZodObject;
  /** Checks the request before any payment, then returns the work to do once paid. */
  prepare(query: unknown, source: Source): Promise<() => Promise<unknown>>;
}

function parse<T>(schema: z.ZodType<T>, query: unknown): T {
  const r = schema.safeParse(query);
  if (r.success) return r.data;
  throw new RequestError(400, r.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; "));
}

const Coin = z.string().min(1).max(20).describe("Market name, for example BTC or NVDA. Where crypto and a stock share a name, xyz:STX means the stock");

export async function findMarket(source: Pick<MarketSource, "crypto" | "stocks">, coin: string): Promise<Market> {
  // Exact name first: kPEPE and similar names are case-sensitive.
  const pick = (all: Market[], name: string) => all.find((x) => x.coin === name) ?? all.find((x) => x.coin.toLowerCase() === name.toLowerCase());
  // A bare name means crypto when both exist: STX is Stacks, xyz:STX is Seagate.
  const m = (coin.includes(":") ? undefined : pick(await source.crypto(), coin)) ?? pick(await source.stocks(), coin.includes(":") ? coin : `xyz:${coin}`);
  if (!m) throw new RequestError(404, `No perp market called "${coin}". Free list: /api/board?all=1`);
  return m;
}

async function history(source: MarketSource, coin: string) {
  const candles = await source.candles(coin);
  if (candles.length < MIN_CANDLES) throw new RequestError(422, `${coin} is too new: not enough price history yet`);
  return candles;
}

const DataQuery = z.strictObject({
  market: z.enum(["crypto", "stocks", "indices", "all"]).default("crypto").describe("Which markets to list"),
  sort: z.enum(["volume", "openInterest", "funding", "change"]).default("volume").describe("Largest first. Funding and change sort by size, whichever direction"),
  limit: z.coerce.number().int().min(1).max(100).default(20).describe("How many markets to return"),
});
const AnalysisQuery = z.strictObject({ coin: Coin });
const ToolQuery = z.strictObject({
  coin: Coin,
  side: z.enum(["long", "short"]),
  leverage: z.coerce.number().min(1).max(100).describe("From 1 up to the market's own maximum"),
  margin: z.coerce.number().positive().max(10_000_000).describe("Collateral in USD"),
});

const DepthQuery = z.strictObject({
  coin: Coin,
  side: z.enum(["buy", "sell"]).describe("buy opens a long or closes a short, sell the other way round"),
  usd: z.coerce.number().min(10).max(10_000_000).describe("Order value in USD, not the margin"),
});

const AccountQuery = z.strictObject({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a wallet address, 0x and 40 characters").describe("The Hyperliquid account to check. Its positions are public"),
});

const MemoryQuery = z.strictObject({ coin: Coin });
const LiveQuery = z.strictObject({ coins: z.string().min(1).max(120).describe(`One to ${LIVE.coins} market names with commas between them, for example BTC,ETH,NVDA`) });
const WhatIfQuery = z.strictObject({
  address: AccountQuery.shape.address,
  coin: Coin,
  side: z.enum(["long", "short"]),
  usd: z.coerce.number().min(10).max(10_000_000).describe("Position value in USD, not the margin"),
  leverage: z.coerce.number().min(1).max(100).describe("From 1 up to the market's own maximum"),
  margin: z.enum(["shared", "own"]).default("shared").describe("shared: the whole account stands behind the trade. own: only its own margin. Some markets only know own"),
});

const SellerQuery = z.strictObject({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a wallet address, 0x and 40 characters").describe("The address that gets the money, called payTo in an x402 price"),
});
const TokenQuery = z.strictObject({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a contract address, 0x and 40 characters").describe("The token's contract on Base"),
  usd: z.coerce.number().min(1).max(100_000).default(50).describe("How much to buy and sell in the test, in USD. No real money moves"),
});
/** A payment is signed for 60 seconds. An answer that takes longer than this could no longer be paid for. */
const PATIENCE_MS = 40_000;

/** Work on Base takes seconds, so it runs once the payment is checked. If it fails or is too slow, nothing is charged. */
async function inTime<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new UpstreamError(`Base is slow right now and this ${what} is still being read. Ask again in a minute`)), PATIENCE_MS); });
  const read = work.catch((cause: Error) => { throw cause instanceof NotAToken ? new RequestError(422, cause.message) : new UpstreamError(cause.message.startsWith("Too many") ? cause.message : "Base did not answer", { cause }); });
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

const sorters: Record<z.infer<typeof DataQuery>["sort"], (m: Market) => number> = {
  volume: (m) => m.volume24hUsd,
  openInterest: (m) => m.openInterestUsd,
  funding: (m) => Math.abs(m.fundingAnnualPct),
  change: (m) => Math.abs(m.change24hPct),
};

/** JSON schema of a query, without the fields that have a default in `required`. */
export function schemaOf(query: z.ZodObject): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(query, { io: "output" });
  return { ...schema, required: Object.keys(query.shape).filter((k) => !(query.shape[k] as z.ZodType).safeParse(undefined).success) };
}
async function listMarkets(source: MarketSource, which: z.infer<typeof DataQuery>["market"]): Promise<Market[]> {
  if (which === "crypto") return source.crypto();
  if (which === "all") return (await Promise.all([source.crypto(), source.stocks()])).flat();
  return (await source.stocks()).filter((m) => m.market === which);
}

const row = ({ ownMarginOnly: _, ...m }: Market) => ({
  ...m,
  change24hPct: round(m.change24hPct),
  fundingHourlyPct: round(m.fundingHourlyPct, 6),
  fundingAnnualPct: round(m.fundingAnnualPct, 2),
  openInterestUsd: Math.round(m.openInterestUsd),
  volume24hUsd: Math.round(m.volume24hUsd),
});
// Made-up numbers in the real answer's shape, so the examples can never drift from the code.
const BTC: Market = { coin: "BTC", market: "crypto", markPrice: 45000, change24hPct: 0.9, fundingHourlyPct: 0.00125, fundingAnnualPct: 10.95, openInterestUsd: 2_100_000_000, volume24hUsd: 2_700_000_000, maxLeverage: 40 };
const HOURS: Candle[] = Array.from({ length: 200 }, (_, i) => { const close = 45000 + 600 * Math.sin(i / 14); return { time: i, high: close + 90, low: close - 90, close }; });
const BOOK: Book = { time: Date.UTC(2026, 11, 23, 12), bids: [{ price: 44999, size: 2 }, { price: 44990, size: 9 }], asks: [{ price: 45001, size: 1 }, { price: 45010, size: 9 }] };
/** HLP Strategy A, a public vault of Hyperliquid itself. It always has positions, so the example works for anybody who tries it. */
const VAULT = "0x010461c14e146ac35fe42271bdc1134ee31c703a";
const HELD: Account = {
  pools: [{ name: "main account", equityUsd: 1000, maintenanceUsd: 50, holdings: [
    { coin: "BTC", side: "long", valueUsd: 4000, markPrice: 45000, leverage: 5, margin: "shared", marginUsd: 800, profitUsd: 120, liquidationPrice: 34177.22, fundingHourlyPct: 0.00125 },
  ] }],
  own: [{ coin: "ETH", side: "short", valueUsd: 500, markPrice: 1500, leverage: 10, margin: "own", marginUsd: 50, profitUsd: -4, liquidationPrice: 1629.63, fundingHourlyPct: 0.00125 }],
};
const PAST: FundingHour[] = Array.from({ length: 500 }, (_, i) => ({ time: Date.UTC(2026, 11, 3) + i * 3_600_000, hourlyPct: i > 460 || (i > 120 && i < 150) ? 0.005 : 0.00125 }));
const PLANNED: PlannedTrade = { side: "long", usd: 500, leverage: 5, margin: "shared" };
/** aigo's own receiver on Base, so the example holds aigo to the same rules as everybody else. */
const TILL = "0xfaBcD149A7CC41c2783587dF1bf57a6E914d360D";
const who = (n: number) => `0x${String(n).padStart(40, "0")}`;
const SOLD: SellerRecord = {
  address: TILL.toLowerCase(), from: Date.UTC(2026, 11, 16, 12), to: Date.UTC(2026, 11, 23, 12),
  payments: Array.from({ length: 60 }, (_, i) => ({ buyer: who(1 + (i * i) % 23), usd: 0.01, order: 100 + i, at: Date.UTC(2026, 11, 17, i), transaction: `0x${i}` })),
  sampled: Array.from({ length: 12 }, (_, i) => who(1 + i)), arrivals: [{ from: TILL.toLowerCase(), to: who(1), order: 50 }], contracts: [], signed: { checked: 20, signed: 20 }, agentIds: 0,
};
/** $AIGO, so the example holds aigo's own token to the same test. The numbers have its shape on 2026-12-24. */
const BOUGHT: TokenTest = {
  address: "0x9d5e07464395e0fb23a117defb2af3eba61cb601", symbol: "AIGO", usd: 50, pools: 3, fullestUsd: 6223.3, outOfReach: [], bornAt: Date.UTC(2026, 11, 23, 5, 43, 21), changeable: false, owner: null, block: 74_423_292, at: Date.UTC(2026, 11, 24, 1, 0),
  tries: [{ venue: "Uniswap v4", against: "ETH", pool: "0xf2a736c03c2704b33d84a126f4c98ac62f24e270fb0cabaeace27e8dac95f71f", bought: true, now: 0.9409, dayLater: 0.9409, keepsBuying: 0, keepsSelling: 0 }],
};
const answer = (p: Pick<Product, "id">, data: object) => ({ product: p.id, asOf: "2026-12-23T12:00:00.000Z", ...data, notice: "Market information only, not financial advice." });

export const products: Product[] = [
  {
    id: "data",
    name: "Market data",
    path: "/v1/data/markets",
    priceUsd: "0.005",
    description: "aigo: price, 24 hour change, funding, open interest, volume and maximum leverage for up to 100 Hyperliquid perp markets in one call. Covers crypto, about 120 stocks and funds such as NVDA and TSLA, and indices such as SP500. Useful for finding crowded or active markets.",
    tags: ["perps", "hyperliquid", "funding-rate", "stocks", "market-data"],
    sample: { input: { market: "stocks", sort: "volume", limit: 10 }, output: answer({ id: "data" }, { markets: [row(BTC)] }) },
    query: DataQuery,
    params: { market: "crypto, stocks, indices or all (default crypto)",  sort: "volume, openInterest, funding or change (default volume)", limit: "1 to 100 (default 20)" },
    example: "/v1/data/markets?market=stocks&limit=10",
    async prepare(query, source) {
      const q = parse(DataQuery, query);
      const all = await listMarkets(source, q.market);
      return async () => ({
        markets: all.toSorted((a, b) => sorters[q.sort](b) - sorters[q.sort](a)).slice(0, q.limit).map(row),
      });
    },
  },
  {
    id: "analysis",
    name: "Market analysis",
    path: "/v1/analysis",
    priceUsd: "0.01",
    description: "aigo: trend, volatility, typical hourly move and who pays funding for one Hyperliquid perp market, crypto or stock. Worked out with fixed, documented rules on about eight days of hourly candles, so the same data always gives the same answer.",
    tags: ["perps", "hyperliquid", "technical-analysis", "trend", "volatility"],
    sample: { input: { coin: "BTC" }, output: answer({ id: "analysis" }, analyze(BTC, HOURS)) },
    query: AnalysisQuery,
    params: { coin: "market name, for example BTC or NVDA" },
    example: "/v1/analysis?coin=BTC",
    async prepare(query, source) {
      const m = await findMarket(source, parse(AnalysisQuery, query).coin);
      const candles = await history(source, m.coin);
      return async () => analyze(m, candles);
    },
  },
  {
    id: "tool",
    name: "Position check",
    path: "/v1/tools/position-check",
    priceUsd: "0.002",
    description: "aigo: estimated liquidation price, its distance in percent and in typical hourly moves, and daily funding cost for a Hyperliquid perp position that is not open yet. Works for crypto and stocks. Useful before opening a leveraged position. Places no trades.",
    tags: ["perps", "hyperliquid", "liquidation", "risk", "leverage"],
    sample: { input: { coin: "BTC", side: "long", leverage: 5, margin: 100 }, output: answer({ id: "tool" }, checkPosition(BTC, HOURS, { side: "long", leverage: 5, marginUsd: 100 })) },
    query: ToolQuery,
    params: { coin: "market name, for example BTC or NVDA", side: "long or short", leverage: "1 up to the market's maximum", margin: "collateral in USD" },
    example: "/v1/tools/position-check?coin=BTC&side=long&leverage=5&margin=100",
    async prepare(query, source) {
      const q = parse(ToolQuery, query);
      const m = await findMarket(source, q.coin);
      if (q.leverage > m.maxLeverage) throw new RequestError(400, `leverage: ${m.coin} allows at most ${m.maxLeverage}x`);
      const candles = await history(source, m.coin);
      return async () => checkPosition(m, candles, { side: q.side, leverage: q.leverage, marginUsd: q.margin });
    },
  },
  {
    id: "depth",
    name: "Order cost",
    path: "/v1/tools/order-cost",
    priceUsd: "0.003",
    description: "aigo: what a market order of a given size would really cost to fill on one Hyperliquid perp market, worked out from the live order book: average and worst price, spread, and the cost in percent and USD. Works for crypto and stocks. Useful for sizing an order before sending it. Places no trades.",
    tags: ["perps", "hyperliquid", "order-book", "slippage", "liquidity"],
    sample: { input: { coin: "BTC", side: "buy", usd: 100_000 }, output: answer({ id: "depth" }, orderCost(BTC, [BOOK], "buy", 100_000)!) },
    query: DepthQuery,
    params: { coin: "market name, for example BTC or NVDA", side: "buy or sell", usd: "order value in USD, 10 to 10,000,000" },
    example: "/v1/tools/order-cost?coin=NVDA&side=buy&usd=25000",
    async prepare(query, source) {
      const q = parse(DepthQuery, query);
      const m = await findMarket(source, q.coin);
      const books: Book[] = [];
      for (const digits of BOOK_STEPS) {
        books.push(await source.book(m.coin, digits));
        const cost = orderCost(m, books, q.side, q.usd);
        if (cost) return async () => cost;
      }
      throw new RequestError(422, `The visible order book of ${m.coin} is too thin for $${q.usd}. Try a smaller order`);
    },
  },
  {
    id: "account",
    name: "Account check",
    path: "/v1/tools/account-check",
    priceUsd: "0.004",
    description: "aigo: every open perp position of one Hyperliquid account in one answer, crypto and stocks together: total and net exposure, leverage of the whole account, funding per day, which position is closest to liquidation, and how far all markets would have to fall or rise together before something is liquidated. Reads public data only and needs no key. Places no trades.",
    tags: ["perps", "hyperliquid", "portfolio", "risk", "liquidation"],
    sample: { input: { address: VAULT }, output: answer({ id: "account" }, checkAccount(HELD)) },
    query: AccountQuery,
    params: { address: "the Hyperliquid account, 0x and 40 characters" },
    example: `/v1/tools/account-check?address=${VAULT}`,
    async prepare(query, source) {
      const { address } = parse(AccountQuery, query);
      const account = await source.account(address.toLowerCase()).catch((e) => { throw e instanceof UnsupportedAccount ? new RequestError(422, e.message) : e; });
      if (!account.own.length && account.pools.every((p) => !p.holdings.length)) throw new RequestError(422, "This account has no open perp positions on Hyperliquid or trade.xyz");
      return async () => checkAccount(account);
    },
  },
  {
    id: "seller",
    name: "Seller check",
    path: "/v1/tools/seller-check",
    priceUsd: "0.006",
    description: "aigo: who really pays an x402 seller, read from USDC payments on Base itself. For one receiving address: payments and buyers of up to a week, how many came back, how much depends on one buyer, and whether buyers got their money from the seller first. Useful before paying a service for the first time. Facts and a fixed reading, not a recommendation.",
    tags: ["x402", "base", "trust", "reputation", "payments"],
    sample: { input: { address: TILL }, output: answer({ id: "seller" }, checkSeller(SOLD)) },
    query: SellerQuery,
    params: { address: "the address that gets the money (payTo), 0x and 40 characters" },
    example: `/v1/tools/seller-check?address=${TILL}`,
    async prepare(query, source) {
      const { address } = parse(SellerQuery, query);
      return async () => checkSeller(await inTime(source.seller(address), "seller"));
    },
  },
  {
    id: "token",
    name: "Token check",
    path: "/v1/tools/token-check",
    priceUsd: "0.007",
    description: "aigo: can this token on Base be sold again? Buys it with made-up money and sells it back, two seconds and a day later, in a simulation on real pools that is thrown away. Says how much comes back, what the token itself keeps, how full its pools are, how old it is and if its code can change. Covers Uniswap v2, v3 and v4, Aerodrome and PancakeSwap. Useful before an agent buys a token it does not know. Places no trades, and is not a recommendation.",
    tags: ["base", "token", "honeypot", "swap", "risk"],
    sample: { input: { address: BOUGHT.address, usd: 50 }, output: answer({ id: "token" }, checkToken(BOUGHT)) },
    query: TokenQuery,
    params: { address: "the token's contract on Base, 0x and 40 characters", usd: "size of the test in USD, 1 to 100,000 (default 50)" },
    example: `/v1/tools/token-check?address=${BOUGHT.address}`,
    async prepare(query, source) {
      const { address, usd } = parse(TokenQuery, query);
      return async () => checkToken(await inTime(source.token(address, usd), "token"));
    },
  },
  {
    id: "memory",
    name: "Market memory",
    path: "/v1/tools/market-memory",
    priceUsd: "0.008",
    description: "aigo: how long one side of a Hyperliquid perp market has been crowded, and how unusual that is for this market. Read from about three weeks of funding that was really settled, hour by hour: the current stretch, earlier ones, averages of a day, a week and all of it, and what a position would have paid. Works for crypto and stocks. Fixed, documented rules. Describes the past and predicts nothing.",
    tags: ["perps", "hyperliquid", "funding-rate", "history", "sentiment"],
    sample: { input: { coin: "BTC" }, output: answer({ id: "memory" }, remember(BTC, PAST)) },
    query: MemoryQuery,
    params: { coin: "market name, for example BTC or NVDA" },
    example: "/v1/tools/market-memory?coin=BTC",
    async prepare(query, source) {
      const m = await findMarket(source, parse(MemoryQuery, query).coin);
      const past = await source.funding(m.coin);
      if (past.length < MIN_HOURS) throw new RequestError(422, `${m.coin} is too new: not enough funding history yet`);
      return async () => remember(m, past);
    },
  },
  {
    id: "whatif",
    name: "What if",
    path: "/v1/tools/what-if",
    priceUsd: "0.009",
    description: "aigo: adds one planned perp trade to a Hyperliquid account and shows the whole account before and after: leverage, net exposure, funding per day, the new liquidation price, and how far all markets would have to fall or rise until something is liquidated. Works for crypto and stocks. Useful before sending an order. Reads public data only, needs no key and places no trades.",
    tags: ["perps", "hyperliquid", "portfolio", "risk", "simulation"],
    sample: { input: { address: VAULT, coin: "BTC", side: "long", usd: 500, leverage: 5 }, output: answer({ id: "whatif" }, whatIf(HELD, BTC, PLANNED, new Map([["BTC", 40]]))) },
    query: WhatIfQuery,
    params: { address: "the Hyperliquid account, 0x and 40 characters", coin: "market name, for example BTC or NVDA", side: "long or short", usd: "position value in USD, 10 to 10,000,000", leverage: "1 up to the market's maximum", margin: "shared or own (default shared, own where the market knows nothing else)" },
    example: `/v1/tools/what-if?address=${VAULT}&coin=BTC&side=long&usd=500&leverage=5`,
    async prepare(query, source) {
      const q = parse(WhatIfQuery, query), m = await findMarket(source, q.coin);
      if (q.leverage > m.maxLeverage) throw new RequestError(400, `leverage: ${m.coin} allows at most ${m.maxLeverage}x`);
      const [account, crypto, stocks] = await Promise.all([source.account(q.address.toLowerCase()).catch((e) => { throw e instanceof UnsupportedAccount ? new RequestError(422, e.message) : e; }), source.crypto(), source.stocks()]);
      const most = new Map([...crypto, ...stocks].map((x) => [x.coin, x.maxLeverage]));
      try {
        const result = whatIf(account, m, { side: q.side, usd: q.usd, leverage: q.leverage, margin: m.ownMarginOnly ? "own" : q.margin }, most);
        return async () => result;
      } catch (e) { throw e instanceof NoRoom ? new RequestError(422, e.message) : e; } // before any payment, so it costs nothing
    },
  },
  {
    id: "live",
    name: "Live view",
    path: "/v1/live",
    priceUsd: "0.013",
    description: `aigo: a stream instead of a snapshot. One payment opens up to ${LIVE.coins} Hyperliquid perp markets, crypto or stocks, for ${LIVE.minutes} minutes: a look every ${LIVE.everySeconds} seconds with price, 24 hour change, funding, the crowded side, open interest and volume, each look signed by aigo. The answer holds a pass for the stream, sent as server-sent events. A broken connection can be opened again with the same pass at no cost.`,
    tags: ["perps", "hyperliquid", "stream", "realtime", "market-data"],
    sample: { input: { coins: "BTC,NVDA" }, output: answer({ id: "live" }, { markets: ["BTC", "xyz:NVDA"], pass: "the pass", until: "2026-12-23T12:30:00.000Z", stream: LIVE.stream, everySeconds: LIVE.everySeconds, how: "GET the stream with the header Authorization: Bearer <pass>" }) },
    query: LiveQuery,
    params: { coins: `one to ${LIVE.coins} market names with commas between them` },
    example: "/v1/live?coins=BTC,ETH",
    async prepare(query, source) {
      const names = [...new Set(parse(LiveQuery, query).coins.split(",").map((c) => c.trim()).filter(Boolean))];
      if (!names.length || names.length > LIVE.coins) throw new RequestError(400, `coins: name one to ${LIVE.coins} markets`);
      if (!source.live) throw new RequestError(503, "The live view is not set up on this server");
      const markets: string[] = [];
      for (const n of names) markets.push((await findMarket(source, n)).coin);
      // The half hour begins with the answer, not with the question.
      return async () => ({ markets, ...source.live!([...new Set(markets)]), stream: LIVE.stream, everySeconds: LIVE.everySeconds, how: "GET the stream with the header Authorization: Bearer <pass>" });
    },
  },
];

/** The same answer for a sealed question. The address names the product and nothing else. */
export const sealedPath = (p: Pick<Product, "id">) => `/v1/sealed/${p.id}`;
/** No single answer but a week of looking, so it has a door of its own and is only sold closed. */
export const WATCH = { id: "watch", name: "Tap on the shoulder", path: "/v1/sealed/watch", priceUsd: "0.012", days: 7, letters: 10 } as const;
/** Not an answer but a mark on Base: the payment itself is what the buyer wants. Paid by wallet only, because it is there to be seen. */
export const STAMP = { id: "stamp", name: "Stamp on Base", path: "/v1/stamp", priceUsd: "0.011" } as const;
