import { z } from "zod";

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
}
export interface Candle { time: number; high: number; low: number; close: number }
export interface Level { price: number; size: number }
/** Best prices first on both sides. */
export interface Book { time: number; bids: Level[]; asks: Level[] }
export interface MarketSource {
  crypto(): Promise<Market[]>;
  stocks(): Promise<Market[]>; // stocks, funds and indices
  candles(coin: string): Promise<Candle[]>;
  /** The live order book. `digits` groups prices to that many significant digits. */
  book(coin: string, digits?: number): Promise<Book>;
}

export class UpstreamError extends Error {}

const num = z.coerce.number().refine(Number.isFinite);
const Snapshot = z.tuple([
  z.object({ collateralToken: z.number().optional(), universe: z.array(z.object({ name: z.string(), maxLeverage: z.number(), isDelisted: z.boolean().optional() })) }),
  z.array(z.object({
    funding: z.string(), openInterest: z.string(), prevDayPx: z.string(),
    dayNtlVlm: z.string(), markPx: z.string().nullable(),
  })),
]);
const Categories = z.array(z.tuple([z.string(), z.string()]));
const Level = z.object({ px: num, sz: num });
const L2 = z.object({ time: z.number(), levels: z.tuple([z.array(Level), z.array(Level)]) });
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

/** Hyperliquid allows 1200 weight a minute per IP. Candles cost about 24 each, order books 2, prices 480 a minute in all.
 *  Candles and books are loaded before payment, so without a cap, free quotes for many markets could use up the whole allowance. */
const CANDLE_LOADS_PER_MINUTE = 24;
const BOOK_LOADS_PER_MINUTE = 60;

/** Public Hyperliquid market data. Read-only: no key, no orders. */
export class Hyperliquid implements MarketSource {
  #candles = new Map<string, () => Promise<Candle[]>>();
  #books = new Map<string, () => Promise<Book>>();
  #loads = { candles: [] as number[], books: [] as number[] };

  #room(kind: "candles" | "books", most: number) {
    const now = Date.now(), recent = this.#loads[kind].filter((t) => now - t < 60_000);
    if (recent.length >= most) throw new UpstreamError("Too many different markets were requested. Try again in a minute");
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

  crypto = cached(5_000, () => this.#board({ type: "metaAndAssetCtxs" }, () => "crypto"));

  /** Stock and index perps are run by trade.xyz on its own order books inside Hyperliquid. */
  stocks = cached(5_000, async () => {
    const kinds = await this.#kinds();
    return this.#board({ type: "metaAndAssetCtxs", dex: "xyz" }, (name) => {
      const kind = kinds.get(name);
      return kind === "stocks" || kind === "indices" ? kind : undefined;
    });
  });
  #kinds = cached(600_000, async () => new Map(this.#parse(Categories, await this.#info({ type: "perpCategories" }))));

  async #board(request: object, group: (name: string) => Group | undefined): Promise<Market[]> {
    const [meta, stats] = this.#parse(Snapshot, await this.#info(request));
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
}
