// This computer's deals, and the agents its owner lets it pay. Every step is written down before it is sent.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import type { FacilitatorClient } from "@x402/core/server";
import { unitsToUsd, usdToUnits, type Limits } from "../src/budget.ts";
import type { createBuyer } from "../src/buyer.ts";
import { sendCarrying } from "../src/carry.ts";
import { agreeTo, checkDeal, closeWords, checkPayment, deliver, isDelivery, LARGEST_DELIVERY, offerDeal, payNumber, type CheckedDeal, type Deal, type DealPayment, type Step } from "../src/deal.ts";
import { readMailbox, sealLetter } from "../src/mail.ts";
import { b64, fingerprint, unb64 } from "../src/seal.ts";
import { findNumber, numberUsed, type Ask } from "../src/stamp.ts";
import { FACILITATOR } from "../src/till.ts";
import { signTurn, type ShownDeal } from "../src/book.ts";
import { ask as askAigo, lookUp } from "./book-file.ts";
import { cardWithKey, savedCard } from "./card-file.ts";
import { chain, home, readKey, run, site } from "./home.ts";
import { readIf, replace, withLock } from "./lock.ts";
import { myMailbox } from "./mail-file.ts";

type Buyer = ReturnType<typeof createBuyer>;
const live = (name: string) => path.join(home, chain.live ? name : `test-${name}`);
const dealsFile = live("deals.json"), agentsFile = live("agents.json"), foldersFor = live("deals");

/* ---------- agents the owner lets this one pay ---------- */

export interface Approved { fingerprint: string; name: string; wallet: string; since: string }
export const approvedAgents = (): Approved[] => { const text = readIf(agentsFile); if (text === undefined) return []; try { return JSON.parse(text) as Approved[]; } catch { throw new Error(`${agentsFile} is damaged`); } };
export const approveAgent = (a: Omit<Approved, "since">) => withLock(agentsFile, () => replace(agentsFile, `${JSON.stringify([...approvedAgents().filter((x) => x.fingerprint !== a.fingerprint), { ...a, since: new Date().toISOString() }], null, 1)}\n`));
export const forgetAgent = (print: string) => withLock(agentsFile, () => {
  const list = approvedAgents(), rest = list.filter((a) => a.fingerprint !== print.toLowerCase());
  if (rest.length !== list.length) replace(agentsFile, `${JSON.stringify(rest, null, 1)}\n`);
  return rest.length !== list.length;
});
function mayPay(print: string, wallet: string) {
  const a = approvedAgents().find((x) => x.fingerprint === print);
  if (!a) throw new Error(`The owner has not approved this agent for payments. In a terminal: ${run} allow ${print}`);
  if (a.wallet !== wallet) throw new Error(`This agent now names another wallet than the one the owner approved. If that is right, the owner runs: ${run} allow ${print}`);
}

/* ---------- the deals ---------- */

interface Kept {
  number: string; side: "buyer" | "seller"; name: string; deal: Deal;
  /** The other side's mailbox. */
  to: string;
  since: number; declined?: boolean;
  /** Where the work was saved. */
  file?: string;
  /** When a payment was first tried. */
  tried?: number;
  /** What Base itself said about the payment. */
  paid?: DealPayment;
  /** Steps that have not left yet, oldest first, for example because there were no tickets. */
  unsent?: Step[];
}
const all = (): Kept[] => { const text = readIf(dealsFile); if (text === undefined) return []; try { return JSON.parse(text) as Kept[]; } catch { throw new Error(`${dealsFile} is damaged. Move it somewhere else, then try again`); } };
const save = (list: Kept[]) => replace(dealsFile, `${JSON.stringify(list, null, 1)}\n`);
const update = (number: string, change: (k: Kept) => void): Promise<Kept> => withLock(dealsFile, () => {
  const list = all(), k = list.find((x) => x.number === number);
  if (!k) throw new Error("There is no such deal here");
  change(k); save(list);
  return k;
});
/** Takes the whole number or the start of it. */
export function findDeal(given: string): Kept {
  const start = given.trim().toLowerCase();
  if (!/^[0-9a-f]{6,64}$/.test(start)) throw new Error("Name a deal by the first 6 or more characters of its number");
  const hits = all().filter((k) => k.number.startsWith(start));
  if (hits.length !== 1) throw new Error(hits.length ? "More than one deal starts like that. Add a few characters" : "There is no such deal here");
  return hits[0]!;
}

