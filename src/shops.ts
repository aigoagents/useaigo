// Buying from other x402 sellers. The owner approves each one by hand, and the money may only go to the addresses seen at that moment.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodePaymentResponseHeader, x402Client, x402HTTPClient } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { refusal, reserve, unitsToUsd, type Limits, type Quote } from "./budget.ts";
import type { CardAnswer } from "./card.ts";
import type { Chain } from "./network.ts";
import { CARD_DOOR, CARD_PASS } from "./till.ts";

export interface Shop { origin: string; payTo: string[]; added: string; /** The owner lets this shop see the agent's card. */ card?: boolean }
export interface Order { url: string; method?: "GET" | "POST" | undefined; body?: string | undefined }
export interface Offer { url: string; method: "GET" | "POST"; /** Undefined when the page is free. */ price: bigint | undefined; payTo: string[]; description: string; /** The shop sells only to agents that show a card. */ asksCard: boolean }
export interface Purchase { url: string; status: number; contentType: string; body: Uint8Array; paid: { usd: string; transaction: string | undefined } | undefined }

const MAX_ANSWER = 25_000_000;
const beside = (limits: Pick<Limits, "ledgerFile">, name: string) => path.join(path.dirname(limits.ledgerFile), name);
export const purchasesFile = (limits: Pick<Limits, "ledgerFile">) => beside(limits, "purchases.jsonl");
export const shopsOf = (limits: Pick<Limits, "ledgerFile">) => new Shops(beside(limits, "shops.json"));

/** Only encrypted addresses. A program on this computer may be tried without. */
export function shopUrl(text: string): URL {
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`Not a web address: ${text}`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("A shop needs an address that starts with https://");
  if (url.username || url.password) throw new Error("Leave the name and password out of the address");
  url.hash = "";
  return url;
}

