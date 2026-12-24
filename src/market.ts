import { z } from "zod";
import type { Account, Holding, Pool } from "./account.ts";

export type Group = "crypto" | "stocks" | "indices";
export interface Market {
  coin: string; // the exchange's own name: BTC, or xyz:NVDA for a stock
  market: Group;
  markPrice: number;
  change24hPct: number;
  fundingHourlyPct: number;
  fundingAnnualPct: number;
  openInterestUsd: number;
  volume24hUsd: number;
  maxLeverage: number;
  /** The exchange never lets this market share margin with other positions. */
  ownMarginOnly?: boolean;
}
export interface Candle { time: number; high: number; low: number; close: number }
export interface Level { price: number; size: number }
/** One settled hour of funding, in percent of the position. */
export interface FundingHour { time: number; hourlyPct: number }
/** Best prices first on both sides. */
export interface Book { time: number; bids: Level[]; asks: Level[] }
export interface MarketSource {
  crypto(): Promise<Market[]>;
  stocks(): Promise<Market[]>; // stocks, funds and indices
  candles(coin: string): Promise<Candle[]>;
  /** Settled funding of about the last three weeks, oldest first. */
  funding(coin: string): Promise<FundingHour[]>;
  /** The live order book. `digits` groups prices to that many significant digits. */
  book(coin: string, digits?: number): Promise<Book>;
  /** Open positions of any account, and the money behind them. `address` in lower case. */
  account(address: string): Promise<Account>;
}
/** The account works in a way aigo cannot calculate correctly. */
export class UnsupportedAccount extends Error {}

export class UpstreamError extends Error {}

const num = z.coerce.number().refine(Number.isFinite);
const Snapshot = z.tuple([
  z.object({ collateralToken: z.number().optional(), universe: z.array(z.object({ name: z.string(), maxLeverage: z.number(), isDelisted: z.boolean().optional(), onlyIsolated: z.boolean().optional() })) }),
  z.array(z.object({
    funding: z.string(), openInterest: z.string(), prevDayPx: z.string(),
    dayNtlVlm: z.string(), markPx: z.string().nullable(),
  })),
]);
const Categories = z.array(z.tuple([z.string(), z.string()]));
const Level = z.object({ px: num, sz: num });
const L2 = z.object({ time: z.number(), levels: z.tuple([z.array(Level), z.array(Level)]) });
const State = z.object({
  crossMarginSummary: z.object({ accountValue: num }),
  crossMaintenanceMarginUsed: num,
  assetPositions: z.array(z.object({ position: z.object({
    coin: z.string(), szi: num, positionValue: num, unrealizedPnl: num, marginUsed: num,
    leverage: z.object({ type: z.enum(["cross", "isolated"]), value: z.number() }),
    liquidationPx: num.nullable(),
  }) })),
});
const Wallet = z.object({ portfolioMarginEnabled: z.boolean().optional(), tokenToAvailableAfterMaintenance: z.array(z.tuple([z.number(), num])).optional() });
const FundingPast = z.array(z.object({ time: z.number(), fundingRate: num }));
const Candles = z.array(z.object({ t: z.number(), h: num, l: num, c: num }));

/** Caches one value for ttlMs and shares a single in-flight request between callers. */
function cached<T>(ttlMs: number, load: () => Promise<T>) {
  let value: { at: number; data: T } | undefined;
  let pending: Promise<T> | undefined;
  return (): Promise<T> => {
    if (value && Date.now() - value.at < ttlMs) return Promise.resolve(value.data);
    pending ??= load()
      .then((data) => { value = { at: Date.now(), data }; return data; })
      .finally(() => { pending = undefined; });
    return pending;
  };
}

/** Hyperliquid allows 1200 weight a minute per IP. Candles cost about 24 each, funding history 45, order books 2, accounts 6, prices 480 a minute in all.
 *  Candles, funding, books and accounts are loaded before payment, so without a cap, free quotes for many markets could use up the whole allowance. */
const CANDLE_LOADS_PER_MINUTE = 12;
const FUNDING_LOADS_PER_MINUTE = 3;
const BOOK_LOADS_PER_MINUTE = 60;
const ACCOUNT_LOADS_PER_MINUTE = 24;