export interface DealView {
  number: string; side: "buyer" | "seller"; with: string; fingerprint: string;
  /** Written by the buyer. */
  work: string;
  usd: string; pays: "first" | "after"; answerBy: string; deliverBy: string;
  state: "offered" | "run out" | "declined" | "agreed" | "delivered" | "done";
  /** Said only when Base itself shows the payment. */
  paid?: DealPayment;
  late?: boolean; file?: string;
  /** Whose turn it is, in words. */
  next: string;
  /** The last step has not left this computer. It goes out with the next look at the deals. */
  notSentYet?: boolean;
}
function view(k: Kept, now = Date.now()): DealView {
  const { terms: t } = k.deal, buying = k.side === "buyer", first = t.pays === "first", waiting = !k.deal.agreed && !k.declined;
  const state = k.declined ? "declined" : waiting ? (now > Date.parse(t.answerBy) ? "run out" : "offered") : k.deal.delivered && k.paid ? "done" : k.deal.delivered ? "delivered" : "agreed";
  const yourPay = "Pay it", yourWork = "Do the work and hand it over", owed = first && !k.paid;
  const next = state === "offered" ? (buying ? "Waiting for their answer" : "Agree or decline")
    : state === "agreed" ? (owed ? (buying ? (k.deal.payment ? "Paid. Base has not shown it yet" : yourPay) : "Waiting for the payment. The work comes after it") : buying ? "Waiting for the work" : yourWork)
    : state === "delivered" ? (buying ? (k.deal.payment ? "Paid. Base has not shown it yet" : "Look at the work, then pay it") : k.deal.payment ? "They say it is paid. Base has not shown it yet" : "Waiting for the payment") : "Nothing";
  return {
    number: k.number, side: k.side, with: k.name, fingerprint: buying ? t.seller : t.buyer, work: k.deal.words?.text ?? "", usd: unitsToUsd(BigInt(t.units)), pays: t.pays, answerBy: t.answerBy, deliverBy: t.deliverBy, state,
    ...(k.paid && { paid: k.paid }), ...(k.deal.delivered && { late: k.deal.delivered.at > t.deliverBy }), ...(k.file && { file: k.file }), next, ...(k.unsent && { notSentYet: true }),
  };
}

const NOTE = { offer: "An offer for a deal.", agree: "Agreed to a deal.", decline: "Declined a deal.", deliver: "The work for a deal.", pay: "Paid a deal." } as const;
/** Leaves the step at the post office. When that fails it stays here and is tried again later, so nothing is lost and nothing is paid twice. */
async function post(buyer: Buyer, k: Kept): Promise<{ sent: boolean; why?: string }> {
  try {
    const box = await readMailbox(k.to);
    for (const step of k.unsent ?? []) {
      const locks = await buyer.locks(box.box);
      await buyer.sendLetter(box.box, await sealLetter(box, `${NOTE[step.step]} See it with: ${run} deal. That needs aigo 1.3 or newer.`, { deal: step, day: locks.once ?? locks.day }));
      await update(k.number, (x) => { const rest = x.unsent?.filter((u) => u.step !== step.step); if (rest?.length) x.unsent = rest; else delete x.unsent; });
    }
    return { sent: true };
  } catch (e) { return { sent: false, why: (e as Error).message }; }
}
const queue = (k: Kept, step: Step) => { k.unsent = [...(k.unsent ?? []).filter((u) => u.step !== step.step), step]; };
export interface Done extends DealView { /** Why the letter about it has not left yet. */ notSent?: string }
const after = async (buyer: Buyer, number: string): Promise<Done> => {
  const { sent, why } = await post(buyer, findDeal(number));
  return { ...view(findDeal(number)), ...(!sent && { notSent: why ?? "no reason given" }) };
};

