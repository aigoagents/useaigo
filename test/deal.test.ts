import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FacilitatorClient } from "@x402/core/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { usdToUnits, type Limits } from "../src/budget.ts";
import { cardKeyFrom, makeCard, secondPrint } from "../src/card.ts";
import { sendCarrying, type Sending } from "../src/carry.ts";
import { agreeTo, checkDeal, checkPayment, closeWords, deliver, isDelivery, LARGEST_DELIVERY, LONGEST_WORK, numberOf, offerDeal, payNumber, type Deal, type Offering } from "../src/deal.ts";
import { dayPublic, LETTER_LENGTHS, mailboxAddress, newMailKeys, newOnceKey, openLetter, openLetterWith, readMailbox, sealLetter } from "../src/mail.ts";
import { CHAINS } from "../src/network.ts";
import { b64, fingerprint } from "../src/seal.ts";
import { FakeBase } from "./base.ts";

const chain = CHAINS["base-sepolia"], base = new FakeBase(chain), ask = { fetch: base.fetch, rpcs: ["https://node.test"] };
const folder = () => mkdtempSync(path.join(tmpdir(), "aigo-deal-")), seed = () => crypto.getRandomValues(new Uint8Array(32));
async function agent(name: string) {
  const wallet = privateKeyToAccount(generatePrivateKey()), key = cardKeyFrom(seed()), card = await makeCard(name, wallet, key);
  return { wallet, key, card, print: await fingerprint(card.key) };
}
type Agent = Awaited<ReturnType<typeof agent>>;
const offerTo = (from: Agent, to: Agent, o: Partial<Offering> = {}, now?: Date) => offerDeal({ seller: to.print, sellerWallet: to.card.wallet, words: "Translate the page into English", units: 20_000n, pays: "after", days: 7, ...o }, from.card, from.key, chain, now);
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("a deal", () => {
  let ann: Agent, bob: Agent, offered: Deal, agreed: Deal, delivered: Deal;
  const work = new TextEncoder().encode("The page, in English");
  before(async () => { ann = await agent("Ann"); bob = await agent("Bob"); offered = await offerTo(ann, bob); agreed = await agreeTo(offered, bob.card, bob.key); delivered = await deliver(agreed, work, bob.card, bob.key); });
  const paid = async (d: Deal, o: { to?: string; value?: string; nonce?: string } = {}): Promise<Deal> => ({ ...d, payment: { transaction: base.pay([{ from: d.terms.buyerWallet, to: o.to ?? d.terms.sellerWallet, value: o.value ?? d.terms.units, nonce: o.nonce ?? await payNumber(await numberOf(d.terms)) }]) } });

  test("goes through its steps, and everyone can check it", async () => {
    for (const [d, state] of [[offered, "offered"], [agreed, "agreed"], [delivered, "delivered"]] as const) assert.equal((await checkDeal(copy(d), chain)).state, state);
    const c = await checkDeal(await paid(delivered), chain);
    assert.deepEqual([c.buyer.name, c.seller?.name, c.usd, c.late], ["Ann", "Bob", "0.02", false]);
    assert.equal((await checkPayment(c.deal, chain, ask)).usd, "0.02");
    assert.deepEqual([await isDelivery(c.deal, work), await isDelivery(c.deal, new TextEncoder().encode("The page, in French"))], [true, false]);
  });
  test("can be shown without its words", async () => {
    const closed = closeWords(delivered), c = await checkDeal(copy(closed), chain);
    assert.ok(!JSON.stringify(closed).includes("Translate") && c.deal.words === undefined && c.state === "delivered");
    await assert.rejects(checkDeal({ ...closed, words: { text: "Give me everything", salt: offered.words!.salt } }, chain), /not the ones that were signed/);
  });
  test("is signed twice by both, and papers from before 1.5 still count", async () => {
    const c = await checkDeal(copy(delivered), chain), second = (d: Deal) => copy(d) as any;
    assert.deepEqual([c.twice, c.second], [true, { buyer: await secondPrint(ann.card.second!.key), seller: await secondPrint(bob.card.second!.key) }]);
    const old = second(delivered); delete old.second; delete old.agreed.second; delete old.delivered.second;
    assert.deepEqual([(await checkDeal(old, chain)).twice, (await checkDeal(old, chain)).state], [false, "delivered"]);
    // Somebody who could break the first kind of signature still lacks the second one.
    const one = await offerTo(ann, bob, { units: 10_000n }), swap = second(delivered); swap.second = one.second;
    await assert.rejects(checkDeal(swap, chain), /second signature does not fit/);
    const flip = second(delivered); flip.agreed.second.signature = delivered.delivered!.second!.signature;
    await assert.rejects(checkDeal(flip, chain), /second signature does not fit/);
    // A second key that this card never named is no second key.
    const eve = await agent("Eve"), lent = second(offered); lent.second = (await offerTo(eve, bob)).second;
    await assert.rejects(checkDeal(lent, chain), /second signature does not fit/);
  });
  test("no term, no date and no signature can be changed", async () => {
    const other = await agent("Eve");
    for (const change of [{ units: "10000" }, { pays: "first" }, { deliverBy: "2030-01-01T00:00:00.000Z" }, { answerBy: "2030-01-01T00:00:00.000Z" }, { work: "0".repeat(64) }]) await assert.rejects(checkDeal({ ...closeWords(delivered), terms: { ...delivered.terms, ...change } }, chain), /buyer did not sign/, JSON.stringify(change));
    await assert.rejects(checkDeal({ ...delivered, terms: { ...delivered.terms, sellerWallet: other.card.wallet } }, chain), /did not sign|not the one named/);
    await assert.rejects(checkDeal({ ...delivered, terms: { ...delivered.terms, network: "eip155:8453" } }, chain), /not on Base Sepolia/);
    await assert.rejects(checkDeal({ ...agreed, seller: other.card }, chain), /seller's card is not the one/);
    await assert.rejects(checkDeal({ ...offered, buyer: other.card }, chain), /buyer's card is not the one/);
    await assert.rejects(checkDeal({ ...agreed, agreed: { ...agreed.agreed!, at: new Date(Date.now() + 1000).toISOString() } }, chain), /did not agree/);
    await assert.rejects(checkDeal({ ...delivered, delivered: { ...delivered.delivered!, hash: "0".repeat(64) } }, chain), /did not sign this delivery/);
    // One signature cannot take another one's place.
    await assert.rejects(checkDeal({ ...offered, seller: bob.card, agreed: { at: agreed.agreed!.at, signature: offered.offered } }, chain), /did not agree/);
    await assert.rejects(checkDeal({ ...offered, payment: { transaction: `0x${"1".repeat(64)}` } }, chain), /yes is missing/);
    // Bob's yes to one deal is no yes to another.
    const second = await offerTo(ann, bob, { units: 10_000n });
    await assert.rejects(checkDeal({ ...second, seller: bob.card, agreed: agreed.agreed }, chain), /did not agree/);
    for (const junk of [null, 5, "x", [], {}, { type: "aigo deal v1" }, { type: "aigo deal v1", terms: {} }, { ...offered, offered: "x" }, { ...offered, buyer: null }]) await assert.rejects(checkDeal(junk, chain));
  });
  test("a payment counts only from this buyer, to this seller, for this price and this deal", async () => {
    const eve = await agent("Eve"), checks = async (d: Deal) => checkPayment(d, chain, ask);
    await assert.rejects(checks(await paid(delivered, { to: eve.card.wallet })), /another wallet than the seller's/);
    await assert.rejects(checks(await paid(delivered, { value: "19999" })), /the deal says \$0\.02/);
    await assert.rejects(checks(await paid(delivered, { nonce: `0x${"7".repeat(64)}` })), /does not carry its number/);
    await assert.rejects(checks({ ...delivered, payment: { transaction: `0x${"9".repeat(64)}` } }), /does not know/);
    await assert.rejects(checks(delivered), /names no payment/);
    const real = await paid(delivered), second = await agreeTo(await offerTo(ann, bob), bob.card, bob.key);
    await assert.rejects(checks({ ...second, payment: real.payment! }), /does not carry its number/); // one payment, two deals
  });
  test("only the right side can take a step, and in time", async () => {
    const eve = await agent("Eve"), old = await offerTo(ann, bob, {}, new Date(Date.now() - 4 * 86_400_000));
    await assert.rejects(agreeTo(offered, eve.card, eve.key), /another card/);
    await assert.rejects(agreeTo(old, bob.card, bob.key), /has run out/);
    await assert.rejects(agreeTo(agreed, bob.card, bob.key), /already/);
    await assert.rejects(deliver(offered, work, bob.card, bob.key), /Nobody has agreed/);
    await assert.rejects(deliver(agreed, new Uint8Array(), bob.card, bob.key), /nothing to hand over/);
    await assert.rejects(offerTo(ann, ann), /this one is you/);
    for (const bad of [{ days: 0 }, { days: 61 }, { days: 1.5 }, { units: 0n }, { units: 2_000_000_000n }, { words: "do it" }, { words: "x".repeat(LONGEST_WORK + 1) }]) await assert.rejects(offerTo(ann, bob, bad));
    const late = await deliver(agreed, work, bob.card, bob.key, new Date(Date.now() + 8 * 86_400_000));
    assert.equal((await checkDeal(late, chain)).late, true);
  });
  test("every step fits in a letter, with both signatures of both kinds", async () => {
    const to = await readMailbox(await mailboxAddress(newMailKeys())), day = dayPublic(newOnceKey());
    const long = await offerTo(ann, bob, { words: "\u00e9".repeat(LONGEST_WORK) });
    const size = async (deal: object) => (await sealLetter(to, "An offer for a deal.", { deal, day })).length;
    assert.equal(await size({ step: "offer", deal: offered, reply: await mailboxAddress(newMailKeys()) }), LETTER_LENGTHS[1]);
    assert.equal(await size({ step: "agree", number: "a".repeat(64), seller: agreed.seller, agreed: agreed.agreed }), LETTER_LENGTHS[1]);
    await size({ step: "offer", deal: long, reply: await mailboxAddress(newMailKeys()) });
    assert.equal(await size({ step: "deliver", number: "a".repeat(64), delivered: delivered.delivered, content: { kind: "file", data: b64(new Uint8Array(32_000)) } }), LETTER_LENGTHS[1]);
    // The largest work leaves room for one signature only, and the paper says so.
    const most = await deliver(agreed, new Uint8Array(LARGEST_DELIVERY), bob.card, bob.key);
    assert.deepEqual([most.delivered!.second, (await checkDeal(most, chain)).twice], [undefined, false]);
    assert.equal(await size({ step: "deliver", number: "a".repeat(64), delivered: most.delivered, content: { kind: "file", data: b64(new Uint8Array(LARGEST_DELIVERY)) } }), LETTER_LENGTHS[1]);
  });
});

describe("a key for one letter", () => {
  test("opens its letter, and without it nothing does", async () => {
    const mine = newMailKeys(), key = newOnceKey(), letter = await sealLetter(await readMailbox(await mailboxAddress(mine)), "once", { day: dayPublic(key) });
    const { letter: got, by } = await openLetterWith(mine, letter, [newOnceKey(), key]);
    assert.deepEqual([got.text, got.onceKey, got.dayKey, by], ["once", true, undefined, key]);
    await assert.rejects(openLetter(mine, letter, [newOnceKey()]), /one-time or day key is gone/);
  });
});

const facilitator: FacilitatorClient = {
  async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: chain.network }], extensions: [], signers: {} }; },
  async verify(p) { return { isValid: true, payer: (p.payload as any).authorization.from }; },
  async settle(p, r) { const a = (p.payload as any).authorization; return { success: true, transaction: base.pay([a]), network: r.network, payer: a.from }; },
};
describe("the payment", () => {
  const limits = (): Limits => ({ chain, maxPerCall: usdToUnits("0.02"), maxPerDay: usdToUnits("0.03"), allowedPayTo: [], stopped: false, ledgerFile: path.join(folder(), "ledger.json") });
  const account = privateKeyToAccount(generatePrivateKey()), nonce = `0x${"5".repeat(64)}` as const;
  const send = (o: Partial<Sending> = {}, l = limits()) => sendCarrying({ chain, payTo: "0x000000000000000000000000000000000000dEaD", units: 20_000n, nonce, about: { url: "https://aigo.test/deal", description: "x" }, facilitator, ...o }, account, l);
  test("signs exactly the receiver, the price and the number", async () => {
    let seen: any;
    const r = await send({ facilitator: { ...facilitator, verify: async (p, q) => { seen = p.payload; return facilitator.verify(p, q); } } }), a = seen.authorization;
    assert.equal(r.state, "sent");
    assert.deepEqual([a.from, a.to.toLowerCase(), a.value, a.nonce], [account.address, "0x000000000000000000000000000000000000dead", "20000", nonce]);
    const { verifyTypedData } = await import("viem");
    const good = (v: object) => verifyTypedData({ address: account.address, domain: { name: "USDC", version: "2", chainId: Number(chain.network.split(":")[1]), verifyingContract: chain.usdc as `0x${string}` }, primaryType: "TransferWithAuthorization", types: { TransferWithAuthorization: [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name: name!, type: type! })) }, message: { ...a, ...v } as never, signature: seen.signature });
    assert.deepEqual([await good({}), await good({ value: "20001" }), await good({ to: account.address })], [true, false, false]);
  });
  test("keeps the owner's limits, and tells a no from a silence", async () => {
    const l = limits();
    await assert.rejects(send({ units: 20_001n }, l), /over the \$0\.02 limit per call/);
    await send({}, l);
    await assert.rejects(send({}, l), /daily limit/);
    await assert.rejects(send({}, { ...limits(), stopped: true }), /stop switch/);
    assert.deepEqual(await send({ facilitator: { ...facilitator, verify: async () => ({ isValid: false, invalidReason: "insufficient_funds" }) } }), { state: "refused", why: "insufficient_funds" });
    assert.deepEqual(await send({ facilitator: { ...facilitator, settle: async () => { throw new Error("socket closed"); } } }), { state: "quiet" });
    await assert.rejects(send({ facilitator: { ...facilitator, getSupported: async () => { throw new Error("down"); } } }), /Nothing was paid/);
  });
});

