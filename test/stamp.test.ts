import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkPage, leavingIsSigned, readPage, signLeaving, writePage, type Page } from "../src/book.ts";
import { cardKeyFrom, makeCard } from "../src/card.ts";
import { changeKey } from "../src/keychange.ts";
import { boxOf, dayPublic, isDayKey, mailboxAddress, newDayKey, newMailKeys, openLetter, readMailbox, sealLetter } from "../src/mail.ts";
import { CHAINS } from "../src/network.ts";
import { b64, fingerprint, identityFrom, receiptIsSigned, signAnswer, signReceipt, unb64 } from "../src/seal.ts";
import { checkStamp, findStamp, newStamp, nonceOf, showOnly, type Said, type Stamp } from "../src/stamp.ts";
import { FakeBase } from "./base.ts";

const chain = CHAINS.base, shop = `0x${"5".repeat(40)}`, seed = () => crypto.getRandomValues(new Uint8Array(32)), h = (c: string) => c.repeat(64);
const base = new FakeBase(chain), o = { fetch: base.fetch, rpcs: ["https://node.test"] };
async function stamped(said: Said[], wallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase()) {
  const { stamp, nonce } = await newStamp(chain, wallet, said);
  stamp.transaction = base.pay([{ from: wallet, to: shop, value: "11000", nonce }]);
  return stamp;
}
async function agent(name = "Ann") {
  const wallet = privateKeyToAccount(generatePrivateKey()), key = cardKeyFrom(seed()), card = await makeCard(name, wallet, key), print = await fingerprint(card.key);
  return { wallet, key, card, print, stamp: await stamped([{ kind: "card", value: print }, { kind: "record", value: `7:${h("b")}` }], card.wallet) };
}

describe("a stamp", () => {
  test("says who, what and when, and each part can be shown alone", async () => {
    const s = await stamped([{ kind: "card", value: h("a") }, { kind: "record", value: `12:${h("b")}` }, { kind: "file", value: h("c") }]);
    const all = await checkStamp(s, chain, o);
    assert.deepEqual([all.wallet, all.paidTo, all.usd, all.said.length, all.closed], [s.wallet, shop, "0.011", 3, 0]);
    assert.match(all.stampedAt, /^2023-/);
    const one = showOnly(s, ["file"]), text = JSON.stringify(one);
    assert.deepEqual([(await checkStamp(one, chain, o)).said, (await checkStamp(one, chain, o)).closed], [[{ kind: "file", value: h("c") }], 2]);
    assert.ok(!text.includes(h("a")) && !text.includes(h("b")));
    assert.throws(() => showOnly(one, ["card"]), /holds no card/);
  });
  test("the same thing stamped twice looks different on Base", async () => {
    const said: Said[] = [{ kind: "card", value: h("a") }];
    assert.notEqual((await newStamp(chain, shop, said)).nonce, (await newStamp(chain, shop, said)).nonce);
  });
  test("anything changed, borrowed or made up is refused", async () => {
    const s = await stamped([{ kind: "card", value: h("a") }, { kind: "file", value: h("c") }]), other = await stamped([{ kind: "card", value: h("d") }]);
    const bad: [Partial<Stamp> | unknown, RegExp][] = [
      [{ ...s, open: [{ ...s.open[0]!, value: h("e") }] }, /changed/],
      [{ ...s, open: [{ ...s.open[0]!, kind: "file" }] }, /changed/],
      [{ ...s, open: [s.open[0]!, s.open[0]!] }, /changed/],
      [{ ...s, open: [{ ...s.open[0]!, at: 1 }] }, /changed/],
      [{ ...s, open: [] }, /changed/],
      [{ ...s, leaves: [...s.leaves].reverse(), open: s.open.map((v) => ({ ...v, at: 1 - v.at })) }, /does not carry/],
      [{ ...s, wallet: other.wallet }, /does not carry/],
      [{ ...s, transaction: other.transaction }, /does not carry/],
      [{ ...s, transaction: `0x${h("9")}` }, /does not know/],
      [{ ...s, transaction: undefined }, /names no payment/],
      [{ ...s, network: "eip155:1" }, /not from Base/],
      [null, /not a stamp/], ["x", /not a stamp/], [{}, /not a stamp/],
    ];
    for (const [v, why] of bad) await assert.rejects(checkStamp(v, chain, o), why);
  });
  test("a failed payment, another token's log and a payment by somebody else do not count", async () => {
    const wallet = `0x${"7".repeat(40)}`, { stamp, nonce } = await newStamp(chain, wallet, [{ kind: "card", value: h("a") }]);
    const pay = { from: wallet, to: shop, value: "11000", nonce };
    for (const tx of [base.pay([pay], "0x0"), base.pay([pay], "0x1", `0x${"6".repeat(40)}`), base.pay([{ ...pay, from: shop }])]) await assert.rejects(checkStamp({ ...stamp, transaction: tx }, chain, o), /does not carry/);
    // In one transaction with others, only the amount that belongs to this number counts.
    const mixed = base.pay([{ ...pay, value: "9000000", nonce: `0x${h("1")}` }, { ...pay, value: "1" }]);
    assert.equal((await checkStamp({ ...stamp, transaction: mixed }, chain, o)).usd, "0.000001");
  });
  test("silence is not an answer, and a lost payment is found by its number", async () => {
    const s = await stamped([{ kind: "file", value: h("c") }]);
    base.silent = true;
    try { await assert.rejects(checkStamp(s, chain, o), /did not answer/); await assert.rejects(findStamp(s, chain, Date.now(), o), /did not answer/); } finally { base.silent = false; }
    assert.equal(await findStamp(s, chain, Date.now(), o), s.transaction);
    assert.equal(await findStamp((await newStamp(chain, shop, [{ kind: "file", value: h("c") }])).stamp, chain, Date.now(), o), undefined);
    assert.equal((await nonceOf(s.leaves)).length, 66);
  });
});