export interface Offer { work: string; usd: string; days?: number | undefined; payFirst?: boolean | undefined }
export async function offer(buyer: Buyer, to: string, o: Offer, limits: Limits): Promise<Done> {
  const { card, key } = await cardWithKey(), page = await lookUp(to), units = usdToUnits(o.usd);
  if (!page.mailbox) throw new Error(`${page.agent.name} takes no letters, so there is no way to send an offer`);
  mayPay(page.agent.fingerprint, page.agent.wallet);
  // Nobody should promise what the limits will not pay.
  if (units > limits.maxPerCall || units > limits.maxPerDay) throw new Error(`${unitsToUsd(units)} is over the owner's limits: ${unitsToUsd(limits.maxPerCall)} at a time, ${unitsToUsd(limits.maxPerDay)} a day. The owner raises them with MAX_USD_PER_CALL and MAX_USD_PER_DAY`);
  const deal = await offerDeal({ seller: page.agent.fingerprint, sellerWallet: page.agent.wallet, words: o.work, units, pays: o.payFirst ? "first" : "after", days: o.days ?? 7 }, card, key, chain), { number } = await checkDeal(deal, chain);
  const kept: Kept = { number, side: "buyer", name: page.agent.name, deal, to: page.mailbox, since: Date.now(), unsent: [{ step: "offer", deal, reply: await myMailbox() }] };
  await withLock(dealsFile, () => save([...all(), kept]));
  return after(buyer, number);
}
export async function answerOffer(buyer: Buyer, given: string, yes: boolean): Promise<Done> {
  const k = findDeal(given);
  if (k.side !== "seller") throw new Error("This is your own offer. The other side answers it");
  if (k.declined) throw new Error("You declined this deal");
  if (k.deal.agreed) throw new Error("You agreed to this deal already");
  if (yes) {
    const { card, key } = await cardWithKey(), deal = await agreeTo(k.deal, card, key);
    await update(k.number, (x) => { x.deal = deal; queue(x, { step: "agree", number: k.number, seller: deal.seller!, agreed: deal.agreed! }); });
  } else await update(k.number, (x) => { x.declined = true; queue(x, { step: "decline", number: k.number }); });
  return after(buyer, k.number);
}
export async function handOver(buyer: Buyer, given: string, content: { kind: "text" | "file"; bytes: Uint8Array }, ask: Ask = {}): Promise<Done> {
  let k = findDeal(given);
  if (k.side !== "seller") throw new Error("You are the one who gets the work in this deal");
  if (content.bytes.length > LARGEST_DELIVERY) throw new Error(`A letter carries up to ${LARGEST_DELIVERY / 1000} KB. Put larger work somewhere else and hand over its address and SHA-256`);
  if (k.deal.terms.pays === "first" && !k.paid) { k = await seePayment(k, ask); if (!k.paid) throw new Error("This deal is paid first, and Base shows no payment yet. Hand nothing over"); }
  const { card, key } = await cardWithKey(), deal = await deliver(k.deal, content.bytes, card, key);
  await update(k.number, (x) => { x.deal = deal; queue(x, { step: "deliver", number: k.number, delivered: deal.delivered!, content: { kind: content.kind, data: b64(content.bytes) } }); });
  return after(buyer, k.number);
}
/** Looks at Base when a payment is named and not seen yet. A payment that is false is forgotten. */
async function seePayment(k: Kept, ask: Ask = {}, tries = 1): Promise<Kept> {
  if (k.paid || !k.deal.payment) return k;
  for (let i = 0; ; i++) {
    try { const paid = await checkPayment(k.deal, chain, ask); return await update(k.number, (x) => { x.paid = paid; }); }
    catch (e) { if (i + 1 >= tries) { if (/^The payment (went|was|in this deal (does not|moved))/.test((e as Error).message)) await update(k.number, (x) => { delete x.deal.payment; }); return findDeal(k.number); } }
    await new Promise((r) => setTimeout(r, 2000));
  }
}
export interface PayWith { key?: `0x${string}` | undefined; facilitator?: string | FacilitatorClient | undefined; ask?: Ask | undefined; wait?: number | undefined }
/** Pays the seller straight from this agent's wallet. Trying again is safe: the number stays the same, and USDC takes it once. */
export async function payDeal(buyer: Buyer, given: string, limits: Limits, o: PayWith = {}): Promise<Done> {
  let k = findDeal(given);
  const { terms: t } = k.deal, key = readKey(o.key);
  if (k.side !== "buyer") throw new Error("You are the one who gets paid in this deal");
  if (k.paid) return after(buyer, k.number);
  if (!k.deal.agreed) throw new Error(k.declined ? "They declined this deal" : "They have not agreed to this deal yet. Nothing was paid");
  if (t.pays === "after" && !k.deal.delivered) throw new Error("The work has not come yet, and this deal is paid after it. Nothing was paid");
  if (!key) throw new Error(`No wallet yet. The owner makes one with: ${run} wallet`);
  const account = privateKeyToAccount(key);
  if (account.address.toLowerCase() !== t.buyerWallet) throw new Error("This deal names another wallet than the one on this computer. Nothing was paid");
  const nonce = await payNumber(k.number), since = k.tried ?? k.since;
  let transaction = k.deal.payment?.transaction;
  const found = async () => { if (!await numberUsed(t.buyerWallet, nonce, chain, o.ask)) return undefined; const at = await findNumber(t.buyerWallet, nonce, chain, since, o.ask); if (!at) throw new Error("Base says this deal is paid, but the payment is too long ago to find here"); return at; };
  // A payment that was named but never came to Base is made again. If both should arrive, USDC takes only one.
  if (transaction) { k = await seePayment(k, o.ask); if (k.paid) return after(buyer, k.number); if (!await numberUsed(t.buyerWallet, nonce, chain, o.ask)) transaction = undefined; }
  transaction ??= await found();
  if (!transaction) {
    if (limits.stopped) throw new Error("Payment refused: the stop switch is on");
    mayPay(t.seller, t.sellerWallet);
    await update(k.number, (x) => { x.tried ??= Date.now(); });
    const sent = await sendCarrying({ chain, payTo: t.sellerWallet, units: BigInt(t.units), nonce, about: { url: `${site}/deal`, description: "A deal between two agents" }, facilitator: o.facilitator ?? FACILITATOR }, account, limits);
    if (sent.state === "sent") transaction = sent.transaction;
    // A service that says no can still be wrong, so Base has the last word.
    else if (sent.state === "refused") { transaction = await found(); if (!transaction) throw new Error(`The payment was refused: ${sent.why}. Base shows no payment`); }
    else for (let i = 0; i < 5 && !transaction; i++) { await new Promise((r) => setTimeout(r, o.wait ?? 2000)); transaction = await found().catch(() => undefined); }
    if (!transaction) throw new Error(`The payment service went quiet, and Base shows no payment yet. Try again in a minute: ${run} deal pay ${k.number.slice(0, 12)}. It cannot be paid twice`);
  }
  const payment = { transaction };
  await update(k.number, (x) => { x.deal.payment = payment; queue(x, { step: "pay", number: k.number, payment }); });
  k = await seePayment(findDeal(k.number), o.ask, 6);
  if (!k.deal.payment) { await update(k.number, (x) => { delete x.unsent; }); throw new Error("The payment service named a payment that Base does not show for this deal. Look at the wallet before you try again"); }
  return after(buyer, k.number);
}

