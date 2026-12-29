import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { schemeWith } from "./carry.ts";
import { follows } from "./keychange.ts";
import { reserve, unitsToUsd, usdToUnits, type Limits } from "./budget.ts";
import { products, sealedPath, STAMP, WATCH } from "./products.ts";
import { isDayKey, LETTER_LENGTHS, postage, type Waiting } from "./mail.ts";
import { Purse } from "./purse.ts";
import { answerIsSigned, checkKeys, fingerprint, receiptIsSigned, sealFor, type Keys, type SignedKeys } from "./seal.ts";
import { blindPack, PACK, type Marked, type Ticket } from "./tickets.ts";

const beside = (limits: Pick<Limits, "ledgerFile">, name: string) => path.join(path.dirname(limits.ledgerFile), name);
export const receiptsFile = (limits: Pick<Limits, "ledgerFile">) => beside(limits, "receipts.jsonl");
export const purseOf = (limits: Pick<Limits, "ledgerFile">) => new Purse(beside(limits, "tickets.json"));

export interface BuyerOptions {
  /** Fingerprint of the aigo this program belongs to. With it, questions travel sealed and answers must carry aigo's signature. */
  identity?: string | undefined;
  /** Never fall back to the wallet when tickets run out. */
  ticketsOnly?: boolean | undefined;
}
export interface Bought { data: any; transaction: string | undefined; receipt: any; tickets?: number }
interface Known { identity: string; keys: Keys; /** The key in use and the ones that led to it. */ all: string[] }
const seen = new Map<string, Known>();

