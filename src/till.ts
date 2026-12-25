// A coin box for any program: it stands in front, asks for a price over x402, and lets the request through once the payment is good.
// The money goes from the buyer straight to the seller's own wallet. aigo is not on that path and takes nothing.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { isAddress } from "viem";
import { checkAnswer, newChallenge, type CheckedCard } from "./card.ts";
import { unitsToUsd, usdToUnits } from "./budget.ts";
import { clean } from "./text.ts";
import { TRANSFER, word, type Chain } from "./network.ts";
import { shopUrl } from "./shops.ts";

/** What reaches a program that answers by itself. */
export interface Ask { query: Record<string, string>; /** Parsed when it is JSON, else the text. */ body: unknown; payer: string; /** Who is asking, when this box wants to see a card. The name is the agent's own choice. */ card?: CheckedCard }
export interface Ware {
  /** The program that answers, such as http://localhost:3000/translate. Buyers use the same path. */
  from?: string | undefined;
  /** Or a function that answers. Then `path` says where. */
  answer?: ((ask: Ask) => unknown) | undefined;
  path?: string | undefined;
  /** In USD, such as "0.01". */
  price: string;
  /** One or two sentences. Agents choose by this. */
  about: string;
  method?: "GET" | "POST" | undefined;
  /** What a good request looks like: the query for GET, the JSON body for POST. */
  example?: Record<string, unknown> | undefined;
  tags?: string[] | undefined;
}
export interface TillOptions {
  wares: Ware[];
  payTo: string;
  chain: Chain;
  /** The public https address people reach this box at. */
  url?: string | undefined;
  name?: string | undefined;
  port?: number | undefined;
  /** 127.0.0.1 unless a host needs another one. */
  host?: string | undefined;
  facilitator?: string | FacilitatorClient | undefined;
  /** Buyers show an agent card first, and pay from the wallet on it. */
  askCard?: boolean | undefined;
  /** Fingerprints of the only agents that may buy. Turns `askCard` on. */
  onlyAgents?: string[] | undefined;
  salesFile?: string | undefined;
  onSale?: ((sale: Sale) => void) | undefined;
  onTrouble?: ((text: string) => void) | undefined;
  /** Looks the payment up on Base. Only tests replace it. */
  seen?: typeof arrived;
}
export interface Sale { at: string; network: string; path: string; usd: string; payer: string; outcome: "paid" | "refused" | "unclear"; transaction?: string | undefined; why?: string | undefined }
export interface Till { address: string; wares: { method: string; path: string; usd: string }[]; closed(): boolean; close(): Promise<void> }

/** Another company's service. It needs no account, checks each payment and sends it to Base. It cannot change the receiver or the amount, because the buyer signed both. */
export const FACILITATOR = "https://facilitator.payai.network";
/** Where a buyer shows its card. A bill that needs one says so in the header `aigo-card`. */
export const CARD_DOOR = "/.well-known/aigo-card";
export const CARD_PASS = "aigo-card-pass";
const CHALLENGE_GOOD = 300_000, PASS_GOOD = 600_000, MAX_CARD = 100_000;
const VALID = 120, PROGRAM_TIME = 60_000, MAX_ASK = 1_000_000, MAX_ANSWER = 25_000_000, AT_ONCE = 20;

async function rpc(chain: Chain, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(chain.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
  const { result, error } = await res.json() as { result?: unknown; error?: { message: string } };
  if (!res.ok || error) throw new Error(error?.message ?? `${chain.name} answered ${res.status}`);
  return result;
}
/** The facilitator says it paid. This asks Base itself. */
export async function arrived(chain: Chain, p: { transaction: string; payer: string; payTo: string; amount: bigint }, tries = 8, wait = 2000): Promise<"yes" | "no" | "unknown"> {
  let answered = false;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, wait));
    try {
      const receipt = await rpc(chain, "eth_getTransactionReceipt", [p.transaction]);
      answered = true;
      if (!receipt) continue;
      const good = receipt.status === "0x1" && (receipt.logs as { address: string; topics: string[]; data: string }[]).some((l) =>
        l.address.toLowerCase() === chain.usdc.toLowerCase() && l.topics[0] === TRANSFER && l.topics[1]?.toLowerCase() === word(p.payer) && l.topics[2]?.toLowerCase() === word(p.payTo) && BigInt(l.data) === p.amount);
      return good ? "yes" : "no";
    } catch { /* ask again */ }
  }
  return answered ? "no" : "unknown";
}