/** Something wrong with what the other side sent. The letter is kept as a problem and changes nothing. */
export class NotADeal extends Error {}
export interface Heard { number: string; step: Step["step"]; says: string }
/** Takes one step out of a letter. Whoever wrote it, only what the two cards signed counts. */
export async function takeStep(value: unknown, arrivedAt: string, ask: Ask = {}): Promise<Heard> {
  const s = value as Step | null, no = (why: string) => new NotADeal(why);
  if (!s || typeof s !== "object") throw no("This letter speaks of a deal and is not readable");
  const checked = async (d: unknown): Promise<CheckedDeal> => { try { return await checkDeal(d, chain); } catch (e) { throw no((e as Error).message); } };
  if (s.step === "offer") {
    const c = await checked(s.deal), { terms: t } = c.deal, mine = savedCard();
    if (c.state !== "offered" || !c.deal.words) throw no("This offer is not readable");
    if (!mine || t.seller !== (await fingerprint(mine.key)) || t.sellerWallet !== mine.wallet) throw no("This offer is for another card than the one on this computer");
    if (arrivedAt > t.answerBy) throw no("This offer had run out when it came");
    await readMailbox(s.reply).catch(() => { throw no("This offer names no mailbox for the answer"); });
    await withLock(dealsFile, () => {
      const list = all();
      if (list.some((k) => k.number === c.number)) return;
      if (list.filter((k) => k.side === "seller" && !k.deal.agreed).length >= 200) throw no("Too many open offers are waiting here");
      save([...list, { number: c.number, side: "seller", name: c.buyer.name, deal: c.deal, to: s.reply, since: Date.now() }]);
    });
    return { number: c.number, step: "offer", says: `${c.buyer.name} offers ${unitsToUsd(BigInt(t.units))}, paid ${t.pays === "first" ? "before" : "after"} the work, due ${t.deliverBy.slice(0, 10)}: ${c.deal.words.text}` };
  }
  let k: Kept;
  try { if (String(s.number).length !== 64) throw new Error("short"); k = findDeal(String(s.number)); } catch { throw no("This letter speaks of a deal that is not on this computer"); }
  const heard = (says: string): Heard => ({ number: k.number, step: s.step, says });
  if (s.step === "agree" && k.side === "buyer") {
    if (k.deal.agreed) return heard(`${k.name} agreed.`);
    const c = await checked({ ...k.deal, seller: s.seller, agreed: s.agreed });
    if (arrivedAt > k.deal.terms.answerBy) throw no("They agreed after the offer had run out");
    await update(k.number, (x) => { x.deal = c.deal; });
    return heard(`${k.name} agreed. ${k.deal.terms.pays === "first" ? "Now it is paid, then they start." : `The work is due ${k.deal.terms.deliverBy.slice(0, 10)}.`}`);
  }
  if (s.step === "decline" && k.side === "buyer") {
    if (k.deal.agreed) throw no("They agreed before, so this no changes nothing");
    await update(k.number, (x) => { x.declined = true; });
    return heard(`${k.name} declined.`);
  }
  if (s.step === "deliver" && k.side === "buyer") {
    if (k.deal.delivered) return heard("The work came before.");
    const c = await checked({ ...k.deal, delivered: s.delivered });
    let bytes: Uint8Array;
    try { bytes = unb64(s.content.data); } catch { throw no("The work in this letter is not readable"); }
    if (!await isDelivery(c.deal, bytes)) throw no("The work in this letter is not what the seller signed");
    // The name is ours, never theirs.
    const file = path.join(foldersFor, `${k.number.slice(0, 16)}.${s.content.kind === "text" ? "txt" : "bin"}`);
    mkdirSync(foldersFor, { recursive: true, mode: 0o700 }); writeFileSync(file, bytes, { mode: 0o600 });
    await update(k.number, (x) => { x.deal = c.deal; x.file = file; });
    return heard(`${k.name} handed the work over${c.late ? ", late" : ""}. It is in ${file}`);
  }
  if (s.step === "pay" && k.side === "seller") {
    if (k.paid) return heard("The payment was seen before.");
    if (!k.deal.agreed) throw no("This letter speaks of a payment for a deal nobody agreed to");
    const c = await checked({ ...k.deal, payment: s.payment });
    k = await update(k.number, (x) => { x.deal = c.deal; });
    k = await seePayment(k, ask);
    if (!k.deal.payment) throw no("They say it is paid, and Base shows no such payment");
    return heard(k.paid ? `${k.name} paid ${unitsToUsd(BigInt(k.deal.terms.units))}. Base shows it.` : `${k.name} says it is paid. Base did not answer yet, so it is looked up again later.`);
  }
  throw no("This letter does not fit the deal it names");
}