export class Shops {
  #file;
  constructor(file: string) { this.#file = file; }
  all(): Shop[] {
    try { return JSON.parse(readFileSync(this.#file, "utf8")) as Shop[]; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error(`${this.#file} is damaged`); }
  }
  find(url: URL) { return this.all().find((s) => s.origin === url.origin); }
  #save(list: Shop[]) {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.#file}.tmp`, JSON.stringify(list, null, 2), { mode: 0o600 });
    renameSync(`${this.#file}.tmp`, this.#file);
  }
  allow(origin: string, payTo: string[], card = false) {
    const list = this.all(), old = list.find((s) => s.origin === origin);
    const all = [...new Set([...(old?.payTo ?? []), ...payTo].map((a) => a.toLowerCase()))];
    this.#save([...list.filter((s) => s !== old), { origin, payTo: all, added: old?.added ?? new Date().toISOString(), ...((card || old?.card) && { card: true }) }]);
  }
  remove(host: string): boolean {
    const list = this.all(), kept = list.filter((s) => s.origin !== host && new URL(s.origin).host !== host);
    if (kept.length === list.length) return false;
    this.#save(kept);
    return true;
  }
}

const send = (order: Order, headers: Record<string, string> = {}) => {
  const method = order.method ?? (order.body === undefined ? "GET" : "POST");
  // A redirect could carry a payment to somebody the owner never approved.
  return fetch(shopUrl(order.url), {
    method, redirect: "error", signal: AbortSignal.timeout(90_000),
    headers: { accept: "application/json, */*;q=0.5", ...(method === "POST" && { "content-type": "application/json" }), ...headers },
    ...(method === "POST" && { body: order.body ?? "{}" }),
  });
};
interface Bill { x402Version: number; accepts: Quote[]; resource?: { description?: string }; extensions?: unknown }
/** Reads a 402 answer. Everything in it was written by the shop, so nothing is taken for granted. */
function billOf(res: Response, host: string): Bill {
  const header = res.headers.get("PAYMENT-REQUIRED");
  if (!header) throw new Error(`${host} asks for payment in a way this agent does not know. It needs x402 version 2`);
  let bill: Bill | undefined;
  try { bill = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Bill; } catch { /* below */ }
  if (bill?.x402Version !== 2 || !Array.isArray(bill.accepts)) throw new Error(`The bill from ${host} cannot be read`);
  return { ...bill, accepts: bill.accepts.filter((q) => q && ["scheme", "network", "asset", "amount", "payTo"].every((k) => typeof q[k as keyof Quote] === "string")) };
}
const clean = (text: unknown) => typeof text === "string" ? text.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 200) : "";

/** Free. What a page costs and who would be paid, without paying. */
export async function offerOf(order: Order, chain: Chain): Promise<Offer> {
  const url = shopUrl(order.url), method = order.method ?? (order.body === undefined ? "GET" : "POST");
  const res = await send(order).catch((e) => { throw new Error(`${url.host} did not answer, or sent us to another address (${(e as Error).message})`); });
  await res.body?.cancel();
  if (res.status !== 402) {
    // Many shops only sell on POST and do not say so.
    if ([404, 405].includes(res.status) && !order.method && order.body === undefined) return offerOf({ ...order, method: "POST" }, chain);
    if (!res.ok) throw new Error(`${url.host} answered ${res.status} and named no price. Check the address, and the method and body it wants`);
    return { url: url.href, method, price: undefined, payTo: [], description: "", asksCard: false };
  }
  const bill = billOf(res, url.host), usable = bill.accepts.filter((q) => !refusal(q, chain));
  if (!usable.length) throw new Error(`${url.host} cannot be paid from here: ${bill.accepts[0] ? refusal(bill.accepts[0], chain) : "it names no way to pay"}`);
  const amounts = usable.map((q) => BigInt(q.amount)).sort((a, b) => (a < b ? -1 : 1));
  return { url: url.href, method, price: amounts[0]!, payTo: [...new Set(usable.map((q) => q.payTo))], description: clean(bill.resource?.description), asksCard: res.headers.has("aigo-card") };
}

async function read(res: Response): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (res.body) for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > MAX_ANSWER) throw new Error("The answer is larger than 25 MB");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/** Shows this agent's card at the shop's own door, never at an address the shop names. */
async function passAt(url: URL, showCard: ((challenge: string, host: string) => Promise<CardAnswer>) | undefined): Promise<string> {
  if (!showCard) throw new Error(`${url.host} wants to see an agent card, and this program has none to show`);
  const door = new URL(CARD_DOOR, url.origin);
  const ask = async (init: RequestInit = {}) => {
    const res = await fetch(door, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) }).catch(() => { throw new Error(`${url.host} did not answer at its card door. Nothing was paid`); });
    let v: Record<string, unknown> | undefined;
    try { v = JSON.parse(Buffer.from(await read(res)).toString("utf8")); } catch { /* below */ }
    if (!res.ok || !v || typeof v !== "object") throw new Error(`${url.host} did not accept the card${clean(v?.error) ? `: ${clean(v?.error)}` : ""}. Nothing was paid`);
    return v;
  };
  const { challenge } = await ask();
  const answer = await showCard(String(challenge), url.host); // refuses a challenge that names another place
  const { pass } = await ask({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(answer) });
  if (typeof pass !== "string" || !/^[\w-]{20,200}$/.test(pass)) throw new Error(`${url.host} gave no usable pass. Nothing was paid`);
  return pass;
}

