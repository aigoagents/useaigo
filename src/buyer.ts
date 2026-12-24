import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { reserve, unitsToUsd, usdToUnits, type Limits } from "./budget.ts";
import { products, sealedPath } from "./products.ts";
import { Purse } from "./purse.ts";
import { answerIsSigned, checkKeys, fingerprint, sealFor, type Keys, type SignedKeys } from "./seal.ts";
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
const seen = new Map<string, { identity: string; keys: Keys }>();

/** A fetch that can pay, but only inside the limits. The limits live in code, not in a prompt. */
export function createBuyer(baseUrl: string, privateKey: `0x${string}` | undefined, limits: Limits, log: (line: string) => void = () => {}, o: BuyerOptions = {}) {
  const client = new x402Client();
  if (privateKey) client.register(limits.chain.network, new ExactEvmScheme(privateKeyToAccount(privateKey)))
    .onBeforePaymentCreation(async ({ selectedRequirements: q }) => {
      const refusal = reserve(q, limits);
      if (refusal) return { abort: true, reason: `Payment refused: ${refusal}` };
      log(`Paying ${unitsToUsd(BigInt(q.amount))} ${limits.chain.currency}`);
    });
  const payingFetch = wrapFetchWithPayment(fetch, client);
  const purse = purseOf(limits), origin = new URL(baseUrl).origin;
  const wire = { redirect: "error" as const };
  const inTime = () => ({ ...wire, signal: AbortSignal.timeout(60_000) });
  const post = (body: object) => ({ ...inTime(), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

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
  const wallet = () => { if (!privateKey) throw new Error("This agent has no wallet to pay with"); };

  async function keysOf(identity: string, fresh = false): Promise<{ identity: string; keys: Keys }> {
    const id = `${origin} ${identity} ${limits.ledgerFile}`, known = seen.get(id);
    // An hour to spare, so a key does not run out on the way.
    if (known && !fresh && Date.parse(known.keys.seal.expires) - Date.now() > 3_600_000) return known;
    const res = await fetch(new URL("/v1/keys", origin), inTime());
    if (!res.ok) throw new Error(`/v1/keys answered ${res.status}`);
    // Once aigo has moved to a new key, the old one is not enough any more, even for whoever got hold of it.
    const file = beside(limits, "aigo-key.json"), newest = (() => { try { const k = JSON.parse(readFileSync(file, "utf8")) as { from?: string; to?: string }; return k.from === identity && /^[0-9a-f]{64}$/.test(k.to ?? "") ? k.to! : identity; } catch { return identity; } })();
    const signed = await res.json() as SignedKeys, now = { identity: signed.identity, keys: await checkKeys(signed, newest) }, print = await fingerprint(signed.identity);
    if (print !== newest) try { writeFileSync(file, `${JSON.stringify({ from: identity, to: print })}\n`, { mode: 0o600 }); log("aigo moved to a new key, signed by the old one"); } catch { log("aigo's new key could not be saved"); }
    seen.set(id, now);
    return now;
  }

  /** There is no way back to an open question from here: when sealing fails, nothing is sent. */
  async function buySealed(identity: string, url: URL, again = false): Promise<Bought> {
    const p = products.find((x) => x.path === url.pathname);
    if (!p) throw new Error(`aigo does not sell ${url.pathname}`);
    if (limits.stopped) throw new Error("Payment refused: the stop switch is on");
    const { keys, identity: key } = await keysOf(identity, again);
    const price = Number(usdToUnits(p.priceUsd) / usdToUnits(PACK.worthUsd));
    const tickets = purse.take(price);
    if (!tickets && o.ticketsOnly) throw new Error(`This takes ${price} tickets and only ${purse.left()} are left. The wallet was not used`);
    if (!tickets) wallet();
    const { envelope, openReply } = await sealFor(keys.seal, p.id, { query: Object.fromEntries(url.searchParams), ...(tickets && { tickets }) });
    const door = new URL(sealedPath(p), origin);
    let settled, body: string, signature: string;
    try {
      // Tickets go out with a plain fetch that has never heard of the wallet. A broken connection is tried once more with the same envelope, which costs nothing extra.
      const res = tickets ? await fetch(door, post(envelope)).catch(() => fetch(door, post(envelope))) : await payingFetch(door, post(envelope));
      settled = await settle(res, p.path, openReply);
      ({ body, signature } = await openReply(await res.json() as { box: string }));
    } catch (e) {
      const { status } = e as { status?: number };
      if (tickets && status === 410) throw new Error("Some tickets had been used before and are gone now. Ask again");
      if (tickets) purse.add(tickets); // refused before they were used, or it is unknown: then a used one shows up as 410 later
      if (status === 409 && !again) return buySealed(identity, url, true); // the server has a new sealing key, for example after a restart
      throw e;
    }
    if (typeof body !== "string" || !answerIsSigned(body, signature, key)) throw new Error("This answer does not carry aigo's signature. Do not rely on it");
    if (tickets) log(`Paid with ${price} tickets, ${purse.left()} left`);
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
    const { keys } = await keysOf(o.identity);
    const pack = blindPack();
    const res = await payingFetch(new URL("/v1/tickets", origin), post({ blinded: pack.blinded }));
    const { transaction, receipt } = await settle(res, "/v1/tickets");
    if (receipt) keep(receipt);
    const tickets: Ticket[] = pack.finish(await res.json() as Marked, keys.tickets.publicKey);
    purse.add(tickets);
    return { bought: tickets.length, left: purse.left(), transaction };
  }
  return Object.assign(buy, { buyTickets, ticketsLeft: () => purse.left() });
}