/** Public Hyperliquid market data. Read-only: no key, no orders. */
export class Hyperliquid implements MarketSource {
  #candles = new Map<string, () => Promise<Candle[]>>();
  #funding = new Map<string, { until: number; data: Promise<FundingHour[]> }>();
  #books = new Map<string, () => Promise<Book>>();
  #accounts = new Map<string, { at: number; data: Promise<Account> }>();
  #loads = { candles: [] as number[], funding: [] as number[], books: [] as number[], accounts: [] as number[] };

  #room(kind: "candles" | "funding" | "books" | "accounts", most: number) {
    const now = Date.now(), recent = this.#loads[kind].filter((t) => now - t < 60_000);
    if (recent.length >= most) throw new UpstreamError(`Too many different ${kind === "accounts" ? "accounts" : "markets"} were requested. Try again in a minute`);
    this.#loads[kind] = [...recent, now];
  }

  async #info(body: unknown): Promise<unknown> {
    try {
      const res = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      return await res.json();
    } catch (cause) {
      throw new UpstreamError("Market data source did not answer", { cause });
    }
  }

  #parse<T>(schema: z.ZodType<T>, raw: unknown): T {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new UpstreamError("Market data source changed its format", { cause: parsed.error });
    return parsed.data;
  }

  #main = cached(5_000, async () => this.#parse(Snapshot, await this.#info({ type: "metaAndAssetCtxs" })));
  #xyz = cached(5_000, async () => this.#parse(Snapshot, await this.#info({ type: "metaAndAssetCtxs", dex: "xyz" })));

  crypto = cached(5_000, async () => this.#board(await this.#main(), () => "crypto"));

  /** Stock and index perps are run by trade.xyz on its own order books inside Hyperliquid. */
  stocks = cached(5_000, async () => {
    const kinds = await this.#kinds();
    return this.#board(await this.#xyz(), (name) => {
      const kind = kinds.get(name);
      return kind === "stocks" || kind === "indices" ? kind : undefined;
    });
  });
  #kinds = cached(600_000, async () => new Map(this.#parse(Categories, await this.#info({ type: "perpCategories" }))));

  #board([meta, stats]: z.infer<typeof Snapshot>, group: (name: string) => Group | undefined): Market[] {
    if ((meta.collateralToken ?? 0) !== 0) throw new UpstreamError("Market data source changed its settlement currency");
    if (meta.universe.length !== stats.length) throw new UpstreamError("Market data source sent mismatched lists");
    return meta.universe.flatMap((asset, i): Market[] => {
      const s = stats[i]!;
      const mark = Number(s.markPx);
      const prev = Number(s.prevDayPx);
      const market = group(asset.name);
      if (!market || asset.isDelisted || !(mark > 0) || !(prev > 0)) return [];
      const hourly = Number(s.funding) * 100;
      return [{
        coin: asset.name,
        market,
        markPrice: mark,
        change24hPct: (mark / prev - 1) * 100,
        fundingHourlyPct: hourly,
        fundingAnnualPct: hourly * 24 * 365,
        openInterestUsd: Number(s.openInterest) * mark,
        volume24hUsd: Number(s.dayNtlVlm),
        maxLeverage: asset.maxLeverage,
        ...(asset.onlyIsolated && { ownMarginOnly: true }),
      }];
    });
  }

  /** Hourly candles for about 8 days. `coin` must already be a listed market. */
  candles(coin: string): Promise<Candle[]> {
    let load = this.#candles.get(coin);
    if (!load) {
      load = cached(300_000, async () => {
        const endTime = Date.now();
        this.#room("candles", CANDLE_LOADS_PER_MINUTE);
        const raw = await this.#info({
          type: "candleSnapshot",
          req: { coin, interval: "1h", startTime: endTime - 200 * 3_600_000, endTime },
        });
        return this.#parse(Candles, raw).map((c) => ({ time: c.t, high: c.h, low: c.l, close: c.c }));
      });
      this.#candles.set(coin, load);
    }
    return load();
  }

  /** 500 hours, the most one request gives. A new line comes once an hour, so one look is good until shortly after the next full hour. */
  funding(coin: string): Promise<FundingHour[]> {
    const now = Date.now(), known = this.#funding.get(coin);
    if (known && now < known.until) return known.data;
    this.#room("funding", FUNDING_LOADS_PER_MINUTE);
    const data = this.#info({ type: "fundingHistory", coin, startTime: now - 499 * 3_600_000 }).then((raw) => this.#parse(FundingPast, raw).map((f) => ({ time: f.time, hourlyPct: f.fundingRate * 100 })));
    this.#funding.set(coin, { until: (Math.floor(now / 3_600_000) + 1) * 3_600_000 + 60_000, data });
    data.catch(() => this.#funding.delete(coin));
    return data;
  }

  /** `coin` must already be a listed market. */
  book(coin: string, digits?: number): Promise<Book> {
    const key = `${coin} ${digits ?? ""}`;
    let load = this.#books.get(key);
    if (!load) {
      load = cached(2_000, async () => {
        this.#room("books", BOOK_LOADS_PER_MINUTE);
        const { time, levels } = this.#parse(L2, await this.#info({ type: "l2Book", coin, ...(digits && { nSigFigs: digits }) }));
        const [bids, asks] = levels.map((side) => side.map((l) => ({ price: l.px, size: l.sz }))) as [Level[], Level[]];
        return { time, bids, asks };
      });
      this.#books.set(key, load);
    }
    return load();
  }

  account(address: string): Promise<Account> {
    const now = Date.now();
    for (const [k, v] of this.#accounts) if (now - v.at > 10_000) this.#accounts.delete(k); else break; // oldest first
    const known = this.#accounts.get(address);
    if (known) return known.data;
    this.#room("accounts", ACCOUNT_LOADS_PER_MINUTE);
    const data = this.#account(address);
    this.#accounts.set(address, { at: now, data });
    data.catch(() => this.#accounts.delete(address));
    return data;
  }
  async #account(user: string): Promise<Account> {
    const ask = async <T>(schema: z.ZodType<T>, body: object) => this.#parse(schema, await this.#info({ ...body, user }));
    const [main, xyz, wallet, ...boards] = await Promise.all([
      ask(State, { type: "clearinghouseState" }), ask(State, { type: "clearinghouseState", dex: "xyz" }), ask(Wallet, { type: "spotClearinghouseState" }),
      this.#main(), this.#xyz(),
    ]);
    if (wallet.portfolioMarginEnabled) throw new UnsupportedAccount("This account uses portfolio margin, which the account check cannot work out yet");
    const funding = new Map(boards.flatMap(([meta, stats]) => meta.universe.map((a, i) => [a.name, Number(stats[i]?.funding) * 100] as const)));
    const holdings = (s: z.infer<typeof State>) => s.assetPositions.filter(({ position: p }) => p.szi !== 0).map(({ position: p }): Holding => ({
      coin: p.coin, side: p.szi > 0 ? "long" : "short", valueUsd: p.positionValue, markPrice: p.positionValue / Math.abs(p.szi),
      leverage: p.leverage.value, margin: p.leverage.type === "cross" ? "shared" : "own", marginUsd: p.marginUsed, profitUsd: p.unrealizedPnl,
      liquidationPrice: p.liquidationPx, fundingHourlyPct: Number.isFinite(funding.get(p.coin)) ? funding.get(p.coin)! : null,
    }));
    const all = [holdings(main), holdings(xyz)] as const;
    const shared = (h: Holding[]) => h.filter((x) => x.margin === "shared");
    const need = [main.crossMaintenanceMarginUsed, xyz.crossMaintenanceMarginUsed] as const;
    // A unified account has one purse for both exchanges, and Hyperliquid says what is left of USDC (token 0) after maintenance.
    const spare = wallet.tokenToAvailableAfterMaintenance?.find(([token]) => token === 0)?.[1];
    const pools: Pool[] = wallet.tokenToAvailableAfterMaintenance
      ? [{ name: "unified account", equityUsd: (spare ?? 0) + need[0] + need[1], maintenanceUsd: need[0] + need[1], holdings: shared(all.flat()) }]
      : [
        { name: "main account", equityUsd: main.crossMarginSummary.accountValue, maintenanceUsd: need[0], holdings: shared(all[0]) },
        { name: "trade.xyz account", equityUsd: xyz.crossMarginSummary.accountValue, maintenanceUsd: need[1], holdings: shared(all[1]) },
      ];
    return { pools, own: all.flat().filter((h) => h.margin === "own") };
  }
}