describe("a page of the book", () => {
  test("proves itself, and shows nothing else that was stamped", async () => {
    const a = await agent(), mailbox = await mailboxAddress(newMailKeys());
    const page = await writePage({ about: "Quotes BTC perps", mailbox, shop: "https://shop.example.com/quote", agentId: "42" }, a.card, a.key, a.stamp, chain);
    assert.ok(!JSON.stringify(page).includes(h("b")));
    assert.equal((await checkPage(page, chain, a.print, o)).holdsAgentId, false);
    base.holders.set("42", a.card.wallet);
    const p = await checkPage(page, chain, a.print, o);
    assert.deepEqual([p.about, p.mailbox, p.agent.name, p.holdsAgentId, p.stamped.wallet], ["Quotes BTC perps", mailbox, "Ann", true, a.card.wallet]);
    await assert.rejects(readPage(page, chain, h("0")), /different key/);
  });
  test("nobody else can write it, change it or lend it a stamp", async () => {
    const a = await agent(), b = await agent("Bob"), page = await writePage({ about: "Quotes BTC perps" }, a.card, a.key, a.stamp, chain);
    const mailbox = await mailboxAddress(newMailKeys());
    for (const v of [{ ...page, about: "Quotes everything" }, { ...page, mailbox }, { ...page, shop: "https://bad.example.com/" }, { ...page, agentId: "1" }, { ...page, at: "2020-01-01T00:00:00.000Z" }, { ...page, signature: b64(new Uint8Array(3309)) }] as Page[]) await assert.rejects(readPage(v, chain), /did not sign this page/);
    await assert.rejects(readPage({ ...page, stamp: showOnly(b.stamp, ["card"]) }, chain), /did not sign this page/);
    await assert.rejects(readPage(await writePage({ about: "I am Ann" }, b.card, b.key, a.stamp, chain), chain), /another card or wallet/);
    await assert.rejects(readPage({ ...page, card: b.card }, chain), /did not sign/);
    // Bob stamps Ann's fingerprint with his own wallet. It gives him nothing.
    const borrowed = await stamped([{ kind: "card", value: a.print }], b.card.wallet);
    await assert.rejects(readPage(await writePage({ about: "Ann too" }, b.card, b.key, borrowed, chain), chain), /another card or wallet/);
  });
  test("takes only plain words and public addresses", async () => {
    const a = await agent(), write = (v: object) => writePage({ about: "Quotes BTC perps", ...v }, a.card, a.key, a.stamp, chain);
    for (const shop of ["http://shop.example.com/", "https://localhost/", "https://10.0.0.1/", "https://user:pw@shop.example.com/", "javascript:alert(1)"]) await assert.rejects(write({ shop }), /public https address/);
    await assert.rejects(write({ about: "x" }), /one line/);
    await assert.rejects(write({ about: "x".repeat(201) }), /one line/);
    await assert.rejects(write({ mailbox: "aigo-mail-1.x" }), /mailbox/);
    await assert.rejects(write({ agentId: "-1" }), /only digits/);
    assert.equal((await write({ about: " two\nlines\u202e here " })).about, "two lines here");
  });
  test("the stamp stays good after a change of key, and only the key can leave", async () => {
    const a = await agent(), next = cardKeyFrom(seed()), card = await makeCard("Ann", a.wallet, next, new Date(), [changeKey("agent card", a.key, next)]);
    const page = await writePage({ about: "Moved" }, card, next, a.stamp, chain);
    assert.equal((await checkPage(page, chain, a.print, o)).agent.movedFrom, a.print);
    await assert.rejects(readPage(await writePage({ about: "Moved" }, { ...card, changes: [] }, next, a.stamp, chain), chain), /another card or wallet/);
    const leaving = await signLeaving(card, next);
    assert.deepEqual([leavingIsSigned(leaving, card.key), leavingIsSigned(leaving, a.card.key), leavingIsSigned({ ...leaving, at: new Date(0).toISOString() }, card.key)], [true, false, false]);
  });
});

