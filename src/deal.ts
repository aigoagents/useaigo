// A deal between two agents: one names the work, the price and the dates, the other agrees, and both sign the same paper with their
// post-quantum keys. The money goes from wallet to wallet. The payment carries the deal's own number, and USDC takes each number once,
// so one deal cannot be paid twice. aigo is no party to it, holds no money and settles no quarrel. Runs in Node and in a browser.
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { checkCard, checkSecond, signSecond, slim, type AgentCard, type CardKey, type CheckedCard, type SecondSeal } from "./card.ts";
import type { Chain } from "./network.ts";
import { b64, fingerprint, hex, sha256, unb64, type Bytes } from "./seal.ts";
import { carriedPayment, type Ask } from "./stamp.ts";

/** What both sides sign. The words themselves stay outside, so a deal can be shown to others without them. */
export interface Terms {
  network: string;
  /** Card fingerprints and wallets: who pays, and who does the work. */
  buyer: string; buyerWallet: string; seller: string; sellerWallet: string;
  /** SHA-256 over a random salt and the words. */
  work: string;
  /** Millionths of a dollar. */
  units: string;
  /** Whether the money moves before the work or after it. */
  pays: "first" | "after";
  offeredAt: string; answerBy: string; deliverBy: string;
}
export interface Deal {
  type: "aigo deal v1";
  terms: Terms;
  /** Left out in a copy that keeps them closed. */
  words?: { text: string; salt: string };
  /** `second` in each step is the same words signed again with SLH-DSA, which rests on hashes. Deals from before 1.5 have none. */
  buyer: AgentCard; offered: string; second?: SecondSeal;
  seller?: AgentCard; agreed?: { at: string; signature: string; second?: SecondSeal };
  delivered?: { at: string; hash: string; bytes: number; signature: string; second?: SecondSeal };
  payment?: { transaction: string };
}
/** What travels in a letter: one step of a deal. */
export type Step =
  | { step: "offer"; deal: Deal; reply: string }
  | { step: "agree"; number: string; seller: AgentCard; agreed: NonNullable<Deal["agreed"]> }
  | { step: "decline"; number: string }
  | { step: "deliver"; number: string; delivered: NonNullable<Deal["delivered"]>; content: { kind: "text" | "file"; data: string } }
  | { step: "pay"; number: string; payment: NonNullable<Deal["payment"]> };

export const LONGEST_WORK = 4_000, LARGEST_DELIVERY = 40_000, ANSWER_DAYS = 3, MOST_DAYS = 60;
/** Work above this size fills its letter, so it goes out with the first signature alone. */
const ROOM_FOR_SECOND = 32_000;
const AGAIN = { offer: "aigo deal offer v1 second", agree: "aigo deal agree v1 second", deliver: "aigo deal deliver v1 second" };
const DAY = 86_400_000;
const utf8 = (s: string) => new TextEncoder().encode(s) as Bytes;
const join = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const HEX64 = /^[0-9a-f]{64}$/, WALLET = /^0x[0-9a-f]{40}$/, TX = /^0x[0-9a-f]{64}$/i;
const moment = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && !Number.isNaN(Date.parse(s));
// Each step has its own context, so an offer can never pass as a yes, and nothing here passes as a letter or a card.
const OFFER = { context: utf8("aigo deal offer v1") }, AGREE = { context: utf8("aigo deal agree v1") }, DELIVER = { context: utf8("aigo deal deliver v1") };

const workOf = async (text: string, salt: Uint8Array) => hex(await sha256(join(utf8("aigo deal work v1"), salt, utf8(text))));
/** The deal's number. It stands for every term, in one fixed order. */
export const numberOf = async (t: Terms) => hex(await sha256(join(utf8("aigo deal v1"), utf8(JSON.stringify([t.network, t.buyer, t.buyerWallet, t.seller, t.sellerWallet, t.work, t.units, t.pays, t.offeredAt, t.answerBy, t.deliverBy])))));
/** What the payment has to carry. It says nothing to somebody who does not have the deal. */
export const payNumber = async (number: string) => `0x${hex(await sha256(utf8(`aigo deal payment v1 ${number}`)))}` as `0x${string}`;
const agreeText = (number: string, at: string) => utf8(JSON.stringify([number, at]));
const deliverText = (number: string, d: { at: string; hash: string; bytes: number }) => utf8(JSON.stringify([number, d.at, d.hash, d.bytes]));

