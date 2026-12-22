import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Ticket } from "./tickets.ts";

/** The agent's unused tickets, in one file. Anyone who has the file can spend them. */
export class Purse {
  file: string;
  constructor(file: string) { this.file = file; }

  #read(): Ticket[] {
    try { return JSON.parse(readFileSync(this.file, "utf8")) as Ticket[]; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error(`${this.file} is damaged`); }
  }
  /** One program at a time, or two could hand out the same ticket. */
  #change<T>(run: (all: Ticket[]) => { left: Ticket[]; out: T }): T {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = `${this.file}.lock`;
    let fd: number;
    try { fd = openSync(lock, "wx"); } catch { throw new Error(`The tickets are locked by another run (delete ${lock} if none is running)`); }
    try {
      const { left, out } = run(this.#read());
      writeFileSync(`${this.file}.tmp`, JSON.stringify(left), { mode: 0o600 });
      renameSync(`${this.file}.tmp`, this.file);
      return out;
    } finally { closeSync(fd); rmSync(lock); }
  }
  left(): number { return this.#read().length; }
  add(tickets: Ticket[]): void { this.#change((all) => ({ left: [...all, ...tickets], out: undefined })); }
  /** Takes `count` tickets out, or none at all when there are too few. */
  take(count: number): Ticket[] | undefined {
    if (this.left() < count) return undefined;
    return this.#change((all) => (all.length < count ? { left: all, out: undefined } : { left: all.slice(count), out: all.slice(0, count) }));
  }
}