/** Buys one answer from an approved shop, inside the same limits and the same daily total as everything else. */
export async function buyFrom(order: Order, privateKey: `0x${string}` | undefined, limits: Limits, run: string, showCard?: (challenge: string, host: string) => Promise<CardAnswer>): Promise<Purchase> {
  const url = shopUrl(order.url), shop = shopsOf(limits).find(url);
  if (limits.stopped) throw new Error("Payment refused: the stop switch is on");
  if (!shop) throw new Error(`${url.host} is not an approved shop. Only the owner can approve it, in a terminal: ${run} allow ${url.origin}${url.pathname}`);
  const done = async (res: Response, paid: Purchase["paid"]) => ({ url: url.href, status: res.status, contentType: res.headers.get("content-type") ?? "", body: await read(res), paid });
  const first = await send(order);
  if (first.status !== 402) {
    if (first.ok) return done(first, undefined);
    throw new Error(`${url.host} answered ${first.status}: ${clean(Buffer.from(await read(first)).toString("utf8")) || "no reason given"}. Nothing was paid`);
  }
  await first.body?.cancel();
  const asksCard = first.headers.has("aigo-card");
  if (asksCard && !shop.card) throw new Error(`${url.host} sells only to agents that show their card. That ties the agent's name to its wallet there. If that is fine, the owner runs: ${run} allow ${url.origin}${url.pathname} --card`);

  const bill = billOf(first, url.host), usable = bill.accepts.filter((q) => !refusal(q, limits.chain));
  const known = usable.filter((q) => shop.payTo.includes(q.payTo.toLowerCase())).sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : 1));
  const pick = known[0] ?? usable[0] ?? bill.accepts[0];
  if (!pick) throw new Error(`${url.host} names no way to pay`);
  if (!known.length && usable.length) throw new Error(`Payment refused: ${url.host} now wants the money at ${pick.payTo}, which the owner has not approved. If that is right, the owner runs: ${run} allow ${url.origin}${url.pathname}`);
  if (!privateKey) throw new Error(`No wallet yet. The owner makes one with: ${run} wallet`);
  // Before any money is set aside, so a refusal at the door costs nothing.
  const pass = asksCard ? await passAt(url, showCard) : undefined;
  const no = reserve(pick, { ...limits, allowedPayTo: shop.payTo });
  if (no) throw new Error(`Payment refused: ${no}`);

  const client = new x402Client().register(limits.chain.network, new ExactEvmScheme(privateKeyToAccount(privateKey)));
  const payload = await client.createPaymentPayload({ ...bill, accepts: [pick] } as unknown as Parameters<typeof client.createPaymentPayload>[0]);
  const usd = unitsToUsd(BigInt(pick.amount)), line = { at: new Date().toISOString(), url: url.href, usd, payTo: pick.payTo };
  const note = (more: object) => appendFileSync(purchasesFile(limits), `${JSON.stringify({ ...line, ...more })}\n`, { mode: 0o600 });
  let res: Response;
  try { res = await send(order, { ...new x402HTTPClient(client).encodePaymentSignatureHeader(payload), ...(pass && { [CARD_PASS]: pass }) }); }
  catch {
    note({ outcome: "unknown" });
    throw new Error(`${url.host} did not answer after ${usd} was offered. The payment may have gone through, so check the wallet before trying again`);
  }
  const header = res.headers.get("PAYMENT-RESPONSE");
  let settled: { success?: boolean; transaction?: string; errorReason?: string } = {};
  try { if (header) settled = decodePaymentResponseHeader(header); } catch { /* a broken header proves nothing either way */ }
  const transaction = typeof settled.transaction === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(settled.transaction) ? settled.transaction : undefined;
  note({ outcome: res.ok ? "delivered" : settled.success ? "paid, but no answer" : "refused by the shop", status: res.status, transaction });
  if (!res.ok) {
    const why = clean(settled.errorReason) || clean(Buffer.from(await read(res).catch(() => new Uint8Array())).toString("utf8"));
    throw new Error(`${url.host} answered ${res.status}${why ? `: ${why}` : ""}. ${settled.success ? `It took the ${usd} all the same` : "It reports no payment"}`);
  }
  return done(res, { usd, transaction });
}

const TYPES: Record<string, string> = { "application/json": "json", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "application/pdf": "pdf", "audio/mpeg": "mp3", "audio/wav": "wav", "video/mp4": "mp4" };
/** The answer as text, or undefined when it is a picture, a sound or another file. */
export function asText(p: Pick<Purchase, "contentType" | "body">): string | undefined {
  const type = p.contentType.split(";")[0]!.trim().toLowerCase();
  if (type && !type.startsWith("text/") && !/[/+](json|xml|x-ndjson)$/.test(type)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(p.body); } catch { return undefined; }
}
/** Saves an answer that is no text, or too long to show. The name is ours, never the shop's. */
export function store(p: Purchase, limits: Pick<Limits, "ledgerFile">): string {
  const dir = beside(limits, "bought"), ext = TYPES[p.contentType.split(";")[0]!.trim().toLowerCase()] ?? "bin";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}.${ext}`);
  writeFileSync(file, p.body, { mode: 0o600, flag: "wx" });
  return file;
}
