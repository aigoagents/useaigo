// The buyer's side of the live view: opens one, follows it, checks aigo's signature under every look, and comes back when the line breaks.
import path from "node:path";
import type { createBuyer } from "../src/buyer.ts";
import { LIVE, type LiveRow } from "../src/products.ts";
import { chain, home, site } from "./home.ts";
import { readIf, replace } from "./lock.ts";

type Buyer = ReturnType<typeof createBuyer>;
export interface Look { asOf: string; markets: LiveRow[] }
export interface OpenView { coins: string[]; pass: string; until: string }
export interface Opened extends OpenView { /** Left out when a view that was already paid for is still open. */ paid?: { transaction: string | undefined; receipt: unknown; tickets?: number } }

const file = path.join(home, chain.live ? "live.json" : "test-live.json");
const openOnes = (): OpenView[] => { try { return (JSON.parse(readIf(file) ?? "[]") as OpenView[]).filter((v) => Date.parse(v.until) > Date.now() + 5_000); } catch { return []; } };
const sameName = (asked: string, have: string) => have.toLowerCase() === asked.toLowerCase() || have.toLowerCase() === `xyz:${asked.toLowerCase()}`;

/** Opens a view, or takes up the one that is still open for the same markets, so a program that starts again does not pay again. */
export async function openView(buyer: Buyer, coins: string[]): Promise<Opened> {
  const asked = [...new Set(coins.map((c) => c.trim()).filter(Boolean))];
  if (!asked.length || asked.length > LIVE.coins) throw new Error(`Name one to ${LIVE.coins} markets, such as BTC and ETH`);
  const have = openOnes().find((v) => v.coins.length === asked.length && asked.every((a) => v.coins.some((c) => sameName(a, c))));
  if (have) return have;
  const { data, transaction, receipt, tickets } = await buyer(`/v1/live?${new URLSearchParams({ coins: asked.join(",") })}`);
  const view: OpenView = { coins: [...new Set<string>(data.markets)], pass: data.pass, until: data.until };
  // It is paid for, so a disk that is full must not lose it.
  try { replace(file, `${JSON.stringify([...openOnes(), view])}\n`); } catch { /* only this program can use it then */ }
  return { ...view, paid: { transaction, receipt, ...(tickets && { tickets }) } };
}

/** The looks of one view, until its time is up. Breaks off and comes back by itself. Throws when a look does not carry aigo's signature. */
export async function* looks(buyer: Buyer, view: OpenView, o: { signal?: AbortSignal | undefined; wait?: number } = {}): AsyncGenerator<Look, void> {
  const isAigo = await buyer.signer(), until = Date.parse(view.until);
  let last = "", failed = 0;
  while (Date.now() < until && !o.signal?.aborted) {
    const stop = new AbortController(), quit = () => stop.abort();
    o.signal?.addEventListener("abort", quit);
    // Looks come every few seconds. When nothing comes for half a minute, the line is dead.
    let quiet = setTimeout(quit, 30_000);
    try {
      const res = await fetch(new URL(LIVE.stream, site), { headers: { authorization: `Bearer ${view.pass}` }, redirect: "error", signal: stop.signal });
      if (res.status === 410) return;
      if (!res.ok || !res.body) { const { error } = await res.json().catch(() => ({})) as { error?: string }; throw Object.assign(new Error(error ?? `aigo answered ${res.status}`), { final: res.status === 401 }); }
      let text = "";
      const decoder = new TextDecoder();
      for await (const part of res.body) {
        clearTimeout(quiet); quiet = setTimeout(quit, 30_000);
        text += decoder.decode(part, { stream: true });
        if (text.length > 2_000_000) throw new Error("The stream is not readable");
        for (let at; (at = text.indexOf("\n\n")) >= 0; text = text.slice(at + 2)) {
          const lines = text.slice(0, at).split("\n"), event = lines.find((l) => l.startsWith("event: "))?.slice(7), data = lines.find((l) => l.startsWith("data: "))?.slice(6);
          if (!data || event === "silent") continue;
          if (event === "end") { if ((JSON.parse(data) as { comeBack?: boolean }).comeBack) break; return; }
          const { body, signature } = JSON.parse(data) as { body: string; signature: string };
          if (!isAigo(body, signature)) throw Object.assign(new Error("This look does not carry aigo's signature. Do not rely on it"), { final: true });
          const look = JSON.parse(body) as Look & { product: string };
          if (look.product !== "live" || look.asOf <= last) continue; // an old look, sent again
          last = look.asOf; failed = 0;
          yield { asOf: look.asOf, markets: look.markets };
        }
      }
    } catch (e) {
      if (o.signal?.aborted) return;
      if ((e as { final?: boolean }).final || ++failed >= 8) throw e;
    } finally { clearTimeout(quiet); o.signal?.removeEventListener("abort", quit); stop.abort(); }
    await new Promise((r) => setTimeout(r, Math.min((o.wait ?? 1000) * (failed + 1), 10_000)));
  }
}

export interface Moved { coin: string; priceThen: number; priceNow: number; movePct: number; lowest: number; highest: number; crowdedThen: string; crowdedNow: string }
/** Keeps following in the background, for a caller that asks now and then instead of listening. */
export class Watched {
  #latest: Look | undefined; #since = new Map<string, Moved>(); #waiting: (() => void)[] = [];
  /** Why the view ended before its time. */
  problem: string | undefined;
  done = false;
  readonly view: OpenView;
  #stop = new AbortController();
  close() { this.#stop.abort(); }
  constructor(buyer: Buyer, view: OpenView) {
    this.view = view;
    void (async () => {
      try { for await (const l of looks(buyer, view, { signal: this.#stop.signal })) this.#take(l); } catch (e) { this.problem = (e as Error).message; }
      this.done = true; this.#wake();
    })();
  }
  #wake() { for (const w of this.#waiting.splice(0)) w(); }
  #take(l: Look) {
    this.#latest = l;
    for (const m of l.markets) {
      const s = this.#since.get(m.coin);
      if (!s) { this.#since.set(m.coin, { coin: m.coin, priceThen: m.markPrice, priceNow: m.markPrice, movePct: 0, lowest: m.markPrice, highest: m.markPrice, crowdedThen: m.crowded, crowdedNow: m.crowded }); continue; }
      Object.assign(s, { priceNow: m.markPrice, movePct: Number(((m.markPrice / s.priceThen - 1) * 100).toFixed(3)), lowest: Math.min(s.lowest, m.markPrice), highest: Math.max(s.highest, m.markPrice), crowdedNow: m.crowded });
    }
    this.#wake();
  }
  /** The newest look, and what moved since the last time somebody asked. */
  async read(patience = 15_000): Promise<{ look: Look; since: Moved[] }> {
    if (!this.#latest && !this.done) await Promise.race([new Promise<void>((r) => this.#waiting.push(r)), new Promise((r) => { setTimeout(r, patience).unref(); })]);
    if (!this.#latest) throw new Error(this.problem ?? "No look has come yet. Ask again in a few seconds, it costs nothing");
    const since = [...this.#since.values()].map((s) => ({ ...s }));
    this.#since.clear(); for (const m of this.#latest.markets) this.#since.set(m.coin, { coin: m.coin, priceThen: m.markPrice, priceNow: m.markPrice, movePct: 0, lowest: m.markPrice, highest: m.markPrice, crowdedThen: m.crowded, crowdedNow: m.crowded });
    return { look: this.#latest, since };
  }
}