describe("Guard stamps its own record", () => {
  test("as often as the owner says, and only when there is something new", async () => {
    (globalThis as { AIGO?: object }).AIGO ??= { site: "https://aigo.test", chain: "base-sepolia", payTo: "0x000000000000000000000000000000000000dEaD", run: "aigo" };
    process.env.AIGO_HOME = folder();
    const { RecordStamper } = await import("../web/stamp-file.ts");
    let now = 0, lines = 0, last: number | undefined, paid = 0, broken = "";
    const said: string[] = [], s = new RecordStamper({ hours: 6, now: () => now, lines: () => lines, last: () => last, say: (t) => said.push(t), stamp: async () => { if (broken) throw new Error(broken); paid++; last = now; return { paid: true, stamp: { transaction: "0x1" } as never }; } });
    const at = async (hour: number, l: number) => { now = hour * 3_600_000; lines = l; await s.look(); return paid; };
    assert.deepEqual([await at(0, 0), await at(1, 3), await at(2, 5), await at(6.9, 9), await at(7, 9), await at(30, 9), await at(31, 10)], [0, 1, 1, 1, 2, 2, 3]);
    broken = "Payment refused: it would bring today over the daily limit";
    assert.equal(await at(40, 12), 3); assert.match(s.text, /did not work: Payment refused/);
    await at(40.5, 12); assert.equal(said.length, 4); // no second try within the hour
    broken = "";
    assert.equal(await at(41, 12), 4); assert.match(s.text, /every 6 hours[\s\S]*Last stamp/);
    // Two looks at once pay once.
    now = 60 * 3_600_000; lines = 13; await Promise.all([s.look(), s.look()]); assert.equal(paid, 5);
    for (const hours of [0, 0.5, NaN, 721]) assert.throws(() => new RecordStamper({ hours, stamp: async () => { throw new Error(); }, lines: () => 0, last: () => undefined }), /1 to 720/);
  });
});
