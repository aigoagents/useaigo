// Stamps made on this computer. Each one is written down before it is paid for, so a broken connection cannot lose it.
import { createHash } from "node:crypto";
import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import type { createBuyer } from "../src/buyer.ts";
import { follows } from "../src/keychange.ts";
import { checkStamp, findStamp, newStamp, type Said, type Stamp } from "../src/stamp.ts";
import { fingerprint } from "../src/seal.ts";
import { secondPrint } from "../src/card.ts";
import { savedCard } from "./card-file.ts";
import { chain, home, readKey, run } from "./home.ts";
import { checkRecord } from "./record-check.ts";

type Buyer = ReturnType<typeof createBuyer>;
interface Kept { made: number; stamp: Stamp }
export const stampsFile = path.join(home, chain.live ? "stamps.json" : "test-stamps.json");
export const recordFile = path.join(home, "guard-record.jsonl");
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };

function all(): Kept[] {
  const text = read(stampsFile);
  if (text === undefined) return [];
  try { return JSON.parse(text) as Kept[]; } catch { throw new Error(`${stampsFile} is damaged. Move it somewhere else, then try again`); }
}
function save(list: Kept[]) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = openSync(`${stampsFile}.new`, "w", 0o600);
  try { writeSync(fd, `${JSON.stringify(list, null, 1)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(`${stampsFile}.new`, stampsFile);
}
/** Stamps whose payment is known, newest first. */
export const myStamps = (): Stamp[] => all().filter((k) => k.stamp.transaction).map((k) => k.stamp).reverse();
/** The oldest stamp that stands behind this agent's card, also through a change of key. One that names its second key too comes first. */
export async function cardStamp(): Promise<Stamp | undefined> {
  const card = savedCard();
  if (!card) return undefined;
  const other = card.second && await secondPrint(card.second.key), names = (s: Stamp) => s.open.some((o) => o.value === other), mine = myStamps().reverse();
  for (const s of [...mine.filter(names), ...mine.filter((s) => !names(s))]) {
    const v = s.open.find((o) => o.kind === "card");
    if (v && s.wallet === card.wallet && await follows(v.value, card.key, card.changes, "agent card")) return s;
  }
  return undefined;
}
/** The newest stamp of this kind, opened for that alone. The card takes its second key along, and a file goes without either. */
export async function shareStamp(kind: Said["kind"]): Promise<Stamp | undefined> {
  const own = savedCard()?.second, other = own && await secondPrint(own.key);
  for (const s of myStamps()) {
    const named = s.open.filter((o) => o.kind === kind && o.value !== other).slice(-1); // the owner's file is always the last one
    if (named.length) return { ...s, open: kind === "card" ? [...named, ...s.open.filter((o) => o.value === other)] : named };
  }
  return undefined;
}
/** Settles what became of stamps that were on their way when something broke. Throws rather than guess, because a guess could pay twice. */
async function settleOld(): Promise<Stamp[]> {
  const list = all(), found: Stamp[] = [];
  for (const k of list) if (!k.stamp.transaction) {
    const transaction = await findStamp(k.stamp, chain, k.made);
    if (transaction) { k.stamp.transaction = transaction; found.push(k.stamp); }
    else if (Date.now() - k.made < 300_000) throw new Error("The last stamp may still be on its way. Try again in five minutes");
  }
  const rest = list.filter((k) => k.stamp.transaction); // a payment nobody sent within a minute can never be sent any more
  if (list.length !== rest.length || found.length) save(rest);
  return found;
}
export async function hashFile(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const part of createReadStream(file)) h.update(part as Buffer);
  return h.digest("hex");
}
/** The card and Guard's record on this computer, if there are any, and a file if one is named. */
export async function thingsToStamp(file?: string, given?: string): Promise<Said[]> {
  const said: Said[] = [], card = savedCard(), key = readKey(given), text = read(recordFile);
  if (card && key && privateKeyToAccount(key).address.toLowerCase() === card.wallet) said.push({ kind: "card", value: await fingerprint(card.key) }, ...(card.second ? [{ kind: "file" as const, value: await secondPrint(card.second.key) }] : []));
  if (text?.trim()) {
    const r = await checkRecord(text);
    if (r.problem) throw new Error(`Guard's record cannot be trusted, so it is not stamped. ${r.problem}`);
    said.push({ kind: "record", value: `${r.entries}:${r.last}` });
  }
  if (file !== undefined) said.push({ kind: "file", value: await hashFile(file) });
  return said;
}
export interface Stamped { stamp: Stamp; paid: boolean }
export async function makeStamp(buyer: Buyer, given?: string, file?: string): Promise<Stamped> {
  const key = readKey(given);
  if (!key) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const said = await thingsToStamp(file, given);
  if (!said.length) throw new Error(`There is nothing to stamp yet. Make a card with: ${run} card --name "My agent", or name a file with --file`);
  const same = (s: Stamp) => s.open.length === said.length && said.every((v) => s.open.some((o) => o.kind === v.kind && o.value === v.value));
  const old = [...await settleOld(), ...myStamps()].find(same);
  if (old) return { stamp: old, paid: false };
  const { stamp, nonce } = await newStamp(chain, privateKeyToAccount(key).address, said), kept: Kept = { made: Date.now(), stamp };
  save([...all(), kept]);
  try { stamp.transaction = await buyer.stamp(nonce); }
  catch (e) {
    // Refused before anything was signed: nothing can be on its way.
    if (/^(Failed to create payment payload|Payment refused|.*Payment refused: )/.test((e as Error).message)) save(all().filter((k) => k.made !== kept.made));
    throw e;
  }
  save([...all().filter((k) => k.made !== kept.made), kept]);
  return { stamp, paid: true };
}
/** What a stamp says about a record: the line it names has to be there, unchanged. Throws when lines were cut or rewritten. */
export async function recordAgainst(text: string, stamp: unknown): Promise<{ lines: number; stampedAt: string }> {
  const s = await checkStamp(stamp, chain), v = s.said.find((x) => x.kind === "record");
  if (!v) throw new Error("This stamp says nothing about a record");
  const [count, hash] = v.value.split(":") as [string, string], lines = text.split("\n").filter((l) => l.trim()), line = lines[Number(count) - 1];
  if (line === undefined) throw new Error(`The record had ${count} lines on ${s.stampedAt.slice(0, 10)} and now has ${lines.length}. Lines were cut from the end`);
  if ((JSON.parse(line) as { hash?: string }).hash !== hash) throw new Error(`Line ${count} is not the one that was stamped on ${s.stampedAt.slice(0, 10)}. This is another record`);
  return { lines: Number(count), stampedAt: s.stampedAt };
}
/** Stamps Guard's record again and again while Guard runs, never more often than the owner said, and only when lines were added. */
export class RecordStamper {
  readonly #every: number; readonly #stamp: () => Promise<Stamped>; readonly #record: () => number; readonly #last: () => number | undefined; readonly #say: (text: string) => void; readonly #now: () => number;
  #tried = -Infinity; #busy = false; #lines: number | undefined; #trouble: string | undefined;
  /** `lines` counts the record now, `last` says when it was last stamped. */
  constructor(o: { hours: number; stamp: () => Promise<Stamped>; lines: () => number; last: () => number | undefined; say?: (text: string) => void; now?: () => number }) {
    if (!Number.isFinite(o.hours) || o.hours < 1 || o.hours > 720) throw new Error("--stamp takes the hours between two stamps, 1 to 720");
    this.#every = o.hours * 3_600_000; this.#stamp = o.stamp; this.#record = o.lines; this.#last = o.last; this.#say = o.say ?? (() => {}); this.#now = o.now ?? Date.now;
  }
  /** For the owner's page. */
  get text(): string {
    const last = this.#last(), every = this.#every / 3_600_000;
    return `Guard stamps your record on ${chain.name} every ${every === 1 ? "hour" : `${every} hours`} while it is open, when there is something new. ${this.#trouble ? `The last try did not work: ${this.#trouble}` : last ? `Last stamp: ${new Date(last).toISOString().slice(0, 16).replace("T", " ")} UTC` : "No stamp yet"}.`;
  }
  /** Call it often. It pays at most once per stretch, and after a refusal it waits an hour. */
  async look(): Promise<void> {
    const now = this.#now(), last = this.#last(), lines = this.#record();
    if (this.#busy || !lines || lines === this.#lines || (last !== undefined && now - last < this.#every) || now - this.#tried < Math.min(3_600_000, this.#every)) return;
    this.#busy = true; this.#tried = now;
    try {
      const { paid, stamp } = await this.#stamp();
      this.#lines = lines; this.#trouble = undefined;
      if (paid) this.#say(`Your record was stamped on ${chain.name}: ${chain.explorer}/tx/${stamp.transaction}`);
    } catch (e) { this.#trouble = (e as Error).message; this.#say(`Your record was not stamped. ${this.#trouble}`); }
    finally { this.#busy = false; }
  }
}
/** When this computer's record was last stamped, by this computer's clock. */
export const recordStampedAt = (): number | undefined => all().filter((k) => k.stamp.transaction && k.stamp.open.some((o) => o.kind === "record")).at(-1)?.made;
/** Seals say nothing new, so they are no reason to pay for another stamp. */
export const recordLines = (): number => (read(recordFile) ?? "").split("\n").filter((l) => l.trim() && !l.includes('"type":"seal"')).length;
/** The newest stamp of this computer's own record. */
export const recordStamp = (): Stamp | undefined => myStamps().find((s) => s.open.some((o) => o.kind === "record"));
