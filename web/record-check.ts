// The lines of Guard's record: how one is signed, and how anyone checks them. Works in Node and in a browser.
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128f as slh } from "@noble/post-quantum/slh-dsa.js";
import { recoverMessageAddress, recoverTypedDataAddress, sha256, stringToBytes, type LocalAccount, type TypedDataDefinition } from "viem";
import { b64, fingerprint, unb64 } from "../src/seal.ts";

/** In a session's first line. `key` signs the session's lines, `approval` is the owner's long-lived record key vouching for it. */
export interface Quantum { algorithm: "ML-DSA-65"; key: string; recordKey: string; approval: string; /** Since 1.5: the same chain of trust once more, on hashes instead of lattices. */ second?: SecondQuantum }
/** `key` closes this session's lines, `approval` is the record key's own second key vouching for it, and `keySignature` ties that one to the record key. */
export interface SecondQuantum { algorithm: "SLH-DSA-SHA2-128f"; key: string; recordKey: string; keySignature: string; approval: string }
export interface Entry { n: number; at: string; type: string; data: Record<string, unknown>; prev: string; by: string; hash: string; sig: string; pqSig?: string }
/** A line the owner closed before sharing. Its text is gone, its hash and signatures stay, so the lines around it still fit. */
export interface Closed { n: number; hidden: true; by: string; hash: string; sig: string; pqSig?: string }
export const FIRST = "0".repeat(64);
export const hashOf = (body: object) => sha256(stringToBytes(JSON.stringify(body))).slice(2);

/* ---------- the second signature: ML-DSA-65 (FIPS 204) ---------- */

// Each use has its own context, so a signature made for one can never pass as the other.
const LINE = { context: stringToBytes("aigo record line v1") }, SESSION = { context: stringToBytes("aigo record session v1") };
const sessionText = (owner: string, by: string, key: string) => stringToBytes(JSON.stringify({ owner: owner.toLowerCase(), session: by.toLowerCase(), key }));
const holds = (sig: unknown, text: Uint8Array, key: string, use: { context: Uint8Array }) => { try { return dsa.verify(unb64(sig, 3309), text, unb64(key, 1952), use); } catch { return false; } };

// SLH-DSA signatures are 17 KB, so not every line gets one. A "seal" line signs the hash of the line before it, and that hash stands for every line above.
const SECOND = { context: stringToBytes("aigo record second key v1") }, SESSION2 = { context: stringToBytes("aigo record session v1 second") }, SEAL = { context: stringToBytes("aigo record seal v1") };
const sealText = (lines: number, hash: string) => stringToBytes(JSON.stringify([lines, hash]));
const holds2 = (sig: unknown, text: Uint8Array, key: string, use: { context: Uint8Array }) => { try { return slh.verify(unb64(sig, 17_088), text, unb64(key, 32), use); } catch { return false; } };
/** Named apart from the first key's fingerprint, so one can never be taken for the other. */
export const secondRecordPrint = (key: string) => sha256(new Uint8Array([...stringToBytes("aigo second record key v1\n"), ...unb64(key, 32)])).slice(2);

interface Pair { publicKey: Uint8Array; secretKey: Uint8Array }
export interface RecordKey extends Pair { /** Grown from the same seed, so there is still one file to keep. */ second: Pair }
export const recordKeyFrom = (seed: Uint8Array): RecordKey => {
  const part = (n: number) => sha256(new Uint8Array([...stringToBytes(`aigo second record key seed v1 ${n}\n`), ...seed]), "bytes");
  return { ...dsa.keygen(seed), second: slh.keygen(new Uint8Array([...part(1), ...part(2).slice(0, 16)])) };
};