export interface Offering { seller: string; sellerWallet: string; words: string; units: bigint; pays: Terms["pays"]; days: number }
export async function offerDeal(o: Offering, card: AgentCard, key: CardKey, chain: Chain, now = new Date()): Promise<Deal> {
  const text = o.words.trim(), salt = crypto.getRandomValues(new Uint8Array(32));
  if (text.length < 10) throw new Error("Say what the work is, in a sentence or more. Both sides sign it");
  if (text.length > LONGEST_WORK) throw new Error(`The words of a deal take up to ${LONGEST_WORK.toLocaleString("en-US")} characters`);
  if (!Number.isInteger(o.days) || o.days < 1 || o.days > MOST_DAYS) throw new Error(`The work is due in 1 to ${MOST_DAYS} days`);
  if (o.units < 1000n || o.units > 1_000_000_000n) throw new Error("A deal is worth $0.001 to $1,000");
  const buyer = await fingerprint(card.key);
  if (buyer === o.seller || card.wallet === o.sellerWallet) throw new Error("A deal needs two agents, and this one is you");
  const terms: Terms = {
    network: chain.network, buyer, buyerWallet: card.wallet, seller: o.seller, sellerWallet: o.sellerWallet.toLowerCase(), work: await workOf(text, salt), units: String(o.units), pays: o.pays,
    offeredAt: now.toISOString(), answerBy: new Date(now.getTime() + ANSWER_DAYS * DAY).toISOString(), deliverBy: new Date(now.getTime() + o.days * DAY).toISOString(),
  };
  const signs = utf8(await numberOf(terms)), second = await signSecond(signs, key, AGAIN.offer);
  return { type: "aigo deal v1", terms, words: { text, salt: b64(salt) }, buyer: slim(card), offered: b64(dsa.sign(signs, key.secretKey, OFFER)), ...(second && { second }) };
}
export async function agreeTo(d: Deal, card: AgentCard, key: CardKey, now = new Date()): Promise<Deal> {
  const at = now.toISOString();
  if (d.agreed) throw new Error("This deal has been agreed to already");
  if (await fingerprint(card.key) !== d.terms.seller || card.wallet !== d.terms.sellerWallet) throw new Error("This offer is for another card or another wallet than the ones on this computer");
  if (at > d.terms.answerBy) throw new Error("This offer has run out. Ask for a new one");
  const signs = agreeText(await numberOf(d.terms), at), second = await signSecond(signs, key, AGAIN.agree);
  return { ...d, seller: slim(card), agreed: { at, signature: b64(dsa.sign(signs, key.secretKey, AGREE)), ...(second && { second }) } };
}
export async function deliver(d: Deal, content: Uint8Array, card: AgentCard, key: CardKey, now = new Date()): Promise<Deal> {
  if (!d.agreed) throw new Error("Nobody has agreed to this deal yet");
  if (d.delivered) throw new Error("The work was handed over already");
  if (await fingerprint(card.key) !== d.terms.seller) throw new Error("This deal was signed with another key than the one on this computer now");
  if (!content.length) throw new Error("There is nothing to hand over");
  const v = { at: now.toISOString(), hash: hex(await sha256(content as Bytes)), bytes: content.length };
  const signs = deliverText(await numberOf(d.terms), v), second = content.length <= ROOM_FOR_SECOND ? await signSecond(signs, key, AGAIN.deliver) : undefined;
  return { ...d, delivered: { ...v, signature: b64(dsa.sign(signs, key.secretKey, DELIVER)), ...(second && { second }) } };
}
/** The same deal without its words. The signatures still hold, and the words can be shown later. */
export function closeWords(d: Deal): Deal { const { words: _, ...rest } = d; return rest; }

