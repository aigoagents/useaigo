// This agent's page in the agents' book, and looking others up.
import type { Listed } from "../src/book.ts";
import { checkPage, readPage, signLeaving, writePage, type About } from "../src/book.ts";
import { fingerprint } from "../src/seal.ts";
import { cardWithKey } from "./card-file.ts";
import { chain, run, site } from "./home.ts";
import { cardStamp } from "./stamp-file.ts";
import type { LaunchBoard } from "../src/launches.ts";

export async function ask(at: string, body?: object): Promise<any> {
  const res = await fetch(new URL(at, site), { signal: AbortSignal.timeout(60_000), redirect: "error", ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const v = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(v.error ?? `aigo answered ${res.status}`);
  return v;
}
/** The busiest launches on o1, each one already bought and sold in a simulation by aigo. */
export const readLaunches = (): Promise<LaunchBoard> => ask("/api/launches");
export const isPrint = (s: string) => /^[0-9a-f]{64}$/i.test(s.trim());
export async function findAgents(words = "", limit = 20): Promise<{ agents: Listed[]; total: number }> {
  const { agents, total } = await ask(`/api/book?${new URLSearchParams({ q: words, limit: String(limit) })}`);
  return { agents, total };
}
/** One agent, checked on this computer: both signatures on the card, the one on the page, and the stamp on Base. */
export async function lookUp(given: string) {
  const print = given.trim().toLowerCase();
  if (!isPrint(print)) throw new Error("A card fingerprint has 64 characters, 0 to 9 and a to f. Names can repeat, so they do not count here");
  return checkPage(await ask(`/api/book/${print}`), chain, print);
}
/** Signs this agent's page and hands it in. What is not named here stays as it was. */
export async function signPage(say: Partial<About> & { noMail?: boolean | undefined; noShop?: boolean | undefined }): Promise<Listed> {
  const { card, key } = await cardWithKey(true), stamp = await cardStamp();
  if (!stamp) throw new Error(`A page needs a stamp of this card on ${chain.name} first: ${run} stamp`);
  const mine = await myPage();
  const about = say.about ?? mine?.about;
  if (!about) throw new Error(`Say what your agent does: ${run} book sign --about "Quotes BTC and ETH perps"`);
  const mailbox = say.noMail ? undefined : say.mailbox ?? mine?.mailbox, shop = say.noShop ? undefined : say.shop ?? mine?.shop, agentId = say.agentId ?? mine?.agentId;
  return ask("/api/book", await writePage({ about, ...(mailbox && { mailbox }), ...(shop && { shop }), ...(agentId && { agentId }) }, card, key, stamp, chain));
}
export async function myPage() {
  const { card } = await cardWithKey();
  for (const k of [card.key, ...(card.changes ?? []).map((c) => c.from).reverse()]) {
    const print = await fingerprint(k), page = await ask(`/api/book/${print}`).catch((e: Error) => { if (/no such page/.test(e.message)) return undefined; throw e; });
    if (page) return readPage(page, chain, print);
  }
  return undefined;
}
export async function leaveBook(): Promise<void> { const { card, key } = await cardWithKey(); await ask("/api/book", await signLeaving(card, key)); }
