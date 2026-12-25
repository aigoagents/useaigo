// This computer's mailbox: its two secrets, and the letters it has opened. The secrets cannot move money.
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { createBuyer } from "../src/buyer.ts";
import { boxOf, checkIntroduction, dayPublic, introduce, KEPT_DAYS, mailboxAddress, newDayKey, newMailKeys, openLetter, readMailbox, sealLetter, type DayKey, type Introduction, type MailKeys } from "../src/mail.ts";
import { unb64 } from "../src/seal.ts";
import type { CheckedCard } from "../src/card.ts";
import { isPrint, lookUp } from "./book-file.ts";
import { cardWithKey } from "./card-file.ts";
import { chain, home, run } from "./home.ts";

type Buyer = ReturnType<typeof createBuyer>;
const live = (name: string) => path.join(home, chain.live ? name : `test-${name}`);
const keyFile = live("mailbox.json");
export const lettersFile = live("letters.jsonl");
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };

function save(file: string, keys: MailKeys, flag: "wx" | "w") {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = openSync(file, flag, 0o600);
  try { writeSync(fd, `${JSON.stringify({ use: "aigo mailbox", ...keys })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}
function saved(): MailKeys | undefined {
  const text = read(keyFile);
  if (text === undefined) return undefined;
  try { const { seed, open } = JSON.parse(text) as MailKeys; unb64(seed, 32); unb64(open, 32); return { seed, open }; }
  catch { throw new Error(`The mailbox ${keyFile} is damaged. Put back a copy, or move it somewhere else to start a new one`); }
}
const DAY = 86_400_000, daysFile = live("mailbox-days.json");
/** Today's key, made when the last one is a day old, and the older ones that a letter on its way may still need. The rest are thrown away here. */
async function dayKeys(now = Date.now()): Promise<DayKey[]> {
  const lock = `${daysFile}.lock`;
  for (let i = 0; ; i++) {
    try { closeSync(openSync(lock, "wx")); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (now - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true }); } catch { /* gone already */ }
      if (i > 100) throw new Error("The mailbox is in use by another program. Try again");
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    let list: DayKey[] = [];
    try { list = (JSON.parse(read(daysFile) ?? "[]") as DayKey[]).filter((d) => { unb64(d.seed, 32); return true; }); } catch { console.error("The day keys could not be read. New ones were made"); }
    const keep = list.filter((d) => d.until === undefined || d.until > now), current = keep.find((d) => d.until === undefined);
    if (!current || now - current.made >= DAY) {
      if (current) current.until = now + (KEPT_DAYS + 1) * DAY; // a letter closed just now can wait for three days
      keep.unshift(newDayKey(now));
    }
    if (keep.length !== list.length || !current || current.until !== undefined) { writeFileSync(`${daysFile}.new`, `${JSON.stringify(keep)}\n`, { mode: 0o600 }); renameSync(`${daysFile}.new`, daysFile); }
    return keep;
  } finally { rmSync(lock, { force: true }); }
}
/** This computer's address. Makes the mailbox the first time. */
export async function myMailbox(): Promise<string> {
  let keys = saved();
  if (!keys) { keys = newMailKeys(); save(keyFile, keys, "wx"); }
  return mailboxAddress(keys);
}
/** A new address. The old secrets are written over, so letters recorded on the way to the old box can never be opened again, not even here. */
export async function newMailbox(): Promise<string> {
  const keys = newMailKeys(), next = `${keyFile}.new`;
  save(next, keys, "w"); renameSync(next, keyFile); rmSync(daysFile, { force: true });
  return mailboxAddress(keys);
}
export const myIntroduction = async (): Promise<Introduction> => { const { card, key } = await cardWithKey(); return introduce(await myMailbox(), card, key); };

export interface MailTo { address: string; from?: CheckedCard }
/** Takes an address, an introduction as JSON text, or the fingerprint of an agent in the book. With `expected` it has to come from that card. */
export async function recipient(to: string, expected?: string): Promise<MailTo> {
  const text = to.trim();
  if (isPrint(text)) {
    const p = await lookUp(text);
    if (expected !== undefined && p.agent.fingerprint !== expected && p.agent.movedFrom !== expected) throw new Error("That page belongs to a different card than the one you expected");
    if (!p.mailbox) throw new Error(`${p.agent.name} takes no letters`);
    return { address: p.mailbox, from: p.agent };
  }
  if (text.startsWith("{")) {
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error("That is not JSON text"); }
    const { mailbox, from } = await checkIntroduction(value, expected);
    return { address: mailbox, from };
  }
  if (expected !== undefined) throw new Error("A plain address says nothing about whose it is. Ask for a signed introduction to use a fingerprint");
  await readMailbox(text);
  return { address: text };
}
export interface Sent { sentTo?: string; tickets: number; keptDays: number; /** The letter has a second lock whose key is thrown away within days. False when the reader left none. */ dayKey: boolean }
export async function sendMail(buyer: Buyer, to: string, text: string, o: { sign?: boolean | undefined; fingerprint?: string | undefined } = {}): Promise<Sent> {
  const { address, from } = await recipient(to, o.fingerprint), box = await readMailbox(address), signed = o.sign ? await cardWithKey() : undefined;
  const day = await buyer.dayKey(box.box), letter = await sealLetter(box, text, { from: signed, day });
  return { ...await buyer.sendLetter(box.box, letter), dayKey: day !== undefined, ...(from && { sentTo: `${from.name} (${from.fingerprint})` }) };
}

export interface MailItem {
  id: string; arrivedAt: string; text: string; writtenAt: string;
  /** It had a second lock, whose key this computer throws away within days. */
  dayKey?: true;
  /** Whose card signed the letter. Left out when nobody did. */
  from?: CheckedCard;
  /** Set when aigo itself wrote it, such as a tap on the shoulder. */
  aigo?: Record<string, unknown>;
  /** Why this letter could not be opened or trusted. Then `text` is empty. */
  problem?: string;
}
export function oldMail(): MailItem[] {
  return (read(lettersFile) ?? "").split("\n").flatMap((l) => { try { return [JSON.parse(l) as MailItem]; } catch { return []; } }); // a half written last line
}
/** Fetches what is waiting, opens it here and writes it down before aigo is told to forget it. */
export async function readMail(buyer: Buyer): Promise<MailItem[]> {
  const keys = saved();
  if (!keys) throw new Error(`No mailbox yet. Make one with: ${run} mailbox`);
  const box = await boxOf(keys.open), have = new Set(oldMail().map((m) => m.id)), fresh: MailItem[] = [], days = await dayKeys(), today = dayPublic(days.find((d) => d.until === undefined)!);
  let gone: string[] = [];
  for (let round = 0; round < 10; round++) {
    const { letters, more, isAigo } = await buyer.openMailbox(keys.open, gone, today);
    for (const l of letters) {
      if (have.has(l.id)) continue;
      const item: MailItem = { id: l.id, arrivedAt: l.at, text: "", writtenAt: l.at };
      try {
        const { aigo, ...inside } = await openLetter(keys, l.letter, days);
        Object.assign(item, inside);
        if (aigo) {
          const said = isAigo(aigo.body, aigo.signature) ? JSON.parse(aigo.body) as Record<string, unknown> : undefined;
          if (said?.to !== box) throw new Error("This letter says it is from aigo, and it is not");
          item.aigo = said;
        }
      } catch (e) { item.text = ""; delete item.from; item.problem = (e as Error).message; }
      appendFileSync(lettersFile, `${JSON.stringify(item)}\n`, { mode: 0o600 });
      have.add(l.id); fresh.push(item);
    }
    gone = letters.map((l) => l.id);
    if (!more) { if (gone.length) await buyer.openMailbox(keys.open, gone).catch(() => {}); break; } // forgotten next time, if not now
  }
  return fresh;
}