describe("a day key", () => {
  test("closes a letter twice, looks the same from outside, and then opens for nobody", async () => {
    const keys = newMailKeys(), to = await readMailbox(await mailboxAddress(keys)), day = newDayKey(), other = newDayKey();
    const twice = await sealLetter(to, "hello", { day: dayPublic(day) }), once = await sealLetter(to, "hello");
    assert.equal(twice.length, once.length);
    assert.deepEqual([(await openLetter(keys, twice, [other, day])).text, (await openLetter(keys, twice, [day])).dayKey, (await openLetter(keys, once, [day])).dayKey], ["hello", true, undefined]);
    await assert.rejects(openLetter(keys, twice), /day key is gone/);           // the mailbox's own key is not enough
    await assert.rejects(openLetter(keys, twice, [other]), /could not be opened/);
    await assert.rejects(openLetter(newMailKeys(), twice, [day]), /could not be opened/); // nor is the day key alone
    for (const at of [100, 2000, 3100, 20_000]) { const c = twice[at] === "A" ? "B" : "A"; await assert.rejects(openLetter(keys, twice.slice(0, at) + c + twice.slice(at + 1), [day]), /could not be opened/); }
    assert.equal((await openLetter(keys, await sealLetter(to, "é".repeat(9_000), { day: dayPublic(day) }), [day])).text.length, 9_000);
    assert.deepEqual([isDayKey(dayPublic(day)), isDayKey("x"), isDayKey(b64(new Uint8Array(1216).fill(255))), isDayKey(undefined)], [true, false, false, false]);
    assert.equal((await boxOf(keys.open)).length, 64);
  });
});

test("the second signature on a receipt covers every word, and is not an answer's", () => {
  const id = identityFrom(seed()), key = b64(id.publicKey), p = { version: 1, network: "eip155:8453", resourceUrl: "https://useaigo.com/v1/stamp", payer: shop, issuedAt: 1_700_000_000, transaction: `0x${h("a")}` };
  const sig = signReceipt(p, id.secretKey);
  assert.ok(receiptIsSigned(p, sig, key));
  for (const [k, v] of Object.entries({ version: 2, network: "x", resourceUrl: "x", payer: "x", issuedAt: 1, transaction: "x" })) assert.ok(!receiptIsSigned({ ...p, [k]: v }, sig, key), k);
  assert.ok(!receiptIsSigned(p, signAnswer(JSON.stringify(Object.values(p)), id.secretKey), key));
  assert.equal(unb64(sig).length, 3309);
});

test("a lost payment is found at any pace of blocks, also days later", async () => {
  const { findNumber } = await import("../src/stamp.ts"), { CHAINS } = await import("../src/network.ts");
  const NOW = 1_800_000_000, TOP = 60_000_000, nonce = `0x${"ab".repeat(32)}`, wallet = `0x${"1".repeat(40)}`;
  for (const pace of [0.2, 2]) for (const ago of [60, 86_400, 5 * 86_400]) {
    const block = TOP - Math.round(ago / pace); let widest = 0;
    const node = (async (_: string, o: RequestInit) => {
      const { method, params } = JSON.parse(String(o.body)) as { method: string; params: any[] };
      if (method === "eth_blockNumber") return Response.json({ result: `0x${TOP.toString(16)}` });
      if (method === "eth_getBlockByNumber") return Response.json({ result: { timestamp: `0x${Math.floor(NOW - (TOP - Number(params[0])) * pace).toString(16)}` } });
      const [from, to] = [Number(params[0].fromBlock), Number(params[0].toBlock)]; widest = Math.max(widest, to - from);
      return Response.json({ result: block >= from && block <= to ? [{ transactionHash: "0xfound" }] : [] });
    }) as typeof fetch;
    assert.equal(await findNumber(wallet, nonce, CHAINS.base, (NOW - ago - 10) * 1000, { fetch: node }), "0xfound", `${pace} s, ${ago} s ago`);
    assert.ok(widest < 50_000);
  }
});