/** The note that lets the public catalogs list this ware after its first payment. */
export function listing(method: "GET" | "POST", example: Record<string, unknown> = {}) {
  const properties = Object.fromEntries(Object.entries(example).map(([k, v]) => [k, { type: Array.isArray(v) ? "array" : v === null ? "null" : typeof v }]));
  const post = method === "POST", part = post ? "body" : "queryParams";
  return { bazaar: {
    info: { input: { type: "http", method, ...(post && { bodyType: "json" }), [part]: example } as { type: "http"; method: "GET" | "POST"; body?: object; queryParams?: object } },
    schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["input"], properties: { input: {
      type: "object", additionalProperties: false, required: ["type", "method", ...(post ? ["bodyType", "body"] : [])],
      properties: { type: { type: "string", const: "http" }, method: { type: "string", enum: [method] }, ...(post && { bodyType: { type: "string", enum: ["json"] } }), [part]: { type: "object", properties } },
    } } },
  } };
}

/** Everything that can be wrong with a coin box is said before it opens. */
export function checkWare(w: Ware) {
  if (Boolean(w.from) === Boolean(w.answer)) throw new Error("Each thing for sale needs one source: the address of a program, or a function");
  const from = w.from ? shopUrl(w.from) : undefined, at = w.path ?? from?.pathname ?? "";
  if (!/^\/[\w\-.~/]{0,200}$/.test(at) || at === "/" || at.startsWith("/.well-known")) throw new Error(`"${at}" cannot be sold. Give it a path of its own, such as /translate`);
  if (from?.search) throw new Error("Leave the part after ? out of the address. Buyers send their own");
  const units = usdToUnits(String(w.price));
  if (units < 1000n) throw new Error("The lowest price is $0.001");
  if (units > 100_000_000n) throw new Error("The highest price is $100");
  const about = clean(w.about, 500), method = w.method ?? "GET";
  if (about.length < 10) throw new Error("Say in a sentence what the buyer gets. Agents choose by it");
  if (method !== "GET" && method !== "POST") throw new Error("The method is GET or POST");
  return { from, answer: w.answer, path: at, units, about, method, tags: (w.tags ?? []).map((t) => clean(t, 32)).filter(Boolean).slice(0, 5), extensions: listing(method, w.example) };
}

const reply = (res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }).end(JSON.stringify(body));
};
/** What a buyer sent, or undefined when it is too much. The rest is then read and thrown away for a moment, because closing the line in the middle of it would lose the answer that says why. */
function readAsk(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  return new Promise((done, fail) => {
    const parts: Buffer[] = [];
    let size = 0, over = Number(req.headers["content-length"] ?? 0) > max;
    let enough: NodeJS.Timeout | undefined;
    const finish = () => { clearTimeout(enough); req.pause(); done(over ? undefined : Buffer.concat(parts)); };
    const tooMuch = () => { over = true; parts.length = 0; enough ??= setTimeout(finish, 3000); };
    if (over) tooMuch();
    req.on("data", (part: Buffer) => { size += part.length; if (size > max) tooMuch(); if (!over) parts.push(part); else if (size > max + 8_000_000) finish(); });
    req.on("end", finish); req.on("error", fail); req.on("close", () => { clearTimeout(enough); if (!req.complete) fail(new Error("The buyer hung up")); });
  });
}
async function readAll(stream: AsyncIterable<Uint8Array>, max: number): Promise<Buffer | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) { if ((size += part.length) > max) return undefined; parts.push(part); }
  return Buffer.concat(parts);
}