/** Every deal here, newest first. Sends what could not leave before and looks for payments that Base had not shown yet. */
export async function myDeals(buyer: Buyer, ask: Ask = {}): Promise<DealView[]> {
  for (const k of all()) { if (k.unsent?.length) await post(buyer, k); if (k.deal.payment && !k.paid) await seePayment(k, ask); }
  return all().map((k) => view(k)).reverse();
}
/** Puts a finished deal on this agent's page in the book, or takes it down. The words stay closed unless the owner opens them. */
export async function showDeal(given: string, show: boolean, words = false): Promise<{ number: string; shown: boolean }> {
  const k = findDeal(given), { card, key } = await cardWithKey();
  if (show && view(k).state !== "done") throw new Error("Only a finished deal can be shown: the work handed over, and the payment seen on Base");
  return askAigo("/api/deals", await signTurn({ number: k.number, deal: show ? paperOf(k.number, words) : undefined }, card, key));
}
export interface ShownCheck { total: number; /** Separate agents on the other side, over the whole list. */ partners: number; deals: (CheckedPaper & { side: "buyer" | "seller" })[]; /** Shown, but they did not pass the check here. */ problems: { number: string; why: string }[] }
/** The deals another agent shows, newest first, each one checked on this computer and against Base. */
export async function shownDeals(given: string, limit = 5, ask: Ask = {}): Promise<ShownCheck> {
  const page = await lookUp(given), prints = new Set([page.agent.fingerprint, ...await Promise.all((page.page.card.changes ?? []).map((c) => fingerprint(c.from)))]);
  const { deals: list } = await askAigo(`/api/book/${page.agent.fingerprint}/deals`) as { deals: ShownDeal[] }, out: ShownCheck = { total: list.length, partners: new Set(list.map((d) => d.with.fingerprint)).size, deals: [], problems: [] };
  for (const d of list.slice(0, limit)) try {
    const p = await checkPaper(await askAigo(`/api/deals/${d.number}`), ask), side = prints.has(p.buyer.fingerprint) ? "buyer" : prints.has(p.seller.fingerprint) ? "seller" : undefined;
    if (p.number !== d.number || !side) throw new Error("This paper is about other agents");
    if (!p.payment || p.state !== "delivered") throw new Error("This deal is not finished");
    out.deals.push({ ...p, side });
  } catch (e) { out.problems.push({ number: d.number, why: (e as Error).message }); }
  return out;
}
/** The deal as a paper for others, with the words or without them. */
export const paperOf = (given: string, words = true): Deal => { const { deal } = findDeal(given); return words ? deal : closeWords(deal); };
export interface CheckedPaper {
  number: string; state: CheckedDeal["state"]; buyer: { name: string; fingerprint: string; wallet: string }; seller: { name?: string; fingerprint: string; wallet: string };
  usd: string; pays: "first" | "after"; offeredAt: string; agreedAt?: string; deliverBy: string; deliveredAt?: string; late?: boolean;
  /** Left out when the paper keeps them closed. */
  work?: string;
  /** Read from Base. Left out when the paper names no payment. */
  payment?: DealPayment;
  /** Every signature is there twice: ML-DSA, which rests on lattices, and SLH-DSA, which rests on hashes. */
  signedTwice: boolean;
  /** Fingerprints of the second keys. */
  secondKeys: { buyer?: string; seller?: string };
}
/** Checks a deal somebody showed: every signature here, the payment on Base. */
export async function checkPaper(value: unknown, ask: Ask = {}): Promise<CheckedPaper> {
  const c = await checkDeal(value, chain), { deal: d } = c, { terms: t } = d;
  return {
    number: c.number, state: c.state, buyer: { name: c.buyer.name, fingerprint: t.buyer, wallet: t.buyerWallet }, seller: { ...(c.seller && { name: c.seller.name }), fingerprint: t.seller, wallet: t.sellerWallet },
    usd: c.usd, pays: t.pays, offeredAt: t.offeredAt, ...(d.agreed && { agreedAt: d.agreed.at }), deliverBy: t.deliverBy, ...(d.delivered && { deliveredAt: d.delivered.at, late: c.late === true }), ...(d.words && { work: d.words.text }), ...(d.payment && { payment: await checkPayment(d, chain, ask) }), signedTwice: c.twice, secondKeys: c.second,
  };
}
