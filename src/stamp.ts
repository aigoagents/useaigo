// A stamp: one small payment on Base whose own number is a fingerprint of what the agent wants to have on record.
// USDC writes that number, called the nonce, into the chain for good. So the payment proves that this wallet named this
// post-quantum key, this record or this file before that block. No contract of aigo's own is involved. Runs in Node and in a browser.
import { toEventSelector } from "viem";
import { TRANSFER, word, type Chain } from "./network.ts";
import { b64, hex, sha256, unb64, type Bytes } from "./seal.ts";

/** `card` is a card's fingerprint, `record` is "lines:hash" of Guard's record, `file` is the SHA-256 of any file. */
export const STAMP_KINDS = ["card", "record", "file"] as const;
export type StampKind = (typeof STAMP_KINDS)[number];
export interface Said { kind: StampKind; value: string }
/** One payment can hold several things. Each has its own random salt, so one can be shown while the others stay a number that says nothing. */
export interface Stamp { type: "aigo stamp v1"; network: string; wallet: string; transaction?: string; leaves: string[]; open: (Said & { at: number; salt: string })[] }

const utf8 = (s: string) => new TextEncoder().encode(s) as Bytes;
const join = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const HEX64 = /^[0-9a-f]{64}$/, TX = /^0x[0-9a-f]{64}$/i, WALLET = /^0x[0-9a-f]{40}$/;
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
const fits = (v: Partial<Said>) => typeof v.value === "string" && (v.kind === "record" ? /^[1-9]\d{0,8}:[0-9a-f]{64}$/ : v.kind === "card" || v.kind === "file" ? HEX64 : /^$a/).test(v.value);
/** What USDC writes when a signed payment goes through. */
export const USED = toEventSelector("AuthorizationUsed(address,bytes32)");

const leafOf = async (v: Said, salt: Uint8Array) => hex(await sha256(join(utf8("aigo stamp leaf v1"), salt, utf8(JSON.stringify([v.kind, v.value])))));
/** The number the payment has to carry. */
export const nonceOf = async (leaves: readonly string[]) => `0x${hex(await sha256(join(utf8("aigo stamp v1"), ...leaves.map(unhex))))}` as `0x${string}`;

export async function newStamp(chain: Chain, wallet: string, said: Said[]): Promise<{ stamp: Stamp; nonce: `0x${string}` }> {
  if (!said.length || said.length > 8 || !said.every(fits)) throw new Error("Nothing to stamp, or a part of it is not a fingerprint");
  const open = said.map((v, at) => ({ at, kind: v.kind, value: v.value, salt: b64(crypto.getRandomValues(new Uint8Array(32))) }));
  const leaves = await Promise.all(open.map((v) => leafOf(v, unb64(v.salt, 32))));
  return { stamp: { type: "aigo stamp v1", network: chain.network, wallet: wallet.toLowerCase(), leaves, open }, nonce: await nonceOf(leaves) };
}
/** A copy that shows only these kinds. The rest stays closed, and the stamp still checks out. */
export function showOnly(s: Stamp, kinds: readonly string[]): Stamp {
  const open = s.open.filter((v) => kinds.includes(v.kind));
  if (!open.length) throw new Error(`This stamp holds no ${kinds.join(" or ")}`);
  return { ...s, open };
}

/** Checks everything but the chain, and keeps only the parts that belong in a stamp. */
export async function readStamp(value: unknown, chain: Chain): Promise<{ stamp: Stamp & { transaction: string }; nonce: `0x${string}` }> {
  const s = value as Partial<Stamp> | null, bad = new Error("This is not a stamp, or a part of it was changed");
  if (!s || typeof s !== "object" || s.type !== "aigo stamp v1" || typeof s.wallet !== "string" || !WALLET.test(s.wallet) || !Array.isArray(s.leaves) || !Array.isArray(s.open)) throw bad;
  if (s.network !== chain.network) throw new Error(`This stamp is not from ${chain.name}`);
  if (typeof s.transaction !== "string" || !TX.test(s.transaction)) throw new Error("This stamp names no payment");
  if (!s.leaves.length || s.leaves.length > 8 || !s.leaves.every((l) => typeof l === "string" && HEX64.test(l)) || !s.open.length || s.open.length > 8) throw bad;
  const open: Stamp["open"] = [];
  for (const v of s.open) {
    let leaf = "";
    try { if (fits(v)) leaf = await leafOf(v, unb64(v.salt, 32)); } catch { /* stays empty */ }
    if (!Number.isInteger(v?.at) || !leaf || s.leaves[v.at] !== leaf || open.some((o) => o.at === v.at)) throw bad;
    open.push({ at: v.at, kind: v.kind, value: v.value, salt: v.salt });
  }
  return { stamp: { type: "aigo stamp v1", network: s.network, wallet: s.wallet, transaction: s.transaction.toLowerCase(), leaves: [...s.leaves], open }, nonce: await nonceOf(s.leaves) };
}

export interface CheckedStamp {
  wallet: string; transaction: string;
  /** When Base wrote it down. Everything in `said` existed before. */
  stampedAt: string; block: number;
  paidTo: string; usd: string;
  said: Said[];
  /** Things under the same stamp that are not shown to you. */
  closed: number;
}
interface Log { address: string; topics: string[]; data: string; transactionHash: string }
export interface Ask { fetch?: typeof fetch | undefined; rpcs?: readonly string[] | undefined }

