// An agent's card: a name, the wallet it pays from and a post-quantum key, each vouching for the other. Runs in Node and in a browser.
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128s as slh } from "@noble/post-quantum/slh-dsa.js";
import { recoverMessageAddress, type LocalAccount } from "viem";
import { follows, type KeyChange } from "./keychange.ts";
import { b64, fingerprint, hex, sha256, unb64, type Bytes } from "./seal.ts";

export interface AgentCard {
  type: "aigo agent card v1";
  name: string;
  wallet: string;
  algorithm: "ML-DSA-65";
  key: string;
  issuedAt: string;
  /** The wallet says: this key is mine. */
  walletSignature: string;
  /** The key says: this wallet is mine. */
  keySignature: string;
  /** How the agent came to this key, oldest first. Each step carries its own two signatures. */
  changes?: KeyChange[];
  /** A second post-quantum key on other mathematics: hashes instead of lattices. If one kind is ever broken, the other still stands. */
  second?: SecondKey;
}
/** The first key says that this second one is its own, and the second signs the same words as the first. */
export interface SecondKey { algorithm: "SLH-DSA-SHA2-128s"; key: string; keySignature: string; signature: string }
/** Shows that whoever answers holds the card's key right now. */
export interface CardAnswer { type: "aigo card answer v1"; card: AgentCard; challenge: string; at: string; signature: string }
export interface CardKey { publicKey: Uint8Array; secretKey: Uint8Array; /** Both keys grow from this one, so there is one thing to keep safe. */ seed?: Uint8Array }
/** Only what the signatures cover. The name is the agent's own choice, so nobody has checked it. */
export interface CheckedCard { name: string; wallet: string; fingerprint: string; issuedAt: string; /** The fingerprint of its second key, when the card has one. A copy without it still passes, so remember that you saw one. */ second?: string; /** The older fingerprint you asked for, when that key handed over to this one. Keep the new one from now on. */ movedFrom?: string }

const utf8 = (s: string) => new TextEncoder().encode(s);
// A signature made for one use can never pass as the other, or as a line of Guard's record.
const CARD = { context: utf8("aigo agent card v1") }, ANSWER = { context: utf8("aigo card answer v1") };
const SECOND = { context: utf8("aigo agent card second key v1") }, OTHER = { context: utf8("aigo agent card v1 second") };
export const cardKeyFrom = (seed: Uint8Array): CardKey => ({ ...dsa.keygen(seed), seed });
/** Named apart from every other fingerprint, so a stamp of this can never be mistaken for a stamp of some file. */
export const secondPrint = async (key: string) => hex(await sha256(new Uint8Array([...utf8("aigo second card key v1\n"), ...unb64(key, 32)]) as Bytes));
const secondKeyFrom = async (seed: Uint8Array) => {
  const part = (n: number) => sha256(new Uint8Array([...utf8(`aigo second card key seed v1 ${n}\n`), ...seed]) as Bytes);
  return slh.keygen(new Uint8Array([...await part(1), ...(await part(2)).slice(0, 16)]));
};
/** A second signature that brings its own key along, and the first key's word that this key is its own. For papers whose cards travel without theirs. */
export interface SecondSeal { key: string; keySignature: string; signature: string }
export async function signSecond(text: Uint8Array, key: CardKey, context: string): Promise<SecondSeal | undefined> {
  if (!key.seed) return undefined;
  const own = await secondKeyFrom(key.seed);
  return { key: b64(own.publicKey), keySignature: b64(dsa.sign(own.publicKey, key.secretKey, SECOND)), signature: b64(slh.sign(text, own.secretKey, { context: utf8(context) })) };
}
/** The fingerprint of the second key when both signatures hold, and undefined when one does not. `cardKey` is the first key, from the card. */
export async function checkSecond(seal: SecondSeal, text: Uint8Array, cardKey: string, context: string): Promise<string | undefined> {
  try {
    const own = unb64(seal.key, 32);
    return dsa.verify(unb64(seal.keySignature, 3309), own, unb64(cardKey, 1952), SECOND) && slh.verify(unb64(seal.signature, 7856), text, own, { context: utf8(context) }) ? await secondPrint(seal.key) : undefined;
  } catch { return undefined; }
}
/** The card without its second key, for letters, deals and answers, where every byte is paid for or has to fit. */
export function slim({ second: _, ...card }: AgentCard): AgentCard { return card; }

/** 1 to 40 letters, digits, spaces and . _ - so a name cannot hide other text or look like something else on a screen. */
export const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._-]{0,38}[A-Za-z0-9])?$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const words = (c: { name: string; wallet: string; print: string; issuedAt: string }) =>
  `aigo agent card v1\n\nThis wallet and this post-quantum key belong to the same agent.\nSigning this moves no money.\n\nName: ${c.name}\nWallet: ${c.wallet}\nKey: ML-DSA-65 ${c.print}\nIssued: ${c.issuedAt}`;
const moment = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && !Number.isNaN(Date.parse(s));

