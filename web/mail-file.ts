// This computer's mailbox: its two secrets, and the letters it has opened. The secrets cannot move money.
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import type { createBuyer } from "../src/buyer.ts";
import { boxOf, checkIntroduction, dayPublic, introduce, KEPT_DAYS, keyName, mailboxAddress, newDayKey, newMailKeys, newOnceKey, ONCE_KEYS, openLetterWith, readMailbox, sealLetter, type DayKey, type Introduction, type MailKeys, type OnceKey } from "../src/mail.ts";
import { unb64 } from "../src/seal.ts";
import type { CheckedCard } from "../src/card.ts";
import { isPrint, lookUp } from "./book-file.ts";
import { cardWithKey } from "./card-file.ts";
import { takeStep, type Heard } from "./deal-file.ts";
import { chain, home, run } from "./home.ts";
import { Busy, readIf, replace, withLock } from "./lock.ts";

type Buyer = ReturnType<typeof createBuyer>;
const live = (name: string) => path.join(home, chain.live ? name : `test-${name}`);
const keyFile = live("mailbox.json");
export const lettersFile = live("letters.jsonl");

function save(file: string, keys: MailKeys, flag: "wx" | "w") {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = openSync(file, flag, 0o600);
  try { writeSync(fd, `${JSON.stringify({ use: "aigo mailbox", ...keys })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}
function saved(): MailKeys | undefined {
  const text = readIf(keyFile);
  if (text === undefined) return undefined;
  try { const { seed, open } = JSON.parse(text) as MailKeys; unb64(seed, 32); unb64(open, 32); return { seed, open }; }
  catch { throw new Error(`The mailbox ${keyFile} is damaged. Put back a copy, or move it somewhere else to start a new one`); }
}
const DAY = 86_400_000, daysFile = live("mailbox-days.json");
/** Today's key, made when the last one is a day old, and the older ones that a letter on its way may still need. The rest are thrown away here. */
async function dayKeys(now = Date.now()): Promise<DayKey[]> {
  return withLock(daysFile, () => {
    let list: DayKey[] = [];
    try { list = (JSON.parse(readIf(daysFile) ?? "[]") as DayKey[]).filter((d) => { unb64(d.seed, 32); return true; }); } catch { console.error("The day keys could not be read. New ones were made"); }
    const keep = list.filter((d) => d.until === undefined || d.until > now), current = keep.find((d) => d.until === undefined);
    if (!current || now - current.made >= DAY) {
      if (current) current.until = now + (KEPT_DAYS + 1) * DAY; // a letter closed just now can wait for three days
      keep.unshift(newDayKey(now));
    }
    if (keep.length !== list.length || !current || current.until !== undefined) replace(daysFile, `${JSON.stringify(keep)}\n`);
    return keep;
  });
}
const onceFile = live("mailbox-once.json"), MOST_OUT = 40;
/** Keys for one letter each. `until` is set once aigo has handed one out: the letter has to come before then, or never. */
function onceKeys(): OnceKey[] { try { return (JSON.parse(readIf(onceFile) ?? "[]") as OnceKey[]).filter((d) => { unb64(d.seed, 32); return true; }); } catch { console.error("The one-time keys could not be read. New ones are made"); return []; } }
/** Notes which keys were handed out, throws away the ones that were used or waited too long, and makes new ones for aigo to hand out. */
const tidyOnce = (left: string[], used: ReadonlySet<string>, now = Date.now()) => withLock(onceFile, async () => {
  const keep: OnceKey[] = [];
  let out = 0;
  for (const k of onceKeys()) {
    if (used.has(k.seed) || (k.until !== undefined && k.until <= now)) continue;
    if (!left.includes(await keyName(dayPublic(k)))) { k.until ??= now + (KEPT_DAYS + 1) * DAY; out++; }
    keep.push(k);
  }
  // Somebody who only collects keys gets no more after a while. Letters then use the day key.
  const fresh = Array.from({ length: Math.min(ONCE_KEYS - left.length, MOST_OUT - out) }, () => newOnceKey(now));
  replace(onceFile, `${JSON.stringify([...keep, ...fresh])}\n`);
  return fresh.map(dayPublic);
});
/** This computer's address. Makes the mailbox the first time. */
export async function myMailbox(): Promise<string> {
  let keys = saved();
  if (!keys) { keys = newMailKeys(); save(keyFile, keys, "wx"); }
  return mailboxAddress(keys);
}
/** A new address. The old secrets are written over, so letters recorded on the way to the old box can never be opened again, not even here. */
export async function newMailbox(): Promise<string> {
  const keys = newMailKeys(), next = `${keyFile}.new`;
  save(next, keys, "w"); renameSync(next, keyFile); rmSync(daysFile, { force: true }); rmSync(onceFile, { force: true });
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
export interface Sent { sentTo?: string; tickets: number; keptDays: number; /** The letter has a second lock whose key is thrown away within days. False when the reader left none. */ dayKey: boolean; /** That second lock was made for this letter alone, and goes the moment it is read. */ onceKey: boolean }
export async function sendMail(buyer: Buyer, to: string, text: string, o: { sign?: boolean | undefined; fingerprint?: string | undefined } = {}): Promise<Sent> {
  const { address, from } = await recipient(to, o.fingerprint), box = await readMailbox(address), signed = o.sign ? await cardWithKey() : undefined;
  const { day, once } = await buyer.locks(box.box), lock = once ?? day, letter = await sealLetter(box, text, { from: signed, day: lock });
  return { ...await buyer.sendLetter(box.box, letter), dayKey: lock !== undefined, onceKey: once !== undefined, ...(from && { sentTo: `${from.name} (${from.fingerprint})` }) };
}

export interface MailItem {
  id: string; arrivedAt: string; text: string; writtenAt: string;
  /** It had a second lock, whose key this computer throws away within days. */
  dayKey?: true;
  /** That second lock was made for this letter alone. Its key is gone already. */
  onceKey?: true;
  /** One step of a deal, checked and written down with the deals. */
  deal?: Heard;
  /** Whose card signed the letter. Left out when nobody did. */
  from?: CheckedCard;
  /** Set when aigo itself wrote it, such as a tap on the shoulder. */
  aigo?: Record<string, unknown>;
  /** Why this letter could not be opened or trusted. Then `text` is empty. */
  problem?: string;
}
export function oldMail(): MailItem[] {
  return (readIf(lettersFile) ?? "").split("\n").flatMap((l) => { try { return [JSON.parse(l) as MailItem]; } catch { return []; } }); // a half written last line
}
/** Fetches what is waiting, opens it here and writes it down before aigo is told to forget it. */
export async function readMail(buyer: Buyer): Promise<MailItem[]> {
  const keys = saved();
  if (!keys) throw new Error(`No mailbox yet. Make one with: ${run} mailbox`);
  const box = await boxOf(keys.open), have = new Set(oldMail().map((m) => m.id)), fresh: MailItem[] = [], days = await dayKeys(), today = dayPublic(days.find((d) => d.until === undefined)!), second = [...days, ...onceKeys()], used = new Set<string>();
  let left: string[] | undefined;
  let gone: string[] = [];
  for (let round = 0; round < 10; round++) {
    const { letters, more, isAigo, onceLeft } = await buyer.openMailbox(keys.open, gone, today);
    left = onceLeft;
    for (const l of letters) {
      if (have.has(l.id)) continue;
      const item: MailItem = { id: l.id, arrivedAt: l.at, text: "", writtenAt: l.at };
      try {
        const { letter: { aigo, deal, ...inside }, by } = await openLetterWith(keys, l.letter, second);
        if (by && "once" in by) used.add(by.seed);
        Object.assign(item, inside);
        if (deal !== undefined) { item.deal = await takeStep(deal, l.at); item.text = item.deal.says; }
        if (aigo) {
          const said = isAigo(aigo.body, aigo.signature) ? JSON.parse(aigo.body) as Record<string, unknown> : undefined;
          if (said?.to !== box) throw new Error("This letter says it is from aigo, and it is not");
          item.aigo = said;
        }
      } catch (e) {
        if (e instanceof Busy || (e as NodeJS.ErrnoException).code) throw e; // nothing wrong with the letter, so it stays at aigo for the next time
        item.text = ""; delete item.from; delete item.deal; item.problem = (e as Error).message;
      }
      appendFileSync(lettersFile, `${JSON.stringify(item)}\n`, { mode: 0o600 });
      have.add(l.id); fresh.push(item);
    }
    gone = letters.map((l) => l.id);
    if (!more) break;
  }
  // The letters are written down here, so their keys can go. What aigo is not told now, it is told next time.
  const bring = left && await tidyOnce(left, used);
  if (gone.length || bring?.length) await buyer.openMailbox(keys.open, gone, undefined, bring).catch(() => {});
  return fresh;
}