/** Asks one public node after the other. "Base did not answer" is never the same as "Base does not know it". */
async function base<T>(rpcs: readonly string[], method: string, params: unknown[], get: typeof fetch): Promise<T | null> {
  let answered = false;
  for (const rpc of rpcs) try {
    const res = await get(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    const body = await res.json() as { result?: T | null; error?: object };
    if (!res.ok || body.error || body.result === undefined) continue;
    answered = true;
    if (body.result !== null) return body.result; // a node that lags behind says null, so the next one is asked too
  } catch { /* the next one */ }
  if (!answered) throw new Error("Base did not answer. Try again in a minute");
  return null;
}
export const nodesOf = (chain: Chain) => [...new Set([chain.rpc, chain.logsRpc, ...chain.pastRpcs])];

/** One payment that carried a number of our own choice, as the chain wrote it down. */
export interface Carried { at: string; block: number; paidTo: string; units: bigint }
/** Looks a payment up on Base itself. aigo is not asked. `what` names the paper it belongs to. */
export async function carriedPayment(p: { transaction: string; wallet: string; nonce: string }, chain: Chain, what: string, o: Ask = {}): Promise<Carried> {
  const get = o.fetch ?? fetch, rpcs = o.rpcs ?? nodesOf(chain);
  const r = await base<{ status: string; blockNumber: string; logs: Log[] }>(rpcs, "eth_getTransactionReceipt", [p.transaction], get);
  if (!r) throw new Error(`${chain.name} does not know the payment in this ${what}`);
  const mine = (l: Log) => l.address.toLowerCase() === chain.usdc.toLowerCase();
  const at = r.status === "0x1" ? r.logs.findIndex((l) => mine(l) && l.topics[0] === USED && l.topics[1]?.toLowerCase() === word(p.wallet) && l.topics[2]?.toLowerCase() === p.nonce) : -1;
  if (at < 0) throw new Error(`The payment in this ${what} does not carry its number. The ${what} is false or was changed`);
  // One transaction can hold many payments. USDC writes the transfer right after the number it belongs to.
  const paid = r.logs.slice(at + 1).find((l) => mine(l) && l.topics[0] === TRANSFER);
  if (!paid || paid.topics[1]?.toLowerCase() !== word(p.wallet)) throw new Error(`The payment in this ${what} moved no money from its wallet`);
  const block = await base<{ timestamp: string }>(rpcs, "eth_getBlockByNumber", [r.blockNumber, false], get);
  if (!block) throw new Error("Base did not answer. Try again in a minute");
  return { at: new Date(Number(block.timestamp) * 1000).toISOString(), block: Number(r.blockNumber), paidTo: `0x${paid.topics[2]!.slice(26)}`, units: BigInt(paid.data) };
}
export async function checkStamp(value: unknown, chain: Chain, o: Ask = {}): Promise<CheckedStamp> {
  const { stamp, nonce } = await readStamp(value, chain), p = await carriedPayment({ transaction: stamp.transaction, wallet: stamp.wallet, nonce }, chain, "stamp", o);
  return {
    wallet: stamp.wallet, transaction: stamp.transaction, stampedAt: p.at, block: p.block, paidTo: p.paidTo, usd: String(Number(p.units) / 1e6),
    said: stamp.open.map(({ kind, value: v }) => ({ kind, value: v })), closed: stamp.leaves.length - stamp.open.length,
  };
}
/** Whether USDC has seen this number from this wallet. It takes each one once, so a used number can never pay again. */
export async function numberUsed(wallet: string, nonce: string, chain: Chain, o: Ask = {}): Promise<boolean> {
  const answer = await base<string>(o.rpcs ?? nodesOf(chain), "eth_call", [{ to: chain.usdc, data: `0xe94a0102${word(wallet).slice(2)}${nonce.slice(2)}` }, "latest"], o.fetch ?? fetch);
  if (!answer || !/^0x[0-9a-f]+$/i.test(answer)) throw new Error("Base did not answer. Try again in a minute");
  return BigInt(answer) === 1n;
}
/** Finds the payment again by its number, for when the connection broke before its transaction was known. */
export const findStamp = async (stamp: Stamp, chain: Chain, madeAt: number, o: Ask = {}) => findNumber(stamp.wallet, await nonceOf(stamp.leaves), chain, madeAt, o);
export async function findNumber(wallet: string, nonce: string, chain: Chain, since: number, o: Ask = {}): Promise<string | undefined> {
  const get = o.fetch ?? fetch, rpcs = o.rpcs ?? [chain.logsRpc], top = await base<string>(rpcs, "eth_blockNumber", [], get);
  if (!top) throw new Error("Base did not answer. Try again in a minute");
  const last = Number(top), hex = (n: number) => `0x${n.toString(16)}`;
  const clock = async (block: number) => {
    const b = await base<{ timestamp: string }>(rpcs, "eth_getBlockByNumber", [hex(block), false], get);
    if (!b) throw new Error("Base did not answer. Try again in a minute");
    return Number(b.timestamp) * 1000;
  };
  // Base has changed how fast it makes blocks before, so the pace is measured. The search starts a little before the payment was made.
  const SPAN = 45_000, step = Math.min(SPAN, last), now = await clock(last), pace = Math.max(1, (now - await clock(last - step)) / Math.max(1, step));
  let from = Math.max(0, last - Math.ceil((Math.max(0, now - since) + 120_000) / pace));
  for (let back = last - from, i = 0; from > 0 && i < 6 && await clock(from) > since; i++) from = Math.max(0, last - (back = Math.ceil(back * 1.5)));
  // The payment follows within minutes, so the first part almost always has it.
  for (let i = 0; from <= last && i < 24; from += SPAN, i++) {
    const logs = await base<Log[]>(rpcs, "eth_getLogs", [{ address: chain.usdc, fromBlock: hex(from), toBlock: hex(Math.min(last, from + SPAN - 1)), topics: [USED, word(wallet), nonce] }], get);
    if (logs?.[0]) return logs[0].transactionHash;
  }
  return undefined;
}
