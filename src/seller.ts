// Who really pays a seller, read from USDC on Base itself. Runs on the server and in the browser.
import { round } from "./analysis.ts";
import { TRANSFER, word, type Chain } from "./network.ts";

export interface Payment { buyer: string; usd: number; /** Block and place in it, so any two movements can be put in order. */ order: number; at: number; transaction: string }
export interface Arrival { from: string; to: string; order: number }
export interface SellerRecord {
  address: string;
  /** Milliseconds. What was read, both ends included. */
  from: number;
  to: number;
  payments: Payment[]; // oldest first
  /** Buyers whose own money was traced one step back, and every USDC transfer they got in the same time. */
  sampled: string[];
  arrivals: Arrival[];
  /** Addresses from this record that have code. A plain wallet has none. */
  contracts: string[];
  /** How many of the newest payments were looked at, and how many the buyer had signed off chain, as x402 does. */
  signed: { checked: number; signed: number };
  /** ERC-8004 identities this address holds, or null where the registry did not answer. */
  agentIds: number | null;
}

const SPAN = 50_000; // the most blocks the node returns at once
const MOST_SPANS = 64;
const ENOUGH = 5_000; // a busy seller shows its pattern long before the week is read
const AT_ONCE = 8;
const SAMPLE = 40;
const RECEIPTS = 20;
const SETTLED = 50; // stay this many blocks behind the newest
/** AuthorizationUsed(address,bytes32), which USDC logs when a transfer was signed off chain (EIP-3009). */
const SIGNED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
const ZERO = `0x${"0".repeat(40)}`;

interface Log { topics: string[]; data: string; blockNumber: string; logIndex: string; blockTimestamp?: string; transactionHash: string }
const hex = (n: number) => `0x${n.toString(16)}`;
const address = (topic: string) => `0x${topic.slice(26)}`;
const order = (l: Log) => Number(l.blockNumber) * 100_000 + Number(l.logIndex);
/** A wallet that follows EIP-7702 has code that only points elsewhere. It is still somebody's wallet. */
const hasCode = (code: string) => code.length > 2 && !code.startsWith("0xef0100");

