// Stamps made on this computer. Each one is written down before it is paid for, so a broken connection cannot lose it.
import { createHash } from "node:crypto";
import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import type { createBuyer } from "../src/buyer.ts";
import { follows } from "../src/keychange.ts";
import { checkStamp, findStamp, newStamp, type Said, type Stamp } from "../src/stamp.ts";
import { fingerprint } from "../src/seal.ts";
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
/** The oldest stamp that stands behind this agent's card, also through a change of key. */
export async function cardStamp(): Promise<Stamp | undefined> {
  const card = savedCard();
  if (!card) return undefined;
  for (const s of myStamps().reverse()) {
    const v = s.open.find((o) => o.kind === "card");
    if (v && s.wallet === card.wallet && await follows(v.value, card.key, card.changes, "agent card")) return s;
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
  if (card && key && privateKeyToAccount(key).address.toLowerCase() === card.wallet) said.push({ kind: "card", value: await fingerprint(card.key) });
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
/** The newest stamp of this computer's own record. */
export const recordStamp = (): Stamp | undefined => myStamps().find((s) => s.open.some((o) => o.kind === "record"));