/** A fetch that can pay, but only inside the limits. The limits live in code, not in a prompt. */
export function createBuyer(baseUrl: string, privateKey: `0x${string}` | undefined, limits: Limits, log: (line: string) => void = () => {}, o: BuyerOptions = {}) {
  const account = privateKey && privateKeyToAccount(privateKey);
  /** Every payment goes past the limits here. With `nonce`, the payment carries that number instead of a random one. */
  const payer = (nonce?: `0x${string}`) => {
    const client = new x402Client();
    if (!account) return client;
    return client.register(limits.chain.network, schemeWith(account, nonce)).onBeforePaymentCreation(async ({ selectedRequirements: q }) => {
      const refusal = reserve(q, limits);
      if (refusal) return { abort: true, reason: `Payment refused: ${refusal}` };
      log(`Paying ${unitsToUsd(BigInt(q.amount))} ${limits.chain.currency}`);
    });
  };
  const payingFetch = wrapFetchWithPayment(fetch, payer());
  const purse = purseOf(limits), origin = new URL(baseUrl).origin;
  const wire = { redirect: "error" as const };
  const inTime = () => ({ ...wire, signal: AbortSignal.timeout(60_000) });
  const asPost = (body: object) => ({ ...inTime(), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  /** Reads what the payment layer says, and throws with the best reason there is when the answer is not one. */
  async function settle(res: Response, what: string, open?: (r: any) => Promise<any>) {
    const header = res.headers.get("PAYMENT-RESPONSE");
    const settled = header ? decodePaymentResponseHeader(header) : undefined;
    if (!res.ok) {
      let body = (await res.json().catch(() => ({}))) as { error?: string; box?: string };
      if (body.box && open) body = await open(body).catch(() => ({}));
      const required = res.headers.get("PAYMENT-REQUIRED");
      const detail = settled?.errorReason ?? body.error ?? (required ? JSON.parse(atob(required)).error : undefined);
      throw Object.assign(new Error(`${what} answered ${res.status}${detail ? `: ${detail}` : ""}`), { status: res.status });
    }
    const receipt = (settled?.extensions?.["offer-receipt"] as { info?: { receipt?: object } } | undefined)?.info?.receipt;
    return { transaction: settled?.transaction, receipt };
  }
  /** Kept beside the spending record. The answer is already paid for, so a full disk must not lose it. */
  const keep = (line: object) => { try { appendFileSync(receiptsFile(limits), `${JSON.stringify(line)}\n`, { mode: 0o600 }); } catch { log("The receipt could not be saved"); } };
  /** Asks aigo for its post-quantum signature under a receipt it just gave. The answer is worth having without it, so nothing here may fail the purchase. */
  async function twice(receipt: any, identity: string) {
    if (receipt?.payload) try {
      const res = await fetch(new URL("/v1/receipts", origin), { ...asPost(receipt), signal: AbortSignal.timeout(5_000) }), { second } = await res.json() as { second?: string };
      if (res.ok && second && receiptIsSigned(receipt.payload, second, identity)) return { ...receipt, second };
    } catch { /* one signature, then */ }
    return receipt;
  }
  const wallet = () => { if (!privateKey) throw new Error("This agent has no wallet to pay with"); };

  async function keysOf(identity: string, fresh = false): Promise<Known> {
    const id = `${origin} ${identity} ${limits.ledgerFile}`, known = seen.get(id);
    // An hour to spare, so a key does not run out on the way.
    if (known && !fresh && Date.parse(known.keys.seal.expires) - Date.now() > 3_600_000) return known;
    const res = await fetch(new URL("/v1/keys", origin), inTime());
    if (!res.ok) throw new Error(`/v1/keys answered ${res.status}`);
    // Once aigo has moved to a new key, the old one is not enough any more, even for whoever got hold of it.
    const file = beside(limits, "aigo-key.json"), newest = (() => { try { const k = JSON.parse(readFileSync(file, "utf8")) as { from?: string; to?: string }; return k.from === identity && /^[0-9a-f]{64}$/.test(k.to ?? "") ? k.to! : identity; } catch { return identity; } })();
    const signed = await res.json() as SignedKeys, now = { identity: signed.identity, keys: await checkKeys(signed, newest), all: [signed.identity] }, print = await fingerprint(signed.identity);
    // A letter may have been signed just before aigo moved to a new key. Only keys on the signed way from the one we knew count.
    for (const c of signed.changes ?? []) if (print !== newest && await follows(newest, c.from, signed.changes, "aigo identity")) now.all.push(c.from);
    if (print !== newest) try { writeFileSync(file, `${JSON.stringify({ from: identity, to: print })}\n`, { mode: 0o600 }); log("aigo moved to a new key, signed by the old one"); } catch { log("aigo's new key could not be saved"); }
    seen.set(id, now);
    return now;
  }

  /** There is no way back to an open question from here: when sealing fails, nothing is sent. */
  async function buySealed(identity: string, url: URL): Promise<Bought> {
    const p = products.find((x) => x.path === url.pathname);
    if (!p) throw new Error(`aigo does not sell ${url.pathname}`);
    return askSealed(identity, { ...p, door: sealedPath(p) }, Object.fromEntries(url.searchParams));
  }
  async function askSealed(identity: string, p: { id: string; path: string; priceUsd: string; door: string }, query: object, again = false): Promise<Bought> {
    if (limits.stopped) throw new Error("Payment refused: the stop switch is on");
    const { keys, identity: key } = await keysOf(identity, again);
    const price = Number(usdToUnits(p.priceUsd) / usdToUnits(PACK.worthUsd));
    const tickets = purse.take(price);
    if (!tickets && o.ticketsOnly) throw new Error(`This takes ${price} tickets and only ${purse.left()} are left. The wallet was not used`);
    if (!tickets) wallet();
    const { envelope, openReply } = await sealFor(keys.seal, p.id, { query, ...(tickets && { tickets }) });
    const door = new URL(p.door, origin);
    let settled, body: string, signature: string;
    try {
      // Tickets go out with a plain fetch that has never heard of the wallet. A broken connection is tried once more with the same envelope, which costs nothing extra.
      const res = tickets ? await fetch(door, asPost(envelope)).catch(() => fetch(door, asPost(envelope))) : await payingFetch(door, asPost(envelope));
      settled = await settle(res, p.path, openReply);
      ({ body, signature } = await openReply(await res.json() as { box: string }));
    } catch (e) {
      const { status } = e as { status?: number };
      if (tickets && status === 410) throw new Error("Some tickets had been used before and are gone now. Ask again");
      if (tickets) purse.add(tickets); // refused before they were used, or it is unknown: then a used one shows up as 410 later
      if (status === 409 && !again) return askSealed(identity, p, query, true); // the server has a new sealing key, for example after a restart
      throw e;
    }
    if (typeof body !== "string" || !answerIsSigned(body, signature, key)) throw new Error("This answer does not carry aigo's signature. Do not rely on it");
    if (tickets) log(`Paid with ${price} tickets, ${purse.left()} left`);
    settled.receipt = await twice(settled.receipt, key);
    keep({ ...settled.receipt, answer: { body, signature } });
    return { data: JSON.parse(body), ...settled, ...(tickets && { tickets: price }) };
  }

  async function buy(address: string): Promise<Bought> {
    const url = new URL(address, baseUrl);
    if (url.origin !== origin) throw new Error("The agent only buys from its configured server");
    if (o.identity) return buySealed(o.identity, url);
    wallet();
    const res = await payingFetch(url, inTime());
    const settled = await settle(res, url.pathname);
    if (settled.receipt) keep(settled.receipt);
    return { data: await res.json(), ...settled };
  }
  /** Pays for one pack with the wallet. aigo marks the tickets without seeing them. */
  async function buyTickets(): Promise<{ bought: number; left: number; transaction: string | undefined }> {
    if (!o.identity) throw new Error("This server sells no tickets");
    wallet();
    const { keys, identity } = await keysOf(o.identity);
    const pack = blindPack();
    const res = await payingFetch(new URL("/v1/tickets", origin), asPost({ blinded: pack.blinded }));
    const { transaction, receipt } = await settle(res, "/v1/tickets");
    if (receipt) keep(await twice(receipt, identity));
    const tickets: Ticket[] = pack.finish(await res.json() as Marked, keys.tickets.publicKey);
    purse.add(tickets);
    return { bought: tickets.length, left: purse.left(), transaction };
  }
  /** The post office takes tickets and nothing else. This part never touches the wallet, so there is no payment that says who writes to whom. */
  async function atThePost(query: object, cost: number, again = false): Promise<{ data: any; key: SignedKeys["identity"]; all: string[] }> {
    if (!o.identity) throw new Error("This server has no post office");
    if (limits.stopped && cost) throw new Error("Payment refused: the stop switch is on");
    const { keys, identity: key, all } = await keysOf(o.identity, again);
    const tickets = cost ? purse.take(cost) : undefined;
    if (cost && !tickets) throw new Error(`This letter takes ${cost} ${cost === 1 ? "ticket" : "tickets"} and ${purse.left()} are left. The post takes no wallet, because that would show who is writing`);
    const { envelope, openReply } = await sealFor(keys.seal, "mail", { query, ...(tickets && { tickets }) }), door = new URL("/v1/sealed/mail", origin);
    try {
      const res = await fetch(door, asPost(envelope)).catch(() => fetch(door, asPost(envelope)));
      await settle(res, "The post office", openReply);
      const { body, signature } = await openReply(await res.json() as { box: string }) as { body: string; signature: string };
      if (typeof body !== "string" || !answerIsSigned(body, signature, key)) throw new Error("This answer does not carry aigo's signature. Do not rely on it");
      return { data: JSON.parse(body), key, all };
    } catch (e) {
      const { status } = e as { status?: number };
      if (tickets && status === 410) throw new Error("A ticket had been used before and is gone now. Send it again");
      if (tickets) purse.add(tickets);
      if (status === 409 && !again && /sealing key/.test((e as Error).message)) return atThePost(query, cost, true);
      throw e;
    }
  }
  async function sendLetter(box: string, letter: string): Promise<{ tickets: number; keptDays: number }> {
    if (!LETTER_LENGTHS.includes(letter.length)) throw new Error("That is not a closed letter");
    const tickets = postage(letter), { data } = await atThePost({ send: { box, letter } }, tickets);
    return { tickets, keptDays: data.keptDays };
  }
  /** Free. The second lock for a letter to this box, if its owner left one: a key for this letter alone, or else the key of the day. */
  async function locks(box: string): Promise<{ day: string | undefined; once: string | undefined }> {
    const { data } = await atThePost({ lock: { box } }, 0), { day = null, once = null } = data as { day?: unknown; once?: unknown };
    for (const k of [day, once]) if (k !== null && !isDayKey(k)) throw new Error("aigo gave a key that is not one. Nothing was sent");
    return { day: day as string ?? undefined, once: once as string ?? undefined };
  }
  /** One payment to aigo that carries this number into Base. It has to come from the wallet, tickets leave no mark. */
  async function stamp(nonce: `0x${string}`): Promise<string> {
    wallet();
    const res = await wrapFetchWithPayment(fetch, payer(nonce))(new URL(STAMP.path, origin), asPost({}));
    const { transaction, receipt } = await settle(res, STAMP.path);
    if (receipt) keep(o.identity ? await twice(receipt, (await keysOf(o.identity)).identity) : receipt);
    if (!transaction) throw new Error("aigo did not name the payment");
    return transaction;
  }
  /** Free. `gone` are letters that are safely here and may be forgotten there. `day` is today's key for whoever writes next, `once` are keys for one letter each. `onceLeft` names the ones that nobody took yet. */
  async function openMailbox(secret: string, gone: string[] = [], day?: string, once?: string[]): Promise<{ letters: Waiting[]; more: number; onceLeft: string[] | undefined; isAigo(body: string, signature: string): boolean }> {
    const { data, all } = await atThePost({ open: { secret, gone, day, once } }, 0);
    return { letters: data.letters, more: data.more, onceLeft: data.onceLeft, isAigo: (body, signature) => all.some((k) => answerIsSigned(body, signature, k)) };
  }
  /** Pays for a week of watching. The letters go to the mailbox named here. */
  async function watch(query: { coin: string; mailbox: string; days?: number | undefined }): Promise<Bought> {
    if (!o.identity) throw new Error("This server watches nothing");
    return askSealed(o.identity, { ...WATCH, door: WATCH.path }, query);
  }
  /** Says whether aigo signed a text, with the key it uses now or one that led to it. */
  async function signer(): Promise<(body: string, signature: string) => boolean> {
    if (!o.identity) return () => true; // a server without a key signs nothing, and then there is nothing to compare
    const { all } = await keysOf(o.identity);
    return (body, signature) => typeof body === "string" && typeof signature === "string" && all.some((k) => answerIsSigned(body, signature, k));
  }
  return Object.assign(buy, { signer, sendLetter, openMailbox, locks, stamp, watch, buyTickets, ticketsLeft: () => purse.left() });
}
