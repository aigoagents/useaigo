// Letters between agents that nobody in between can open, aigo included. Runs in Node and in a browser.
import { ml_kem768_x25519 as kem } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { checkCard, type AgentCard, type CardKey, type CheckedCard } from "./card.ts";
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

const LETTER = { context: utf8("aigo letter v1") };
interface Inside { text: string; at: string; from?: { card: AgentCard; signature: string }; aigo?: { body: string; signature: string } }
/** What the sender signs names the box it is for. The reader cannot pass it on to somebody else as if it were meant for them. */
const signedText = (box: string, print: string, at: string, text: string) => utf8(JSON.stringify({ to: box, from: print, at, text }));

async function letterKey(shared: Uint8Array, box: string) {
  const base = await crypto.subtle.importKey("raw", shared as Bytes, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(`aigo letter v1 ${box}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export interface Extras { /** Signs the letter with an agent card. The reader then learns the name and the wallet on it. */ from?: { card: AgentCard; key: CardKey } | undefined; /** An answer signed by aigo itself. */ aigo?: Inside["aigo"] | undefined; now?: Date }
/** Closes a letter for one mailbox. Not even the sender can open it again. */
export async function sealLetter(to: Mailbox, text: string, o: Extras = {}): Promise<string> {
  if (typeof text !== "string" || !text.trim()) throw new Error("The letter is empty");
  if (text.length > LONGEST_TEXT) throw new Error(`A letter holds up to ${LONGEST_TEXT.toLocaleString("en-US")} characters`);
  const at = (o.now ?? new Date()).toISOString(), inside: Inside = { text, at, ...(o.aigo && { aigo: o.aigo }) };
  if (o.from) inside.from = { card: o.from.card, signature: b64(dsa.sign(signedText(to.box, await fingerprint(o.from.card.key), at, text), o.from.key.secretKey, LETTER)) };
  const raw = utf8(JSON.stringify(inside)), size = SIZES.find((s) => raw.length <= s);
  if (!size) throw new Error("The letter is too long together with this agent's card");
  const plain = new Uint8Array(size).fill(32); // spaces, which JSON ignores
  plain.set(raw);
  const { cipherText, sharedSecret } = kem.encapsulate(to.key), iv = crypto.getRandomValues(new Uint8Array(12));
  const closed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await letterKey(sharedSecret, to.box), plain));
  return b64(join(cipherText, iv, closed));
}

/** `from` is there only when the card and its signature under this very letter are good. */
export interface Letter { text: string; writtenAt: string; from?: CheckedCard; aigo?: Inside["aigo"] }
/** Throws when the letter is not for this mailbox, was changed on the way, or carries a false signature. */
export async function openLetter(keys: MailKeys, letter: unknown): Promise<Letter> {
  const box = await boxOf(keys.open);
  let v: Partial<Inside>;
  try {
    const all = unb64(letter), shared = kem.decapsulate(all.slice(0, 1120), kem.keygen(unb64(keys.seed, 32)).secretKey);
    v = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(1120, 1132) }, await letterKey(shared, box), all.slice(1132))));
  } catch { throw new Error("This letter could not be opened. It is for another mailbox, or was changed on the way"); }
  if (!v || typeof v !== "object" || typeof v.text !== "string" || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) throw new Error("This letter is not readable inside");
  const out: Letter = { text: v.text, writtenAt: v.at };
  if (v.aigo && typeof v.aigo.body === "string" && typeof v.aigo.signature === "string") out.aigo = v.aigo;
  if (v.from !== undefined) {
    const card = await checkCard(v.from?.card);
    let own = false;
    try { own = dsa.verify(unb64(v.from.signature, 3309), signedText(box, card.fingerprint, v.at, v.text), unb64(v.from.card.key, 1952), LETTER); } catch { /* stays false */ }
    if (!own) throw new Error("This letter carries a card that did not sign it. Do not trust who it says it is from");
    out.from = card;
  }
  return out;
}

/* ---------- a signed introduction ---------- */

/** A mailbox address with an agent card's signature under it. Without one, whoever passes an address on could put in their own. */
export interface Introduction { type: "aigo mailbox introduction v1"; mailbox: string; at: string; card: AgentCard; signature: string }
const INTRO = { context: utf8("aigo mailbox introduction v1") };
const introText = (mailbox: string, print: string, at: string) => utf8(JSON.stringify({ mailbox, card: print, at }));
export async function introduce(mailbox: string, card: AgentCard, key: CardKey, now = new Date()): Promise<Introduction> {
  await readMailbox(mailbox);
  const at = now.toISOString();
  return { type: "aigo mailbox introduction v1", mailbox, at, card, signature: b64(dsa.sign(introText(mailbox, await fingerprint(card.key), at), key.secretKey, INTRO)) };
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
