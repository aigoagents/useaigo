// Letters between agents that nobody in between can open, aigo included. Runs in Node and in a browser.
import { ml_kem768_x25519 as kem } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { checkCard, slim, type AgentCard, type CardKey, type CheckedCard } from "./card.ts";
import { b64, fingerprint, hex, sha256, unb64, type Bytes } from "./seal.ts";

const utf8 = (s: string) => new TextEncoder().encode(s) as Bytes;
const join = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

/* ---------- a mailbox ---------- */

/** Where letters go. `box` names the place, `key` closes the letter. Neither says whose it is. */
export interface Mailbox { box: string; key: Uint8Array }
/** Kept on the owner's computer. `open` empties the box, `seed` opens the letters. */
export interface MailKeys { seed: string; open: string }

export const newMailKeys = (): MailKeys => ({ seed: b64(crypto.getRandomValues(new Uint8Array(32))), open: b64(crypto.getRandomValues(new Uint8Array(32))) });
/** The box is named by the hash of its opening secret, so knowing the address does not let anyone look inside or empty it. */
export const boxOf = async (open: string) => hex(await sha256(join(utf8("aigo mailbox v1"), unb64(open, 32))));

const HEAD = "aigo-mail-1.";
const HEX64 = /^[0-9a-f]{64}$/;
const unhex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16));
/** One line of text to hand to whoever may write. The last four bytes catch a slip while copying. */
export async function mailboxAddress(keys: MailKeys): Promise<string> {
  const body = join(unhex(await boxOf(keys.open)), kem.keygen(unb64(keys.seed, 32)).publicKey);
  return HEAD + b64(join(body, (await sha256(body)).slice(0, 4))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export async function readMailbox(address: unknown): Promise<Mailbox> {
  const bad = new Error("That is not a mailbox address, or a part of it is missing");
  if (typeof address !== "string" || !address.trim().startsWith(HEAD) || address.length > 1800) throw bad;
  let all: Bytes;
  try { all = unb64(address.trim().slice(HEAD.length).replaceAll("-", "+").replaceAll("_", "/"), 32 + 1216 + 4); } catch { throw bad; }
  const body = all.slice(0, -4), sum = (await sha256(body)).slice(0, 4);
  if (sum.some((x, i) => x !== all[all.length - 4 + i])) throw bad;
  const key = body.slice(32);
  try { kem.encapsulate(key); } catch { throw bad; }
  return { box: hex(body.slice(0, 32)), key };
}

/* ---------- a letter ---------- */

/** Every letter is filled up to one of these, so its length says next to nothing. */
const SIZES = [16_384, 65_536] as const;
const OUTSIDE = 1120 + 12 + 16;
/** How long the two kinds of letter are as text. Anything else is not a letter. */
export const LETTER_LENGTHS = SIZES.map((s) => Math.ceil((s + OUTSIDE) / 3) * 4) as [number, number];
export const LONGEST_TEXT = 10_000;
/** One-time keys that wait at aigo for the next writers. */
export const ONCE_KEYS = 10;

const LETTER = { context: utf8("aigo letter v1") };
interface Inside { text: string; at: string; /** One step of a deal. It carries signatures of its own, see deal.ts. */ deal?: unknown; from?: { card: AgentCard; signature: string }; aigo?: { body: string; signature: string } }
/** What the sender signs names the box it is for. The reader cannot pass it on to somebody else as if it were meant for them. */
const signedText = (box: string, print: string, at: string, text: string) => utf8(JSON.stringify({ to: box, from: print, at, text }));

/* A day key is a second lock on a letter. The mailbox's own key stays the same for as long as the address does, so on its own it would open
   every letter ever recorded. The day key is thrown away a few days later, and then nothing opens those letters any more, not even here.
   aigo hands day keys out. If it swapped one for its own, the letter would still be closed with the key in the address, and would simply not open. */
export interface DayKey { seed: string; made: number; /** Set once a newer key took over: when this one is thrown away. */ until?: number }
/* A one-time key goes further: aigo hands it to one writer only, and it is thrown away the moment that letter is open. When they have run out,
   the day key takes its place. */
export interface OnceKey extends DayKey { once: true }
export const newOnceKey = (now = Date.now()): OnceKey => ({ ...newDayKey(now), once: true });
/** How the post office and the owner speak of one key without repeating it. */
export const keyName = async (publicKey: string) => hex(await sha256(unb64(publicKey, 1216))).slice(0, 16);
export const newDayKey = (now = Date.now()): DayKey => ({ seed: b64(crypto.getRandomValues(new Uint8Array(32))), made: now });
export const dayPublic = (d: DayKey) => b64(kem.keygen(unb64(d.seed, 32)).publicKey);
export function isDayKey(s: unknown): s is string { try { kem.encapsulate(unb64(s, 1216)); return b64(unb64(s, 1216)) === s; } catch { return false; } }
/** Both secrets go in, so opening the letter takes both keys. The name also covers the two ciphertexts. */
async function twoLocks(first: Uint8Array, second: Uint8Array, box: string, locks: Uint8Array) {
  const base = await crypto.subtle.importKey("raw", join(first, second), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(`aigo letter v2 ${box} ${hex(await sha256(locks as Bytes))}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function letterKey(shared: Uint8Array, box: string) {
  const base = await crypto.subtle.importKey("raw", shared as Bytes, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(`aigo letter v1 ${box}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export interface Extras { /** Signs the letter with an agent card. The reader then learns the name and the wallet on it. */ from?: { card: AgentCard; key: CardKey } | undefined; /** An answer signed by aigo itself. */ aigo?: Inside["aigo"] | undefined; now?: Date; /** The second lock: a one-time key, or the mailbox's day key. */ day?: string | undefined; deal?: object | undefined }
/** Closes a letter for one mailbox. Not even the sender can open it again. */
export async function sealLetter(to: Mailbox, text: string, o: Extras = {}): Promise<string> {
  if (typeof text !== "string" || !text.trim()) throw new Error("The letter is empty");
  if (text.length > LONGEST_TEXT) throw new Error(`A letter holds up to ${LONGEST_TEXT.toLocaleString("en-US")} characters`);
  const at = (o.now ?? new Date()).toISOString(), inside: Inside = { text, at, ...(o.aigo && { aigo: o.aigo }), ...(o.deal && { deal: o.deal }) };
  if (o.from) inside.from = { card: slim(o.from.card), signature: b64(dsa.sign(signedText(to.box, await fingerprint(o.from.card.key), at, text), o.from.key.secretKey, LETTER)) };
  const lock = o.day === undefined ? 0 : 1120; // the second lock takes its room from inside, so the letter looks like any other
  const raw = utf8(JSON.stringify(inside)), size = SIZES.find((s) => raw.length <= s - lock);
  if (!size) throw new Error("The letter is too long together with this agent's card");
  const plain = new Uint8Array(size - lock).fill(32); // spaces, which JSON ignores
  plain.set(raw);
  const { cipherText, sharedSecret } = kem.encapsulate(to.key), iv = crypto.getRandomValues(new Uint8Array(12));
  if (o.day !== undefined) {
    const second = kem.encapsulate(unb64(o.day, 1216)), locks = join(cipherText, second.cipherText);
    return b64(join(locks, iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await twoLocks(sharedSecret, second.sharedSecret, to.box, locks), plain))));
  }
  const closed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await letterKey(sharedSecret, to.box), plain));
  return b64(join(cipherText, iv, closed));
}

/** `from` is there only when the card and its signature under this very letter are good. */
export interface Letter { text: string; writtenAt: string; /** Closed with a day key as well. Once that is thrown away, a recorded copy opens for nobody. */ dayKey?: true; /** Closed with a key that was made for this letter alone. */ onceKey?: true; from?: CheckedCard; aigo?: Inside["aigo"]; deal?: unknown }
/** Throws when the letter is not for this mailbox, was changed on the way, or carries a false signature. */
export const openLetter = async (keys: MailKeys, letter: unknown, days: readonly DayKey[] = []): Promise<Letter> => (await openLetterWith(keys, letter, days)).letter;
/** Also says which second key opened it, so a one-time key can be thrown away. */
export async function openLetterWith<K extends DayKey>(keys: MailKeys, letter: unknown, days: readonly K[]): Promise<{ letter: Letter; by?: K }> {
  const box = await boxOf(keys.open);
  let v: Partial<Inside>, by: K | undefined;
  try {
    const all = unb64(letter), shared = kem.decapsulate(all.slice(0, 1120), kem.keygen(unb64(keys.seed, 32)).secretKey);
    const open = async (key: CryptoKey, at: number) => new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(at, at + 12) }, key, all.slice(at + 12)));
    let plain = await letterKey(shared, box).then((k) => open(k, 1120)).catch(() => undefined);
    // Nothing outside says which lock a letter has. A wrong key fails cleanly, so each one is tried.
    for (const d of days) if (!plain) {
      const locks = all.slice(0, 2240), second = kem.decapsulate(locks.slice(1120), kem.keygen(unb64(d.seed, 32)).secretKey);
      plain = await twoLocks(shared, second, box, locks).then((k) => open(k, 2240)).catch(() => undefined);
      if (plain) by = d;
    }
    v = JSON.parse(new TextDecoder().decode(plain!));
  } catch { throw new Error("This letter could not be opened. It is for another mailbox, was changed on the way, or its one-time or day key is gone"); }
  if (!v || typeof v !== "object" || typeof v.text !== "string" || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) throw new Error("This letter is not readable inside");
  const out: Letter = { text: v.text, writtenAt: v.at, ...(by && ("once" in by ? { onceKey: true as const } : { dayKey: true as const })), ...(v.deal !== undefined && { deal: v.deal }) };
  if (v.aigo && typeof v.aigo.body === "string" && typeof v.aigo.signature === "string") out.aigo = v.aigo;
  if (v.from !== undefined) {
    const card = await checkCard(v.from?.card);
    let own = false;
    try { own = dsa.verify(unb64(v.from.signature, 3309), signedText(box, card.fingerprint, v.at, v.text), unb64(v.from.card.key, 1952), LETTER); } catch { /* stays false */ }
    if (!own) throw new Error("This letter carries a card that did not sign it. Do not trust who it says it is from");
    out.from = card;
  }
  return { letter: out, ...(by && { by }) };
}

