import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import type { LocalAccount } from "viem";
import { checkRecord, FIRST, hashOf, type Checked, type Entry } from "./record-check.ts";

function lines(file: string): string[] {
  try { return readFileSync(file, "utf8").split("\n").filter(Boolean); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}

/**
 * A record of every decision, one JSON line each. Each line holds the hash of the line before it and is signed
 * by the session's trading key. That key only ever lived in memory, so once Guard is closed nobody can add,
 * change or reorder that session's lines without it showing. Lines cut from the very end cannot be noticed.
 */
export class Recorder {
  #file: string;
  #n = 0;
  #prev = FIRST;
  #turn: Promise<unknown> = Promise.resolve();
  constructor(file: string) {
    this.#file = file;
    const last = lines(file).at(-1);
    if (!last) return;
    try {
      const e = JSON.parse(last) as Entry;
      if (!Number.isInteger(e.n) || !/^[0-9a-f]{64}$/.test(e.hash)) throw new Error("shape");
      this.#n = e.n; this.#prev = e.hash;
    } catch { throw new Error(`The record ${file} is damaged. Move it somewhere else, then start Guard again`); }
  }
  /** Written to disk before this returns. If it throws, the thing it describes must not happen. */
  add(key: LocalAccount, type: string, data: Record<string, unknown>): Promise<Entry> {
    const run = async () => {
      const body = { n: this.#n + 1, at: new Date().toISOString(), type, data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>, prev: this.#prev, by: key.address };
      const hash = hashOf(body);
      const entry: Entry = { ...body, hash, sig: await key.signMessage({ message: hash }) };
      const fd = openSync(this.#file, "a", 0o600);
      try { writeSync(fd, `${JSON.stringify(entry)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      this.#n = body.n; this.#prev = hash;
      return entry;
    };
    const next = this.#turn.then(run);
    this.#turn = next.catch(() => {});
    return next;
  }
}

export const verifyRecord = (file: string): Promise<Checked> => checkRecord(lines(file).join("\n"));