/** One session's own post-quantum key. It stays in memory and goes when the session does, like the trading key next to it. */
export class QuantumSession {
  #secret: Uint8Array;
  #second: Uint8Array;
  readonly by: string;
  readonly start: Quantum;
  constructor(recordKey: RecordKey, owner: string, by: string) {
    const own = dsa.keygen(crypto.getRandomValues(new Uint8Array(32))), key = b64(own.publicKey);
    const other = slh.keygen(crypto.getRandomValues(new Uint8Array(48))), otherKey = b64(other.publicKey), { second } = recordKey;
    this.#secret = own.secretKey; this.#second = other.secretKey; this.by = by;
    this.start = {
      algorithm: "ML-DSA-65", key, recordKey: b64(recordKey.publicKey), approval: b64(dsa.sign(sessionText(owner, by, key), recordKey.secretKey, SESSION)),
      second: { algorithm: "SLH-DSA-SHA2-128f", key: otherKey, recordKey: b64(second.publicKey), keySignature: b64(dsa.sign(second.publicKey, recordKey.secretKey, SECOND)), approval: b64(slh.sign(sessionText(owner, by, otherKey), second.secretKey, SESSION2)) },
    };
  }
  /** What goes into a seal line: a second signature under everything written so far. */
  seal(lines: number, hash: string) { return { lines, hash, signature: b64(slh.sign(sealText(lines, hash), this.#second, SEAL)) }; }
  sign(hash: string): string { return b64(dsa.sign(stringToBytes(hash), this.#secret, LINE)); }
}

/** Both signatures cover the line's hash, and through `prev` every line before it. */
export async function signLine(body: Omit<Entry, "hash" | "sig" | "pqSig">, key: LocalAccount, quantum?: QuantumSession): Promise<Entry> {
  const hash = hashOf(body);
  return { ...body, hash, sig: await key.signMessage({ message: hash }), ...(quantum ? { pqSig: quantum.sign(hash) } : {}) };
}

/* ---------- the check ---------- */

export interface Checked {
  entries: number;
  /** Lines that carry the post-quantum signature as well. Records from before version 0.4 have none. */
  quantum: number;
  /** `recordKey` is the fingerprint of the owner's record key, if the session has one. */
  /** Lines the owner closed before sharing. */
  hidden: number;
  /** Lines from the first on that a good seal covers, so they are signed with SLH-DSA too. */
  sealed: number;
  /** `second` is the fingerprint of the record key's own second key. */
  sessions: { owner: string; key: string; at: string; recordKey?: string; second?: string }[];
  /** Hash of the last good line. A stamp on Base names it, so that lines cut from the end are noticed too. */
  last: string;
  problem?: string;
}

/**
 * Checks a record without trusting whoever kept it. Returns what is wrong, or nothing.
 * With `expected`, a record key fingerprint that came from the owner some other way, every session has to be vouched for by that key.
 * Without it, someone with a quantum computer could write a whole new record under a record key of their own.
 */
export async function checkRecord(text: string, expected?: string): Promise<Checked> {
  const sessions: Checked["sessions"] = [];
  let prev = FIRST, n = 0, quantum = 0, hidden = 0, sealed = 0, current: string | undefined, closer: string | undefined;
  for (const line of text.split("\n").filter((l) => l.trim())) {
    const bad = (problem: string) => ({ entries: n, quantum, hidden, sealed, sessions, last: prev, problem: `Line ${n + 1}: ${problem}` });
    let e: Entry;
    try { e = JSON.parse(line) as Entry; if (!e || typeof e !== "object") throw new Error("shape"); } catch { return bad("it is not readable"); }
    if ((e as unknown as Closed).hidden === true) {
      const c = e as unknown as Closed;
      if (c.n !== n + 1) return bad("a line before it is missing or was moved");
      if (typeof c.hash !== "string" || !/^[0-9a-f]{64}$/.test(c.hash) || !sessions.length || sessions.at(-1)!.key !== c.by) return bad("it is closed, and does not belong to the session around it");
      const signer = await recoverMessageAddress({ message: c.hash, signature: c.sig as `0x${string}` }).catch(() => "");
      if (signer !== c.by) return bad("the signature is not from the key it names");
      if (current === undefined ? c.pqSig !== undefined : !holds(c.pqSig, stringToBytes(c.hash), current, LINE)) return bad("its post-quantum signature is missing or wrong");
      if (current !== undefined) quantum++;
      hidden++; prev = c.hash; n++;
      continue;
    }
    const { hash, sig, pqSig, ...body } = e;
    if (hashOf(body) !== hash) return bad("its text was changed after it was written");
    if (e.prev !== prev || e.n !== n + 1) return bad("a line before it is missing or was moved");
    try {
      if (await recoverMessageAddress({ message: hash, signature: sig as `0x${string}` }) !== e.by) return bad("the signature is not from the key it names");
      if (e.type === "start") {
        const { owner, approval, quantum: q } = e.data as { owner: string; approval: { typedData: TypedDataDefinition; signature: `0x${string}` }; quantum?: Quantum };
        const signer = await recoverTypedDataAddress({ ...approval.typedData, signature: approval.signature });
        const named = (approval.typedData.message as { agentAddress?: string }).agentAddress;
        if (signer.toLowerCase() !== owner.toLowerCase() || named?.toLowerCase() !== e.by.toLowerCase()) return bad("the owner's wallet did not approve this session's key");
        if (q !== undefined && (q.algorithm !== "ML-DSA-65" || !holds(q.approval, sessionText(owner, e.by, q.key), q.recordKey, SESSION))) return bad("the record key did not approve this session's post-quantum key");
        const recordKey = q && await fingerprint(q.recordKey), s = q?.second;
        if (s !== undefined && (s.algorithm !== "SLH-DSA-SHA2-128f" || !holds(s.keySignature, unb64(s.recordKey, 32), q!.recordKey, SECOND) || !holds2(s.approval, sessionText(owner, e.by, s.key), s.recordKey, SESSION2))) return bad("the record key's second key did not approve this session");
        const second = s && secondRecordPrint(s.recordKey);
        if (expected !== undefined && recordKey !== expected && second !== expected) return bad(recordKey ? "the session belongs to a different record key" : "the session has no record key, so its post-quantum signatures are missing");
        current = q?.key; closer = s?.key;
        sessions.push({ owner, key: e.by, at: e.at, ...(recordKey ? { recordKey } : {}), ...(second ? { second } : {}) });
      } else if (sessions.at(-1)?.key !== e.by) return bad("it is signed by a key no session started with");
      if (e.type === "seal") {
        const v = e.data as { lines?: unknown; hash?: unknown; signature?: unknown };
        if (closer === undefined || v.lines !== n || v.hash !== prev || !holds2(v.signature, sealText(n, prev), closer, SEAL)) return bad("it should seal the lines before it, and does not");
        sealed = n;
      }
    } catch { return bad("a signature is not readable"); }
    // The first line says whether a session has the second signature, and that line is signed, so it cannot be left out quietly.
    if (current === undefined ? pqSig !== undefined : !holds(pqSig, stringToBytes(hash), current, LINE)) return bad(current === undefined ? "it has a post-quantum signature that no key belongs to" : "its post-quantum signature is missing or wrong");
    if (current !== undefined) quantum++;
    prev = hash; n++;
  }
  return { entries: n, quantum, hidden, sealed, sessions, last: prev };
}

/** Kinds of line the owner may close. The first line of a session stays open: without it nobody could check the rest. */
export const CLOSABLE = ["rules", "pause", "resume", "stop", "declined", "refused", "proposal", "close asked", "send", "result"] as const;
/** A copy with some kinds of line closed. The reader still sees how many lines there are, and that each one was signed. */
export function closeLines(text: string, kinds: readonly string[]): { text: string; closed: number } {
  const unknown = kinds.filter((k) => !(CLOSABLE as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`Cannot hide "${unknown[0]}". Choose from: ${CLOSABLE.join(", ")}`);
  let closed = 0;
  const lines = text.split("\n").filter((l) => l.trim()).map((l) => {
    const e = JSON.parse(l) as Entry;
    if (!kinds.includes(e.type)) return l;
    closed++;
    return JSON.stringify({ n: e.n, hidden: true, by: e.by, hash: e.hash, sig: e.sig, ...(e.pqSig !== undefined && { pqSig: e.pqSig }) } satisfies Closed);
  });
  return { text: `${lines.join("\n")}\n`, closed };
}