const most = (list: string[]) => {
  const count = new Map<string, number>();
  for (const x of list) count.set(x, (count.get(x) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
};
/** The ten best customers, and the rest picked evenly from the list, so one-time buyers are in it too. */
export function sample(payments: Payment[], size = SAMPLE): string[] {
  const all = most(payments.map((p) => p.buyer)).map(([b]) => b);
  if (all.length <= size) return all;
  const rest = all.slice(10), want = size - 10;
  return [...all.slice(0, 10), ...Array.from({ length: want }, (_, i) => rest[Math.floor((i * rest.length) / want)]!)];
}

export interface ReadOptions { chain: Chain; days: number; fetch?: typeof fetch; onStep?: (done: number, all: number) => void }

/** Reads the last `days` of payments to one address, newest first. Throws when any part is missing, because half a record would mislead. */
export async function readSeller(o: ReadOptions, seller: string): Promise<SellerRecord> {
  const me = seller.toLowerCase(), { usdc, logsRpc, agents } = o.chain;
  const ask = async <T>(method: string, params: unknown[]): Promise<T> => {
    for (let go = 1; ; go++) {
      try {
        const res = await (o.fetch ?? fetch)(logsRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(12_000) });
        const body = await res.json() as { result?: T; error?: { message: string } };
        if (!res.ok || body.error || body.result == null) throw new Error(`Base node: ${body.error?.message ?? res.status}`);
        return body.result;
      } catch (e) { if (go === 3) throw e; await new Promise((r) => setTimeout(r, 300 * go)); }
    }
  };
  const each = async (count: number, work: (i: number) => Promise<void>, more = () => true) => {
    let next = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (next < count && more()) await work(next++); }));
    return Math.min(next, count);
  };
  const clock = async (block: number) => Number((await ask<{ timestamp: string }>("eth_getBlockByNumber", [hex(block), false])).timestamp) * 1000;

  // Base has changed how fast it makes blocks before, so the pace is measured and not assumed.
  const top = Number(await ask<string>("eth_blockNumber", [])) - SETTLED;
  const [now, before] = await Promise.all([clock(top), clock(top - SPAN)]);
  const spans = Math.max(1, Math.min(MOST_SPANS, Math.ceil((o.days * 86_400_000) / (now - before))));
  let done = 0, all = spans * 2;
  const range = (i: number) => ({ address: usdc, fromBlock: hex(top - (i + 1) * SPAN + 1), toBlock: hex(top - i * SPAN) });
  const step = () => o.onStep?.(++done, all);

  const incoming: Log[] = [];
  const read = await each(spans, async (i) => { for (const l of await ask<Log[]>("eth_getLogs", [{ ...range(i), topics: [TRANSFER, null, word(me)] }])) incoming.push(l); step(); }, () => incoming.length < ENOUGH);
  all = read * 2;
  const from = await clock(top - read * SPAN + 1), pace = (now - from) / (read * SPAN);
  const payments = incoming.map((l): Payment => ({
    buyer: address(l.topics[1]!), usd: Number(BigInt(l.data)) / 1e6, order: order(l), transaction: l.transactionHash,
    at: l.blockTimestamp ? Number(l.blockTimestamp) * 1000 : now - (top - Number(l.blockNumber)) * pace,
  })).filter((p) => p.usd > 0 && p.buyer !== me && p.buyer !== ZERO).sort((a, b) => a.order - b.order);

  const sampled = sample(payments), arrivals: Arrival[] = [];
  if (sampled.length) await each(read, async (i) => { for (const l of await ask<Log[]>("eth_getLogs", [{ ...range(i), topics: [TRANSFER, null, sampled.map(word)] }])) arrivals.push({ from: address(l.topics[1]!), to: address(l.topics[2]!), order: order(l) }); step(); });

  const newest = [...new Map(payments.map((p) => [p.transaction, p])).values()].slice(-RECEIPTS);
  let signed = 0;
  await each(newest.length, async (i) => {
    const p = newest[i]!, { logs } = await ask<{ logs: { address: string; topics: string[] }[] }>("eth_getTransactionReceipt", [p.transaction]);
    if (logs.some((l) => l.address.toLowerCase() === usdc.toLowerCase() && l.topics[0] === SIGNED && l.topics[1] === word(p.buyer))) signed++;
  });

  const best = most(payments.map((p) => p.buyer))[0]?.[0], source = sharedSource(me, payments, arrivals)?.address;
  const contracts: string[] = [], who = [...new Set([me, best, source])].filter((a) => a !== undefined);
  await each(who.length, async (i) => { if (hasCode(await ask<string>("eth_getCode", [who[i]!, "latest"]))) contracts.push(who[i]!); });
  // balanceOf(address) of the ERC-8004 identity registry. Not worth failing the whole check for.
  const agentIds = await ask<string>("eth_call", [{ to: agents, data: `0x70a08231${word(me).slice(2)}` }, "latest"]).then((n) => (n.length > 2 ? Number(BigInt(n)) : null), () => null);
  return { address: me, from, to: now, payments, sampled, arrivals, contracts, signed: { checked: newest.length, signed }, agentIds };
}

/** Buyers from the sample that first got USDC from `who` and paid the seller after that. */
function fedBy(payments: Payment[], arrivals: Arrival[]) {
  const last = new Map<string, number>();
  for (const p of payments) last.set(p.buyer, Math.max(last.get(p.buyer) ?? 0, p.order));
  const fed = new Map<string, Set<string>>();
  for (const a of arrivals) if (a.from !== a.to && a.from !== ZERO && a.order < (last.get(a.to) ?? 0)) fed.set(a.from, (fed.get(a.from) ?? new Set()).add(a.to));
  return fed;
}
function sharedSource(me: string, payments: Payment[], arrivals: Arrival[]): { address: string; buyers: number } | undefined {
  const [first] = [...fedBy(payments, arrivals)].filter(([from, to]) => from !== me && to.size > 1).sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1));
  return first && { address: first[0], buyers: first[1].size };
}
/** The buyers in the sample that this seller had paid before they paid it. */
export const paidFirst = (r: SellerRecord): string[] => [...(fedBy(r.payments, r.arrivals).get(r.address) ?? [])];

export type Reading = "no payments" | "too little to say" | "money goes in a circle" | "one buyer carries it" | "buyers share a source" | "many separate buyers";
const share = (part: number, whole: number) => (whole ? part / whole : 0);
const iso = (t: number) => new Date(t).toISOString();