export async function makeCard(name: string, wallet: LocalAccount, key: CardKey, now = new Date(), changes: KeyChange[] = []): Promise<AgentCard> {
  if (!NAME.test(name)) throw new Error("A name has 1 to 40 letters, digits, spaces, dots, dashes or underscores");
  const publicKey = b64(key.publicKey), issuedAt = now.toISOString(), address = wallet.address.toLowerCase();
  const text = words({ name, wallet: address, print: await fingerprint(publicKey), issuedAt });
  let second: SecondKey | undefined;
  if (key.seed) {
    const own = await secondKeyFrom(key.seed);
    second = { algorithm: "SLH-DSA-SHA2-128s", key: b64(own.publicKey), keySignature: b64(dsa.sign(own.publicKey, key.secretKey, SECOND)), signature: b64(slh.sign(utf8(text), own.secretKey, OTHER)) };
  }
  return { type: "aigo agent card v1", name, wallet: address, algorithm: "ML-DSA-65", key: publicKey, issuedAt, walletSignature: await wallet.signMessage({ message: text }), keySignature: b64(dsa.sign(utf8(text), key.secretKey, CARD)), ...(changes.length && { changes }), ...(second && { second }) };
}

/**
 * Checks both signatures and throws in plain words when something is off. `expected` is the fingerprint you kept from the last time.
 * Without it, someone who can break today's wallet signatures could make a new card for the same wallet with a key of their own.
 */
export async function checkCard(value: unknown, expected?: string): Promise<CheckedCard> {
  const c = value as Partial<AgentCard> | null;
  if (!c || typeof c !== "object" || c.type !== "aigo agent card v1" || c.algorithm !== "ML-DSA-65") throw new Error("This is not an agent card");
  if (typeof c.name !== "string" || !NAME.test(c.name) || typeof c.wallet !== "string" || !/^0x[0-9a-f]{40}$/.test(c.wallet) || !moment(c.issuedAt)) throw new Error("The card has a part that is not readable");
  let key: Uint8Array, print: string;
  try { key = unb64(c.key, 1952); print = await fingerprint(c.key!); } catch { throw new Error("The card's key is not readable"); }
  const known = expected?.trim().toLowerCase();
  if (known !== undefined && !await follows(known, c.key!, c.changes, "agent card")) throw new Error("This card has a different key than the one you expected");
  const text = words({ name: c.name, wallet: c.wallet, print, issuedAt: c.issuedAt });
  let own = false;
  try { own = dsa.verify(unb64(c.keySignature, 3309), utf8(text), key, CARD); } catch { /* stays false */ }
  if (!own) throw new Error("The post-quantum key did not sign this card");
  const signer = await recoverMessageAddress({ message: text, signature: c.walletSignature as `0x${string}` }).catch(() => "");
  if (signer.toLowerCase() !== c.wallet) throw new Error("The wallet on this card did not sign it");
  let second: string | undefined;
  if (c.second !== undefined) {
    try {
      const s = c.second, other = unb64(s.key, 32);
      if (s.algorithm === "SLH-DSA-SHA2-128s" && dsa.verify(unb64(s.keySignature, 3309), other, key, SECOND) && slh.verify(unb64(s.signature, 7856), utf8(text), other, OTHER)) second = await secondPrint(s.key);
    } catch { /* stays undefined */ }
    if (!second) throw new Error("The card's second key does not belong to it, or did not sign it");
  }
  return { name: c.name, wallet: c.wallet, fingerprint: print, issuedAt: c.issuedAt, ...(second && { second }), ...(known !== undefined && known !== print && { movedFrom: known }) };
}

/* ---------- is it really this agent, now? ---------- */

/** What a shop or another agent hands out. It names who asks, so an answer for one place is worth nothing at another. */
export function newChallenge(host: string): string {
  const h = host.toLowerCase();
  if (!HOST.test(h)) throw new Error("Name the place that asks, such as shop.example.com");
  return `${h}/${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
}
export function askerOf(challenge: string): string {
  const [host = "", random = "", ...rest] = challenge.split("/");
  if (rest.length || !HOST.test(host) || !/^[0-9a-f]{64}$/.test(random)) throw new Error("That is not a challenge. It looks like shop.example.com/64 characters");
  return host;
}
const answerText = (print: string, challenge: string, at: string) => utf8(JSON.stringify({ card: print, challenge, at }));
export async function answerChallenge(challenge: string, card: AgentCard, key: CardKey, now = new Date()): Promise<CardAnswer> {
  askerOf(challenge);
  const at = now.toISOString();
  return { type: "aigo card answer v1", card, challenge, at, signature: b64(dsa.sign(answerText(await fingerprint(card.key), challenge, at), key.secretKey, ANSWER)) };
}
/** `challenge` is the one you handed out yourself. Accept each only once: five minutes is how long an answer stays good. */
export async function checkAnswer(value: unknown, challenge: string, o: { expected?: string | undefined; now?: number; maxAgeMs?: number } = {}): Promise<CheckedCard & { answeredAt: string }> {
  const a = value as Partial<CardAnswer> | null;
  if (!a || typeof a !== "object" || a.type !== "aigo card answer v1" || !moment(a.at)) throw new Error("This is not an answer from an agent card");
  if (a.challenge !== challenge) throw new Error("This answers a different challenge");
  const age = (o.now ?? Date.now()) - Date.parse(a.at);
  if (age > (o.maxAgeMs ?? 300_000) || age < -60_000) throw new Error("This answer is too old, or a clock is wrong");
  const card = await checkCard(a.card, o.expected);
  let ok = false;
  try { ok = dsa.verify(unb64(a.signature, 3309), answerText(card.fingerprint, challenge, a.at), unb64(a.card!.key, 1952), ANSWER); } catch { /* stays false */ }
  if (!ok) throw new Error("The answer is not signed by the key on the card");
  return { ...card, answeredAt: a.at };
}
