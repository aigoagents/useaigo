// Looks for x402 sellers in two public catalogs, Coinbase's and PayAI's. Free, and no key is needed.
// Everything in a catalog was written by the sellers themselves, so it is cleaned here and never trusted.
import { refusal, unitsToUsd, usdToUnits, type Quote } from "./budget.ts";
import type { Chain } from "./network.ts";

export interface Found {
  url: string;
  method: "GET" | "POST";
  name: string;
  /** The seller's own words. */
  says: string;
  priceUsd: string;
  /** Who gets the money. This is the address to check. */
  payTo: string;
  /** An example of what to send, if the seller gave one. */
  example?: Record<string, unknown>;
  /** What the catalog counted in the last 30 days. PayAI does not count. */
  last30Days?: { calls: number; payers: number };
  lastSeen?: string;
  listedBy: ("Coinbase" | "PayAI")[];
}
export interface FindOptions { limit?: number; maxUsd?: string | undefined }

export const CATALOGS = {
  Coinbase: "https://api.cdp.coinbase.com/platform/v2/x402/discovery/search",
  PayAI: "https://facilitator.payai.network/discovery/search",
} as const;
const EACH = 20; // the most Coinbase gives at once
const MAX_BYTES = 6_000_000;

export const clean = (text: unknown, max: number) => {
  const flat = typeof text === "string" ? text.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};
/** Only addresses on the open internet. A catalog could name a machine inside your own network. */
function publicUrl(text: unknown): URL | undefined {
  if (typeof text !== "string" || text.length > 600) return;
  let url: URL;
  try { url = new URL(text); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return;
  if (!/\.[a-z][a-z0-9-]+$/i.test(url.hostname) || /\.(local|localhost|internal|lan|home|arpa|test|example)$/i.test(url.hostname)) return;
  url.hash = "";
  return url;
}
const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);
/** An example is shown as it is, so only a small one made of plain values may pass. */
function sample(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const text = JSON.stringify(value);
  if (text === "{}" || text.length > 600) return;
  return JSON.parse(text.replace(/\\u00[01][0-9a-f]/gi, " ")) as Record<string, unknown>;
}

/** One entry of a catalog, or undefined when it cannot be bought from here. */
export function readEntry(raw: any, listedBy: Found["listedBy"][number], chain: Chain): Found | undefined {
  const url = publicUrl(raw?.resource), info = raw?.extensions?.bazaar?.info, input = info?.input;
  // An MCP tool is paid inside an MCP connection, not with a plain request.
  if (!url || input?.type === "mcp" || raw.type === "mcp" || !Array.isArray(raw.accepts)) return;
  const payable = (raw.accepts as Quote[]).filter((q) => q && ["scheme", "network", "asset", "amount", "payTo"].every((k) => typeof q[k as keyof Quote] === "string") && !refusal(q, chain));
  const cheapest = payable.sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1))[0];
  if (!cheapest) return;
  const method = String(input?.method ?? (input?.body ? "POST" : "GET")).toUpperCase();
  if (method !== "GET" && method !== "POST") return;
  const example = sample(method === "POST" ? input?.body : input?.queryParams), q = raw.quality;
  const seen = Date.parse(q?.lastCalledAt ?? raw.lastUpdated ?? "");
  return {
    url: url.href, method, listedBy: [listedBy],
    name: clean(raw.serviceName ?? raw.metadata?.serviceName, 60) || url.hostname,
    says: clean(raw.description ?? raw.metadata?.description, 220),
    priceUsd: unitsToUsd(BigInt(cheapest.amount)).slice(1), payTo: cheapest.payTo,
    ...(example && { example }),
    ...(q && typeof q === "object" && { last30Days: { calls: count(q.l30DaysTotalCalls), payers: count(q.l30DaysUniquePayers) } }),
    ...(seen && { lastSeen: new Date(seen).toISOString() }),
  };
}

async function ask(name: keyof typeof CATALOGS, query: string, chain: Chain, get: typeof fetch): Promise<Found[]> {
  const at = `${CATALOGS[name]}?${new URLSearchParams({ query, limit: String(EACH), network: chain.network })}`;
  const res = await get(at, { signal: AbortSignal.timeout(12_000), redirect: "error", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${name} answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error(`${name} sent too much`);
  const list = (JSON.parse(text) as { resources?: unknown }).resources;
  return Array.isArray(list) ? list.flatMap((r) => { try { return readEntry(r, name, chain) ?? []; } catch { return []; } }) : [];
}

/** Sellers that fit the words, in the catalogs' own order, taking turns between the two. */
export async function findShops(words: string, chain: Chain, { limit = 8, maxUsd }: FindOptions = {}, get: typeof fetch = fetch): Promise<{ shops: Found[]; silent: string[] }> {
  const query = clean(words, 200), most = maxUsd === undefined ? undefined : usdToUnits(maxUsd);
  if (query.length < 2) throw new Error("Say what you are looking for, in a few words");
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("The limit is a whole number from 1 to 20");
  const names = Object.keys(CATALOGS) as (keyof typeof CATALOGS)[];
  const lists = await Promise.allSettled(names.map((n) => ask(n, query, chain, get)));
  const silent = names.filter((_, i) => lists[i]!.status === "rejected");
  if (silent.length === names.length) throw new Error("The catalogs did not answer. Try again in a minute");
  const got = lists.map((l) => (l.status === "fulfilled" ? l.value : [])), shops = new Map<string, Found>();
  for (let i = 0; i < EACH; i++) for (const list of got) {
    const f = list[i];
    if (!f || (most !== undefined && usdToUnits(f.priceUsd) > most)) continue;
    const key = `${f.method} ${f.url}`, old = shops.get(key);
    if (!old) shops.set(key, f);
    // The same seller twice: keep the first and what only the second knows. A different receiver is a different offer.
    else if (old.payTo.toLowerCase() === f.payTo.toLowerCase()) shops.set(key, { ...f, ...old, listedBy: [...new Set([...old.listedBy, ...f.listedBy])] });
  }
  return { shops: [...shops.values()].slice(0, limit), silent };
}

/** The same question again within a few minutes costs the catalogs nothing. */
export class Finder {
  #kept = new Map<string, { until: number; answer: ReturnType<typeof findShops> }>();
  #chain; #get; #asked: number[] = [];
  constructor(chain: Chain, get: typeof fetch = fetch) { this.#chain = chain; this.#get = get; }
  find(words: string, options: FindOptions = {}) {
    const key = JSON.stringify([clean(words, 200).toLowerCase(), options.limit ?? 8, options.maxUsd ?? ""]), old = this.#kept.get(key);
    if (old && old.until > Date.now()) return old.answer;
    // One visitor in a hurry must not cost everybody else the catalogs.
    this.#asked = this.#asked.filter((t) => t > Date.now() - 60_000);
    if (this.#asked.length >= 60) return Promise.reject(new Error("Too many searches at this moment. Try again in a minute"));
    this.#asked.push(Date.now());
    const answer = findShops(words, this.#chain, options, this.#get);
    this.#kept.set(key, { until: Date.now() + 5 * 60_000, answer });
    if (this.#kept.size > 300) this.#kept.delete(this.#kept.keys().next().value!);
    answer.catch(() => this.#kept.delete(key));
    return answer;
  }
}
