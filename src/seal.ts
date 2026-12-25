// How a question and its answer stay closed between the agent and aigo. Runs in Node and in a browser.
import { ml_kem768_x25519 as kem } from "@noble/post-quantum/hybrid.js";
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";

import { follows, type KeyChange } from "./keychange.ts";

export type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = (s: string) => new TextEncoder().encode(s) as Bytes;
export const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
export function unb64(s: unknown, length?: number): Bytes {
  if (typeof s !== "string") throw new Error("Expected base64 text");
  const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  if (length !== undefined && b.length !== length) throw new Error("Wrong length");
  return b;
}
export const sha256 = async (b: Bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/* ---------- aigo's identity: ML-DSA-65 (FIPS 204) ---------- */

// Each kind of message has its own context, so a signature under one can never pass as the other.
const KEYS = { context: utf8("aigo keys v1") }, ANSWER = { context: utf8("aigo answer v1") }, RECEIPT = { context: utf8("aigo receipt v1") };
export const identityFrom = (seed: Uint8Array) => dsa.keygen(seed);
export const fingerprint = async (identity: string) => hex(await sha256(unb64(identity)));
export const signAnswer = (body: string, secretKey: Uint8Array) => b64(dsa.sign(utf8(body), secretKey, ANSWER));
export function answerIsSigned(body: string, signature: string, identity: string): boolean {
  try { return dsa.verify(unb64(signature), utf8(body), unb64(identity), ANSWER); } catch { return false; }
}

/** What an x402 receipt says, in one fixed order. */
export interface ReceiptWords { version: number; network: string; resourceUrl: string; payer: string; issuedAt: number; transaction: string }
const receiptText = (p: ReceiptWords) => utf8(JSON.stringify([p.version, p.network, p.resourceUrl, p.payer, p.issuedAt, p.transaction]));
/** The second signature on a receipt, next to the wallet kind that x402 asks for. */
export const signReceipt = (p: ReceiptWords, secretKey: Uint8Array) => b64(dsa.sign(receiptText(p), secretKey, RECEIPT));
export function receiptIsSigned(p: ReceiptWords, signature: string, identity: string): boolean {
  try { return dsa.verify(unb64(signature, 3309), receiptText(p), unb64(identity, 1952), RECEIPT); } catch { return false; }
}

export interface Keys {
  seal: { id: string; algorithm: string; publicKey: string; expires: string };
  tickets: { algorithm: string; publicKey: string; count: number; priceUsd: string; worthUsd: string };
}
/** What /v1/keys answers. `signed` is the exact text the signature covers. */
export interface SignedKeys { identity: string; signed: string; signature: string; /** How aigo came to this key, oldest first. Left out while it still has its first one. */ changes?: KeyChange[] }
export function signKeys(keys: Keys, identity: { publicKey: Uint8Array; secretKey: Uint8Array }): SignedKeys {
  const signed = JSON.stringify(keys);
  return { identity: b64(identity.publicKey), signed, signature: b64(dsa.sign(utf8(signed), identity.secretKey, KEYS)) };
}
/** Accepts keys only from the aigo whose fingerprint came with this program, or from one that it handed over to with its own signature. Whoever carries the traffic cannot swap in their own. */
export async function checkKeys(k: SignedKeys, expected: string): Promise<Keys> {
  if (!await follows(expected, k.identity, k.changes, "aigo identity")) throw new Error("This server is not the aigo this program was made for. If aigo announced a new key, update");
  if (!dsa.verify(unb64(k.signature), utf8(k.signed), unb64(k.identity), KEYS)) throw new Error("The server's keys are not signed by aigo");
  const keys = JSON.parse(k.signed) as Keys;
  if (!(Date.parse(keys.seal.expires) > Date.now())) throw new Error("The server's sealing key is out of date. Check this computer's clock");
  return keys;
}

/* ---------- the envelope: X-Wing (ML-KEM-768 with X25519), then AES-256-GCM ---------- */

/** What travels. `enc` holds the key for aigo alone, `box` the closed question. */
export interface Envelope { key: string; enc: string; box: string }
export interface Reply { box: string }
export const newSealKey = () => kem.keygen();

/** One key for each direction. Both are bound to the product and to the server key they were made for. */
async function channel(shared: Uint8Array, product: string, keyId: string) {
  const base = await crypto.subtle.importKey("raw", shared as Bytes, "HKDF", false, ["deriveKey"]);
  const key = (way: string) => crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(`aigo seal v1 ${way} ${product} ${keyId}`) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const [ask, reply] = await Promise.all([key("ask"), key("reply")]);
  return { ask, reply };
}
/** Fills up to whole kilobytes with spaces, which JSON ignores, so the length does not give the question away. */
function pad(text: string): Bytes {
  const raw = utf8(text), out = new Uint8Array(Math.ceil(raw.length / 1024) * 1024).fill(32);
  out.set(raw);
  return out;
}
async function close(key: CryptoKey, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const inside = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, pad(JSON.stringify(value))));
  const out = new Uint8Array(12 + inside.length);
  out.set(iv); out.set(inside, 12);
  return b64(out);
}
async function open(key: CryptoKey, box: unknown): Promise<any> {
  const all = unb64(box);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, key, all.slice(12))));
}

/** The agent's side. `openReply` works only for the answer to this very envelope. */
export async function sealFor(key: Keys["seal"], product: string, value: object): Promise<{ envelope: Envelope; openReply(r: Reply): Promise<any> }> {
  const { cipherText, sharedSecret } = kem.encapsulate(unb64(key.publicKey));
  const c = await channel(sharedSecret, product, key.id);
  return { envelope: { key: key.id, enc: b64(cipherText), box: await close(c.ask, value) }, openReply: (r) => open(c.reply, r.box) };
}
/** aigo's side. */
export async function openSealed(secretKey: Uint8Array, product: string, e: Envelope): Promise<{ value: any; reply(v: object): Promise<Reply> }> {
  const c = await channel(kem.decapsulate(unb64(e.enc, 1120), secretKey), product, e.key);
  const value = await open(c.ask, e.box);
  return { value, reply: async (v) => ({ box: await close(c.reply, v) }) };
}
