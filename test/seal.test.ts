import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Purse } from "../src/purse.ts";
import { answerIsSigned, b64, checkKeys, fingerprint, identityFrom, newSealKey, openSealed, sealFor, signAnswer, signKeys, unb64, type Keys } from "../src/seal.ts";
import { blindPack, markOf, markPack, PACK, readBlinded, ticketKeys } from "../src/tickets.ts";

const seed = (n: number) => new Uint8Array(32).fill(n);
const flip = (s: string) => { const b = unb64(s); b[b.length - 1]! ^= 1; return b64(b); };
const me = identityFrom(seed(1)), shop = ticketKeys(seed(2)), lock = newSealKey();
const keys = (o: Partial<Keys["seal"]> = {}): Keys => ({
  seal: { id: "k1", algorithm: "", publicKey: b64(lock.publicKey), expires: new Date(Date.now() + 3_600_000).toISOString(), ...o },
  tickets: { algorithm: "", publicKey: b64(shop.publicKey), ...PACK },
});
const mine = await fingerprint(b64(me.publicKey));

describe("sealed questions", () => {
  test("only the holder of the key reads the question, and only the sender reads the answer", async () => {
    const q = { query: { coin: "BTC", side: "buy", usd: "25000" } };
    const { envelope, openReply } = await sealFor(keys().seal, "depth", q);
    assert.ok(!Buffer.from(envelope.box, "base64").includes("BTC"));
    const { value, reply } = await openSealed(lock.secretKey, "depth", envelope);
    assert.deepEqual(value, q);
    const answer = await reply({ body: "42" });
    assert.deepEqual(await openReply(answer), { body: "42" });
    await assert.rejects((await sealFor(keys().seal, "depth", q)).openReply(answer));
    await assert.rejects(openReply({ box: flip(answer.box) }));
  });
  test("a changed envelope, another product or another key opens nothing", async () => {
    const { envelope: e } = await sealFor(keys().seal, "depth", { query: {} });
    for (const bad of [{ ...e, box: flip(e.box) }, { ...e, enc: flip(e.enc) }, { ...e, key: "k2" }, { ...e, enc: "AAAA" }]) await assert.rejects(openSealed(lock.secretKey, "depth", bad));
    await assert.rejects(openSealed(lock.secretKey, "data", e));
    await assert.rejects(openSealed(newSealKey().secretKey, "depth", e));
  });
  test("short and long questions are the same size on the wire", async () => {
    const size = async (coin: string) => JSON.stringify((await sealFor(keys().seal, "depth", { query: { coin } })).envelope).length;
    assert.equal(await size("S"), await size("xyz:SOMETHINGLONG123"));
  });
});

describe("aigo's identity", () => {
  test("keys count only when the known aigo signed them and they are fresh", async () => {
    const good = signKeys(keys(), me);
    assert.equal((await checkKeys(good, mine)).seal.id, "k1");
    await assert.rejects(checkKeys(signKeys(keys(), identityFrom(seed(9))), mine), /not the aigo/);
    await assert.rejects(checkKeys({ ...signKeys(keys(), identityFrom(seed(9))), identity: good.identity }, mine), /not signed/);
    await assert.rejects(checkKeys({ ...good, signed: good.signed.replace("k1", "k2") }, mine), /not signed/);
    await assert.rejects(checkKeys(signKeys(keys({ expires: new Date(Date.now() - 1).toISOString() }), me), mine), /out of date/);
  });
  test("a signed answer cannot be changed, moved to another signer or passed off as keys", () => {
    const id = b64(me.publicKey), sig = signAnswer("{\"a\":1}", me.secretKey);
    assert.ok(answerIsSigned("{\"a\":1}", sig, id));
    assert.ok(!answerIsSigned("{\"a\":2}", sig, id) && !answerIsSigned("{\"a\":1}", flip(sig), id) && !answerIsSigned("{\"a\":1}", sig, b64(identityFrom(seed(9)).publicKey)) && !answerIsSigned("x", "", id));
    const k = signKeys(keys(), me);
    assert.ok(!answerIsSigned(k.signed, k.signature, id));
  });
});

describe("tickets", () => {
  test("what aigo marks and what is spent later have nothing in common, and both ways of marking agree", () => {
    const pack = blindPack(), got = pack.finish(markPack(shop, readBlinded(pack.blinded)), b64(shop.publicKey));
    assert.equal(got.length, 20);
    for (const t of got) {
      assert.equal(t.o, b64(markOf(shop.secretKey, unb64(t.i))));
      assert.ok(!pack.blinded.includes(t.i) && !pack.blinded.includes(t.o));
    }
  });
  test("the buyer notices marks made with another key, or a changed mark", () => {
    const pack = blindPack(), points = readBlinded(pack.blinded), pub = b64(shop.publicKey);
    assert.throws(() => pack.finish(markPack(ticketKeys(seed(8)), points), pub));
    // One buyer's tickets marked with a special key, the proof made with the right one.
    const honest = markPack(shop, points), special = markPack(ticketKeys(seed(8)), points);
    assert.throws(() => pack.finish({ ...honest, evaluated: [special.evaluated[0]!, ...honest.evaluated.slice(1)] }, pub));
    assert.throws(() => pack.finish({ ...honest, evaluated: honest.evaluated.slice(1) }, pub), /Wrong number/);
  });
  test("only a full pack of proper points is marked", () => {
    const { blinded } = blindPack();
    for (const bad of [undefined, [], blinded.slice(1), [...blinded, blinded[0]], [...blinded.slice(1), blinded[1]], [...blinded.slice(1), b64(new Uint8Array(32))], [...blinded.slice(1), b64(seed(255))], [...blinded.slice(1), 5]]) assert.throws(() => readBlinded(bad));
  });
  test("the purse gives each ticket once, or none when there are too few", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "purse-")), "a/tickets.json"), p = new Purse(file), t = (n: number) => ({ i: String(n), o: "" });
    assert.equal(p.left(), 0); assert.equal(p.take(1), undefined); assert.ok(!existsSync(file));
    p.add([t(1), t(2), t(3)]);
    assert.deepEqual(new Purse(file).take(2), [t(1), t(2)]);
    assert.equal(p.take(2), undefined); assert.equal(p.left(), 1);
    writeFileSync(`${file}.lock`, ""); assert.throws(() => p.take(1), /locked/);
    writeFileSync(file, "{oops"); assert.throws(() => p.left(), /damaged/);
  });
});