export interface CheckedDeal {
  deal: Deal; number: string;
  state: "offered" | "agreed" | "delivered";
  buyer: CheckedCard; seller?: CheckedCard;
  usd: string;
  /** By the seller's own clock. */
  late?: boolean;
  /** Fingerprints of the second keys that signed too. A copy without them still passes, so compare with the agent's page in the book. */
  second: { buyer?: string; seller?: string };
  /** Every signature on the paper has its second one. */
  twice: boolean;
}
/** Goes through every signature and keeps only the parts that belong in a deal. Throws in plain words. Base is not asked here. */
export async function checkDeal(value: unknown, chain: Chain): Promise<CheckedDeal> {
  const d = value as Partial<Deal> | null, t = d?.terms as Terms | undefined;
  if (!d || typeof d !== "object" || d.type !== "aigo deal v1" || !t || typeof t !== "object") throw new Error("This is not a deal");
  if (![t.buyer, t.seller, t.work].every((x) => typeof x === "string" && HEX64.test(x)) || ![t.buyerWallet, t.sellerWallet].every((x) => typeof x === "string" && WALLET.test(x)) || ![t.offeredAt, t.answerBy, t.deliverBy].every(moment)
    || typeof t.units !== "string" || !/^[1-9]\d{0,14}$/.test(t.units) || (t.pays !== "first" && t.pays !== "after") || t.buyer === t.seller || t.buyerWallet === t.sellerWallet) throw new Error("The deal has a part that is not readable");
  if (t.network !== chain.network) throw new Error(`This deal is not on ${chain.name}`);
  const terms: Terms = { network: t.network, buyer: t.buyer, buyerWallet: t.buyerWallet, seller: t.seller, sellerWallet: t.sellerWallet, work: t.work, units: t.units, pays: t.pays, offeredAt: t.offeredAt, answerBy: t.answerBy, deliverBy: t.deliverBy };
  const number = await numberOf(terms), signed = (signature: unknown, text: Bytes, card: AgentCard, use: typeof OFFER) => { try { return dsa.verify(unb64(signature, 3309), text, unb64(card.key, 1952), use); } catch { return false; } };
  const again = async (seal: unknown, text: Bytes, card: AgentCard, use: string, side: string): Promise<{ seal: SecondSeal; print: string } | undefined> => {
    if (seal === undefined) return undefined;
    const print = await checkSecond(seal as SecondSeal, text, card.key, use), s = seal as SecondSeal;
    if (!print) throw new Error(`The ${side}'s second signature does not fit`);
    return { seal: { key: s.key, keySignature: s.keySignature, signature: s.signature }, print };
  };
  const out: Deal = { type: "aigo deal v1", terms, buyer: d.buyer!, offered: d.offered! };
  if (d.words !== undefined) {
    let same = false;
    try { same = typeof d.words.text === "string" && d.words.text.length <= LONGEST_WORK && await workOf(d.words.text, unb64(d.words.salt, 32)) === terms.work; } catch { /* stays false */ }
    if (!same) throw new Error("The words are not the ones that were signed");
    out.words = { text: d.words.text, salt: d.words.salt };
  }
  const who = async (card: unknown, print: string, wallet: string, side: string) => {
    const c = await checkCard(card);
    if (c.fingerprint !== print || c.wallet !== wallet) throw new Error(`The ${side}'s card is not the one named in the deal`);
    return c;
  };
  const buyer = await who(d.buyer, terms.buyer, terms.buyerWallet, "buyer");
  if (!signed(d.offered, utf8(number), d.buyer!, OFFER)) throw new Error("The buyer did not sign these terms");
  const first = await again(d.second, utf8(number), d.buyer!, AGAIN.offer, "buyer");
  if (first) out.second = first.seal;
  const found: CheckedDeal = { deal: out, number, state: "offered", buyer, usd: String(Number(terms.units) / 1e6), second: { ...(first && { buyer: first.print }) }, twice: first !== undefined };
  if (d.agreed === undefined) { if (d.delivered !== undefined || d.payment !== undefined) throw new Error("The seller's yes is missing"); return found; }
  found.seller = await who(d.seller, terms.seller, terms.sellerWallet, "seller");
  const a = d.agreed;
  if (!moment(a?.at) || !signed(a.signature, agreeText(number, a.at), d.seller!, AGREE)) throw new Error("The seller did not agree to these terms");
  if (a.at > terms.answerBy) throw new Error("The seller agreed after the offer had run out");
  const yes = await again(a.second, agreeText(number, a.at), d.seller!, AGAIN.agree, "seller");
  Object.assign(out, { seller: d.seller, agreed: { at: a.at, signature: a.signature, ...(yes && { second: yes.seal }) } }); found.state = "agreed";
  if (yes) found.second.seller = yes.print;
  found.twice &&= yes !== undefined;
  if (d.delivered !== undefined) {
    const v = d.delivered;
    if (!moment(v?.at) || typeof v.hash !== "string" || !HEX64.test(v.hash) || !Number.isInteger(v.bytes) || v.bytes < 1 || !signed(v.signature, deliverText(number, v), d.seller!, DELIVER)) throw new Error("The seller did not sign this delivery");
    const work = await again(v.second, deliverText(number, v), d.seller!, AGAIN.deliver, "seller");
    if (work && yes && work.print !== yes.print) throw new Error("The seller's second key changed between two steps");
    out.delivered = { at: v.at, hash: v.hash, bytes: v.bytes, signature: v.signature, ...(work && { second: work.seal }) };
    found.twice &&= work !== undefined;
    found.state = "delivered"; found.late = v.at > terms.deliverBy;
  }
  if (d.payment !== undefined) {
    if (typeof d.payment?.transaction !== "string" || !TX.test(d.payment.transaction)) throw new Error("The deal names a payment that is not one");
    out.payment = { transaction: d.payment.transaction.toLowerCase() };
  }
  return found;
}
export interface DealPayment { transaction: string; paidAt: string; block: number; usd: string }
/** Asks Base for the payment: from this buyer, to this seller, for exactly this price, with this deal's number in it. */
export async function checkPayment(d: Deal, chain: Chain, o: Ask = {}): Promise<DealPayment> {
  if (!d.payment) throw new Error("This deal names no payment");
  const { terms: t } = d, p = await carriedPayment({ transaction: d.payment.transaction, wallet: t.buyerWallet, nonce: await payNumber(await numberOf(t)) }, chain, "deal", o);
  if (p.paidTo !== t.sellerWallet) throw new Error("The payment went to another wallet than the seller's");
  if (p.units !== BigInt(t.units)) throw new Error(`The payment was $${Number(p.units) / 1e6}, and the deal says $${Number(t.units) / 1e6}`);
  return { transaction: d.payment.transaction, paidAt: p.at, block: p.block, usd: String(Number(p.units) / 1e6) };
}
/** Whether a delivery is the one the seller signed. */
export const isDelivery = async (d: Deal, content: Uint8Array) => d.delivered !== undefined && content.length === d.delivered.bytes && hex(await sha256(content as Bytes)) === d.delivered.hash;