export async function openTill(o: TillOptions): Promise<Till> {
  const { chain } = o;
  if (!isAddress(o.payTo)) throw new Error("The address that gets the money is not a wallet address. Compare every character");
  if (!o.wares.length) throw new Error("Nothing is for sale yet");
  const wares = o.wares.map(checkWare), name = clean(o.name, 32);
  if (new Set(wares.map((w) => w.path)).size !== wares.length) throw new Error("Two things for sale share one path");
  const outside = o.url === undefined ? undefined : shopUrl(o.url);
  if (outside && (outside.pathname !== "/" || outside.search)) throw new Error("Give the public address without a path, such as https://shop.example.com");
  const facilitator = typeof o.facilitator === "object" ? o.facilitator : new HTTPFacilitatorClient({ url: shopUrl(o.facilitator ?? FACILITATOR).href.replace(/\/$/, ""), timeoutMs: 45_000 });
  const bank = new x402ResourceServer(facilitator).register(chain.network, new ExactEvmScheme());
  await bank.initialize().catch(() => { throw new Error("The payment service did not answer, so the coin box stays closed"); });
  if (!bank.getSupportedKind(2, chain.network, "exact")) throw new Error(`The payment service does not take payments on ${chain.name}`);
  const quotes = new Map(await Promise.all(wares.map(async (w) => [w.path, await bank.buildPaymentRequirements({ scheme: "exact", price: unitsToUsd(w.units), network: chain.network, payTo: o.payTo, maxTimeoutSeconds: VALID })] as const)));

  const agents = o.onlyAgents?.map((f) => f.trim().toLowerCase()), asksCard = o.askCard || agents !== undefined;
  if (agents?.some((f) => !/^[0-9a-f]{64}$/.test(f)) || agents?.length === 0) throw new Error("onlyAgents takes card fingerprints, 64 characters each");
  const challenges = new Map<string, number>(), passes = new Map<string, { card: CheckedCard; until: number }>();
  const room = (map: Map<string, unknown>) => { if (map.size >= 10_000) map.delete(map.keys().next().value!); };
  /** A card is checked once and turned into a short pass, because a post-quantum answer does not fit in a header. */
  async function door(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "GET") {
      const challenge = newChallenge(new URL(outside?.origin ?? address).host);
      room(challenges); challenges.set(challenge, Date.now());
      return reply(res, 200, { challenge, minutes: CHALLENGE_GOOD / 60_000, how: `Answer it with an agent card and POST the answer here. See https://useaigo.com/docs#card-door` });
    }
    if (req.method !== "POST") return reply(res, 405, { error: "Use GET for a challenge, POST for the answer" }, { allow: "GET, POST" });
    const body = await readAsk(req, MAX_CARD);
    if (!body) return reply(res, 413, { error: "That is larger than any card" }, { connection: "close" });
    let value: { challenge?: unknown } | undefined;
    try { value = JSON.parse(body.toString("utf8")); } catch { /* below */ }
    const challenge = String(value?.challenge), made = challenges.get(challenge);
    // Looked up before any signature is checked, and good for one try.
    if (made === undefined || !challenges.delete(challenge) || Date.now() - made > CHALLENGE_GOOD) return reply(res, 403, { error: "That challenge is not from here, is too old, or was answered before" });
    let card: CheckedCard | undefined, why = "This agent is not on the seller's list";
    if (!agents) try { card = await checkAnswer(value, challenge); } catch (e) { why = (e as Error).message; }
    else for (const expected of agents) try { card = await checkAnswer(value, challenge, { expected }); break; } catch { /* the next one */ }
    if (!card) return reply(res, 403, { error: why });
    const pass = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    room(passes); passes.set(pass, { card, until: Date.now() + PASS_GOOD });
    reply(res, 200, { pass, header: CARD_PASS, minutes: PASS_GOOD / 60_000 });
  }

  const used = new Set<string>();
  let busy = 0, missing = 0, address = "";
  const trouble = (text: string) => o.onTrouble?.(text);
  const write = (line: object) => {
    if (!o.salesFile) return;
    try { mkdirSync(path.dirname(o.salesFile), { recursive: true, mode: 0o700 }); appendFileSync(o.salesFile, `${JSON.stringify(line)}\n`, { mode: 0o600 }); }
    catch { trouble("A sale could not be written down"); }
  };
  const book = (w: (typeof wares)[number], payer: string, rest: Pick<Sale, "outcome" | "transaction" | "why">) => {
    const sale: Sale = { at: new Date().toISOString(), network: chain.network, path: w.path, usd: unitsToUsd(w.units), payer, ...rest };
    write(sale);
    o.onSale?.(sale);
  };
  const lookUp = async (transaction: string, payer: string, amount: bigint) => {
    const seen = await (o.seen ?? arrived)(chain, { transaction, payer, payTo: o.payTo, amount });
    write({ transaction, seen });
    if (seen !== "no") return;
    trouble(`The payment service reported ${transaction}, but ${chain.name} does not show that money arriving.`);
    if (++missing === 2) trouble("That happened twice, so the coin box stopped selling. Look at the wallet before you open it again.");
  };
  /** The payment service went quiet. Base knows if the buyer's signature was used. */
  const wasUsed = async (payer: string, nonce: string) => {
    for (let i = 0; i < 5; i++) {
      try { if (BigInt(await rpc(chain, "eth_call", [{ to: chain.usdc, data: `0xe94a0102${word(payer).slice(2)}${nonce.slice(2)}` }, "latest"])) === 1n) return true; } catch { /* ask again */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  };

  async function run(w: (typeof wares)[number], url: URL, body: Buffer | undefined, type: string | undefined, payer: string, card?: CheckedCard): Promise<{ status: number; type: string; body: Buffer }> {
    if (w.answer) {
      const text = body?.toString("utf8") ?? "";
      let parsed: unknown = text;
      if (/json/i.test(type ?? "") || !type) try { parsed = text ? JSON.parse(text) : undefined; } catch { return { status: 400, type: "application/json", body: Buffer.from('{"error":"The body is not JSON"}') }; }
      const timer = new Promise<never>((_, no) => setTimeout(() => no(new Error("too slow")), PROGRAM_TIME).unref());
      const got = await Promise.race([Promise.resolve(w.answer({ query: Object.fromEntries(url.searchParams), body: parsed, payer, ...(card && { card }) })), timer]);
      if (got === undefined) throw new Error("it gave no answer");
      return { status: 200, type: typeof got === "string" ? "text/plain; charset=utf-8" : "application/json", body: Buffer.from(typeof got === "string" ? got : JSON.stringify(got)) };
    }
    const to = new URL(w.from!);
    to.search = url.search;
    // Only these headers go on. The buyer cannot name another payer, and the payment itself stays here.
    const res = await fetch(to, { method: w.method, redirect: "error", signal: AbortSignal.timeout(PROGRAM_TIME), headers: { accept: "application/json, */*;q=0.5", "x-aigo-payer": payer, "x-aigo-paid": unitsToUsd(w.units).slice(1), ...(card && { "x-aigo-card-name": card.name, "x-aigo-card-fingerprint": card.fingerprint }), ...(body && { "content-type": type ?? "application/json" }) }, ...(body && { body: new Uint8Array(body) }) });
    const all = res.body ? await readAll(res.body as unknown as AsyncIterable<Uint8Array>, MAX_ANSWER) : Buffer.alloc(0);
    if (!all) throw new Error("its answer is larger than 25 MB");
    return { status: res.status, type: res.headers.get("content-type") ?? "application/octet-stream", body: all };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://box"), base = outside?.origin ?? address;
    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
      return reply(res, 200, { name: name || "A coin box", payment: { protocol: "x402", version: 2, network: chain.network, asset: chain.usdc, payTo: o.payTo }, sells: wares.map((w) => ({ method: w.method, url: base + w.path, priceUsd: unitsToUsd(w.units).slice(1), about: w.about, example: w.extensions.bazaar.info.input[w.method === "POST" ? "body" : "queryParams"] })), ...(asksCard && { asksCard: base + CARD_DOOR }), madeWith: "https://useaigo.com/agents" });
    }
    if (url.pathname === "/.well-known/x402") return reply(res, 200, { version: 1, resources: wares.map((w) => base + w.path) });
    if (asksCard && url.pathname === CARD_DOOR) return door(req, res);
    const w = wares.find((x) => x.path === url.pathname);
    if (!w) return reply(res, 404, { error: "Nothing is for sale here. The list is at /" });
    if (req.method !== w.method) return reply(res, 405, { error: `Use ${w.method}` }, { allow: w.method });
    if (missing >= 2) return reply(res, 503, { error: "This coin box is closed for now. Nothing was paid" });
    let body: Buffer | undefined;
    if (w.method === "POST") {
      body = await readAsk(req, MAX_ASK);
      if (!body) return reply(res, 413, { error: "The request is larger than 1 MB. Nothing was paid" }, { connection: "close" });
    }

    const quote = quotes.get(w.path)!, about = { url: base + w.path, description: w.about, mimeType: "application/json", ...(name && { serviceName: name }), ...(w.tags.length && { tags: w.tags }) };
    const bill = async (error: string) => {
      const b = await bank.createPaymentRequiredResponse(quote, about, error, w.extensions);
      reply(res, 402, { error, priceUsd: unitsToUsd(w.units).slice(1), about: w.about, ...(asksCard && { card: `This seller wants to see an agent card first. See ${base + CARD_DOOR}` }) }, { "payment-required": encodePaymentRequiredHeader(b), ...(asksCard && { "aigo-card": CARD_DOOR }) });
    };
    const header = req.headers["payment-signature"];
    if (typeof header !== "string") return bill("Payment required");
    let paid: ReturnType<typeof decodePaymentSignatureHeader> | undefined;
    try { paid = decodePaymentSignatureHeader(header); } catch { /* below */ }
    const signed = (paid?.payload as { authorization?: { from?: unknown; nonce?: unknown } } | undefined)?.authorization;
    const match = paid?.x402Version === 2 && paid.accepted ? bank.findMatchingRequirements(quote, paid) : undefined;
    if (!paid || !match || typeof signed?.from !== "string" || !isAddress(signed.from, { strict: false }) || typeof signed.nonce !== "string" || !/^0x[0-9a-f]{64}$/i.test(signed.nonce)) return bill("This payment does not fit the price");
    const payer = signed.from.toLowerCase(), key = `${payer}${signed.nonce.toLowerCase()}`;
    let card: CheckedCard | undefined;
    if (asksCard) {
      const pass = passes.get(String(req.headers[CARD_PASS]));
      if (!pass || pass.until < Date.now()) return bill("Show an agent card first");
      // Without this, anyone could borrow a card for somebody else's payment.
      if (pass.card.wallet !== payer) return bill("The payment comes from another wallet than the one on the card");
      card = pass.card;
    }
    // One signature, one answer, also when two requests arrive together.
    if (used.has(key)) return bill("This payment was used before");
    if (busy >= AT_ONCE) return reply(res, 503, { error: "Too many buyers at this moment. Nothing was paid" }, { "retry-after": "5" });
    used.add(key);
    if (used.size > 20_000) used.delete(used.values().next().value!);
    busy++;
    try {
      const good = await bank.verifyPayment(paid, match, w.extensions).catch(() => undefined);
      if (!good) { used.delete(key); return reply(res, 503, { error: "The payment service did not answer. Nothing was paid" }); }
      if (!good.isValid) { used.delete(key); return bill(`The payment was refused: ${clean(good.invalidReason, 100) || "no reason given"}`); }
      let got: Awaited<ReturnType<typeof run>>;
      try { got = await run(w, url, body, req.headers["content-type"], payer, card); }
      catch (e) { trouble(`${w.path} gave no answer (${(e as Error).message}). The buyer was not charged.`); used.delete(key); return reply(res, 502, { error: "The seller's program did not answer. You were not charged" }); }
      if (got.status >= 400 || got.status < 200) {
        used.delete(key);
        if (got.status >= 500 || got.status < 200) { trouble(`${w.path} answered ${got.status}. The buyer was not charged.`); return reply(res, 502, { error: `The seller's program answered ${got.status}. You were not charged` }); }
        res.writeHead(got.status === 402 ? 502 : got.status, { "content-type": got.type, "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(got.body);
        return;
      }
      // The answer exists. Only now is the money moved, and only then is the answer sent.
      const settled = await bank.settlePayment(paid, match, w.extensions).catch(() => undefined);
      if (!settled) {
        if (!await wasUsed(payer, signed.nonce)) { book(w, payer, { outcome: "unclear", why: "the payment service went quiet" }); return reply(res, 504, { error: "The payment service went quiet. Look at your wallet before you pay again" }); }
        book(w, payer, { outcome: "paid", why: "seen on Base, the payment service did not answer" });
      } else if (!settled.success) {
        const why = clean(settled.errorReason, 100) || "no reason given";
        book(w, payer, { outcome: "refused", why });
        return bill(`The payment failed: ${why}`);
      } else {
        book(w, payer, { outcome: "paid", transaction: settled.transaction });
        void lookUp(settled.transaction, payer, w.units);
      }
      res.writeHead(200, { "content-type": got.type, "cache-control": "no-store", "x-content-type-options": "nosniff", ...(settled && { "payment-response": encodePaymentResponseHeader(settled) }) }).end(got.body);
    } finally { busy--; }
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e) => { trouble(`Something broke: ${(e as Error).message}`); if (!res.headersSent) reply(res, 500, { error: "Something broke here" }); else res.destroy(); });
  });
  server.requestTimeout = 30_000;
  const port = o.port ?? 4402, host = o.host ?? "127.0.0.1";
  await new Promise<void>((ready, no) => {
    server.once("error", (e: NodeJS.ErrnoException) => no(e.code === "EADDRINUSE" ? new Error(`Port ${port} is taken. Choose another with --port`) : e));
    server.listen(port, host, ready);
  });
  address = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    address, wares: wares.map((w) => ({ method: w.method, path: w.path, usd: unitsToUsd(w.units) })), closed: () => missing >= 2,
    close: () => new Promise((done) => { server.close(() => done()); server.closeIdleConnections(); }),
  };
}

/** What the coin box wrote down, newest last. `seen` is what Base itself said about the payment. */
export function readSales(file: string, network?: string): (Sale & { seen?: string })[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const sales: (Sale & { seen?: string })[] = [], byTransaction = new Map<string, Sale & { seen?: string }>();
  for (const line of text.split("\n")) {
    let v: any;
    try { v = JSON.parse(line); } catch { continue; } // a half written last line
    if (v.seen) { const s = byTransaction.get(v.transaction); if (s) s.seen = v.seen; }
    else if (v.outcome && (!network || v.network === network)) { sales.push(v); if (v.transaction) byTransaction.set(v.transaction, v); }
  }
  return sales;
}
export function sumSales(sales: Sale[]) {
  const paid = sales.filter((s) => s.outcome === "paid"), day = new Date().toISOString().slice(0, 10);
  const sum = (list: Sale[]) => unitsToUsd(list.reduce((t, s) => t + usdToUnits(s.usd.slice(1)), 0n));
  const todays = paid.filter((s) => s.at.startsWith(day));
  return { sales: paid.length, earned: sum(paid), salesToday: todays.length, earnedToday: sum(todays), buyers: new Set(paid.map((s) => s.payer)).size };
}
