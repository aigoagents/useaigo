import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { LocalAccount } from "viem";
import { b64, fingerprint, unb64 } from "../src/seal.ts";
import { checkRecord, FIRST, QuantumSession, recordKeyFrom, secondRecordPrint, signLine, type Checked, type Entry, type RecordKey } from "./record-check.ts";

function lines(file: string): string[] {
  try { return readFileSync(file, "utf8").split("\n").filter(Boolean); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}

/**
 * The owner's record key: post-quantum, made once and kept next to the record. It vouches for each session's own key,
 * so its fingerprint is what other people can recognise the record by. It cannot trade or move money.
 */
export function readRecordKey(file: string): RecordKey | undefined {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  try { return recordKeyFrom(unb64((JSON.parse(text) as { seed: string }).seed, 32)); }
  catch { throw new Error(`The record key ${file} is damaged. Put back a copy, or move it somewhere else to start with a new key`); }
}
function openRecordKey(file: string): RecordKey {
  const have = readRecordKey(file);
  if (have) return have;
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const fd = openSync(file, "wx", 0o600);   // never over an existing key
  try { writeSync(fd, `${JSON.stringify({ use: "aigo Guard record key", algorithm: "ML-DSA-65", seed: b64(seed) })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return recordKeyFrom(seed);
}
export const keyFileFor = (record: string) => path.join(path.dirname(record), "guard-record-key.json");
export const fingerprintOf = (key: RecordKey) => fingerprint(b64(key.publicKey));

/**
 * A record of every decision, one JSON line each. Each line holds the hash of the line before it and is signed
 * by the session's trading key and by a post-quantum key made for the session. Both only ever lived in memory, so once
 * Guard is closed nobody can add, change or reorder that session's lines without it showing, and breaking today's
 * wallet signatures would not be enough. Lines cut from the very end cannot be noticed.
 */
export class Recorder {
  #file: string;
  #n = 0;
  #prev = FIRST;
  #turn: Promise<unknown> = Promise.resolve();
  #recordKey: RecordKey;
  #quantum: QuantumSession | undefined;
  #key: LocalAccount | undefined;
  #open = false;
  #timer: NodeJS.Timeout | undefined;
  #quietMs: number;
  constructor(file: string, quietMs = 20_000) {
    this.#file = file; this.#quietMs = quietMs;
    this.#recordKey = openRecordKey(keyFileFor(file));
    const last = lines(file).at(-1);
    if (!last) return;
    try {
      const e = JSON.parse(last) as Entry;
      if (!Number.isInteger(e.n) || !/^[0-9a-f]{64}$/.test(e.hash)) throw new Error("shape");
      this.#n = e.n; this.#prev = e.hash;
    } catch { throw new Error(`The record ${file} is damaged. Move it somewhere else, then start Guard again`); }
  }
  async #write(key: LocalAccount, type: string, data: Record<string, unknown>): Promise<Entry> {
    if (type === "start") {
      const session = new QuantumSession(this.#recordKey, String(data.owner), key.address);
      this.#quantum = session; this.#key = key; data = { ...data, quantum: session.start };
    }
    const body = { n: this.#n + 1, at: new Date().toISOString(), type, data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>, prev: this.#prev, by: key.address };
    const entry = await signLine(body, key, this.#quantum?.by === key.address ? this.#quantum : undefined);
    const fd = openSync(this.#file, "a", 0o600);
    try { writeSync(fd, `${JSON.stringify(entry)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    this.#n = body.n; this.#prev = entry.hash;
    this.#open = type !== "seal" && this.#quantum?.by === key.address;
    return entry;
  }
  /** Written to disk before this returns. If it throws, the thing it describes must not happen. */
  add(key: LocalAccount, type: string, data: Record<string, unknown>): Promise<Entry> {
    clearTimeout(this.#timer);
    const next = this.#turn.then(() => this.#write(key, type, data));
    this.#turn = next.catch(() => {});
    if (type === "stop") {
      // The session's keys go now, so this is the last chance to sign with them.
      // The caller waits for the seal too: whoever opens this file next has to find it finished.
      const sealed = this.seal().catch(() => {}).then(() => { this.#quantum = undefined; this.#key = undefined; });
      this.#turn = sealed;
      return next.then(async (entry) => { await sealed; return entry; });
    } else if (type !== "seal") { this.#timer = setTimeout(() => void this.seal().catch(() => {}), this.#quietMs); this.#timer.unref(); }
    return next;
  }
  /** Signs everything so far a second time, with SLH-DSA. It happens when Guard has been quiet for a moment, so that no order waits for it. */
  seal(): Promise<void> {
    clearTimeout(this.#timer);
    const next = this.#turn.then(async () => {
      if (!this.#open || !this.#quantum || !this.#key) return;
      await this.#write(this.#key, "seal", this.#quantum.seal(this.#n, this.#prev));
    });
    this.#turn = next.catch(() => {});
    return next;
  }
  /** The fingerprint to hand to anyone who should be able to check this record. */
  fingerprint(): Promise<string> { return fingerprintOf(this.#recordKey); }
  /** The one of its second key. Either of them can be used to check. */
  secondFingerprint(): string { return secondRecordPrint(b64(this.#recordKey.second.publicKey)); }
}

export const verifyRecord = (file: string, expected?: string): Promise<Checked> => checkRecord(lines(file).join("\n"), expected);