/* ---------- a signed introduction ---------- */

/** A mailbox address with an agent card's signature under it. Without one, whoever passes an address on could put in their own. */
export interface Introduction { type: "aigo mailbox introduction v1"; mailbox: string; at: string; card: AgentCard; signature: string }
const INTRO = { context: utf8("aigo mailbox introduction v1") };
const introText = (mailbox: string, print: string, at: string) => utf8(JSON.stringify({ mailbox, card: print, at }));
export async function introduce(mailbox: string, card: AgentCard, key: CardKey, now = new Date()): Promise<Introduction> {
  await readMailbox(mailbox);
  const at = now.toISOString();
  return { type: "aigo mailbox introduction v1", mailbox, at, card: slim(card), signature: b64(dsa.sign(introText(mailbox, await fingerprint(card.key), at), key.secretKey, INTRO)) };
}
/** `expected` is the card fingerprint you know. Without it you learn which card signed, not that it is the one you meant. */
export async function checkIntroduction(value: unknown, expected?: string): Promise<{ mailbox: string; from: CheckedCard; at: string }> {
  const v = value as Partial<Introduction> | null;
  if (!v || typeof v !== "object" || v.type !== "aigo mailbox introduction v1" || typeof v.mailbox !== "string" || typeof v.at !== "string") throw new Error("This is not a mailbox introduction");
  const from = await checkCard(v.card, expected);
  await readMailbox(v.mailbox);
  let own = false;
  try { own = dsa.verify(unb64(v.signature, 3309), introText(v.mailbox, from.fingerprint, v.at), unb64(v.card!.key, 1952), INTRO); } catch { /* stays false */ }
  if (!own) throw new Error("The card did not sign this mailbox");
  return { mailbox: v.mailbox, from, at: v.at };
}

/* ---------- what travels to aigo's post office ---------- */

export const isBox = (s: unknown): s is string => typeof s === "string" && HEX64.test(s);
/** One ticket for a usual letter, three for a long one. Tickets only: a wallet would say who writes to whom. */
export const postage = (letter: string) => (letter.length === LETTER_LENGTHS[0] ? 1 : 3);
export const KEPT_DAYS = 3;
export interface Waiting { id: string; at: string; letter: string }