/** Fixed rules, in this order. The same record always gives the same reading. */
export function checkSeller(r: SellerRecord) {
  const { payments } = r, buyers = most(payments.map((p) => p.buyer)), n = payments.length;
  const circle = paidFirst(r).length, shared = sharedSource(r.address, payments, r.arrivals), traced = r.sampled.length;
  const top = buyers[0], topShare = share(top?.[1] ?? 0, n), isContract = (a: string) => r.contracts.includes(a);
  const amounts = payments.map((p) => p.usd).sort((a, b) => a - b), total = amounts.reduce((a, b) => a + b, 0);
  const oneSource = shared !== undefined && !isContract(shared.address) && traced >= 5 && share(shared.buyers, traced) >= 0.5;
  const reading: Reading = !n ? "no payments"
    : n < 20 || buyers.length < 5 ? "too little to say"
    : share(circle, traced) >= 0.5 ? "money goes in a circle"
    : topShare >= 0.5 ? "one buyer carries it"
    : oneSource ? "buyers share a source"
    : "many separate buyers";

  const hours = (r.to - r.from) / 3_600_000, notes: string[] = [];
  if (!n) notes.push("No USDC reached this address in the time that was read. A new seller looks like this too.");
  if (circle) notes.push(`${circle} of ${traced} buyers looked at had received USDC from this seller before they paid it. Refunds and rewards can look like this. So can a seller that buys from itself.`);
  if (n && topShare >= 0.5) notes.push(`One address made ${round(topShare * 100, 0)}% of the payments.${isContract(top![0]) ? " It is a contract, so it may pay for many people." : ""}`);
  if (oneSource) notes.push(`${shared.buyers} of ${traced} buyers looked at got USDC from the same wallet, ${shared.address}. An exchange can look like this too.`);
  if (n >= 20 && buyers.length >= 5 && !buyers.some(([, times]) => times > 1)) notes.push("No buyer came back for a second payment.");
  if (r.signed.checked && !r.signed.signed) notes.push("None of the newest payments was signed the way x402 usually does it. This may be an ordinary wallet.");
  return {
    address: r.address, reading,
    payments: n, usd: round(total, 2), typicalUsd: n ? amounts[Math.floor(n / 2)]! : null,
    buyers: buyers.length, returningBuyers: buyers.filter(([, times]) => times > 1).length, biggestBuyerPct: round(topShare * 100, 1),
    lastPaymentAt: n ? iso(payments.at(-1)!.at) : null,
    traced: { buyers: traced, paidBySellerFirst: circle, sharedSource: shared ? { address: shared.address, buyers: shared.buyers, isContract: isContract(shared.address) } : null },
    signedPayments: r.signed,
    isContract: isContract(r.address), agentIds: r.agentIds,
    readFrom: iso(r.from), readTo: iso(r.to), hoursRead: round(hours, 1),
    notes,
    method: "Counts every USDC transfer to this address on Base, newest first, for a week or until about 5,000 payments. Traces the money of up to 40 buyers one step back in the same time. Says nothing about quality, and cannot see older history, other tokens or money that took a longer way round.",
  };
}

/** Keeps each record for ten minutes and limits how many new ones are read, so aigo stays welcome at the public node. */
export class Sellers {
  #o: ReadOptions; #kept = new Map<string, { at: number; data: Promise<SellerRecord> }>(); #reads: number[] = [];
  constructor(o: ReadOptions) { this.#o = o; }
  read(address: string): Promise<SellerRecord> {
    const now = Date.now(), key = address.toLowerCase();
    for (const [k, v] of this.#kept) if (now - v.at > 600_000) this.#kept.delete(k); else break; // oldest first
    const known = this.#kept.get(key);
    if (known) return known.data;
    this.#reads = this.#reads.filter((t) => now - t < 60_000);
    if (this.#reads.length >= 6) return Promise.reject(new Error("Too many different sellers were requested. Try again in a minute"));
    this.#reads.push(now);
    const data = readSeller(this.#o, key);
    this.#kept.set(key, { at: now, data });
    data.catch(() => this.#kept.delete(key));
    return data;
  }
}
