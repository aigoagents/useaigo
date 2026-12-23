import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { spentToday, unitsToUsd, usdToUnits, type Limits } from "../src/budget.ts";
import { CHAINS } from "../src/network.ts";
import { asText, buyFrom, offerOf, purchasesFile, Shops, shopsOf, shopUrl, store } from "../src/shops.ts";

const chain = CHAINS.base, SELLER = "0x000000000000000000000000000000000000dEaD", THIEF = "0x000000000000000000000000000000000000bEEF";
const key = generatePrivateKey(), wallet = privateKeyToAccount(key).address;
const good = { scheme: "exact", network: chain.network, asset: chain.usdc, amount: "5000", payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };

/** A seller that can be told to cheat. */
let accepts: object[] = [good], act: (res: ServerResponse) => void, bill: object = {};
let visits = 0; const signed: any[] = [];
const ok = (res: ServerResponse) => { res.setHeader("content-type", "application/json"); res.end('{"hello":"there"}'); };
const settledHeader = (o = {}) => Buffer.from(JSON.stringify({ success: true, transaction: `0x${"ab".repeat(32)}`, network: chain.network, ...o })).toString("base64");
const shop = createServer(async (req: IncomingMessage, res) => {
  visits++;
  const header = req.headers["payment-signature"] as string | undefined;
  if (req.url === "/free") return ok(res);
  if (req.url === "/moved") return void res.writeHead(302, { location: "/buy" }).end();
  if (req.url === "/post" && req.method === "GET") return void res.writeHead(405).end();
  if (!header) return void res.writeHead(402, { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: "x", description: "Weather\n\u001b[31m now" }, accepts, ...bill })).toString("base64") }).end("{}");
  const p = JSON.parse(Buffer.from(header, "base64").toString("utf8")), a = p.payload.authorization;
  assert.ok(await verifyTypedData({ address: a.from, signature: p.payload.signature, primaryType: "TransferWithAuthorization",
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: chain.usdc },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) } }));
  signed.push(a);
  res.setHeader("payment-response", settledHeader());
  act(res);
});
let at = "";
before(async () => { await new Promise<void>((r) => shop.listen(0, r)); at = `http://localhost:${(shop.address() as AddressInfo).port}`; });
after(() => shop.close());
beforeEach(() => { accepts = [good]; act = ok; bill = {}; signed.length = 0; });

const limits = (o: Partial<Limits> = {}, approved = true): Limits => {
  const l = { chain, maxPerCall: usdToUnits("0.02"), maxPerDay: usdToUnits("0.25"), allowedPayTo: [], stopped: false, ledgerFile: path.join(mkdtempSync(path.join(tmpdir(), "aigo-shop-")), "ledger.json"), ...o };
  if (approved) shopsOf(l).allow(at, [SELLER]);
  return l;
};
const buy = (l: Limits, p = "/buy", o = {}) => buyFrom({ url: at + p, ...o }, key, l, "aigo");
const book = (l: Limits) => readFileSync(purchasesFile(l), "utf8").trim().split("\n").map((x) => JSON.parse(x));

describe("other shops", () => {
  test("shows a price for free, then buys, books and writes it down", async () => {
    const l = limits(), offer = await offerOf({ url: `${at}/buy` }, chain);
    assert.deepEqual([offer.price, offer.payTo, offer.description], [5000n, [SELLER], "Weather [31m now"]);
    assert.equal(signed.length, 0);
    const got = await buy(l);
    assert.equal(asText(got), '{"hello":"there"}');
    assert.deepEqual(got.paid, { usd: "$0.005", transaction: `0x${"ab".repeat(32)}` });
    assert.deepEqual([signed[0].from, signed[0].to, signed[0].value], [wallet, SELLER, "5000"]);
    assert.ok(Number(signed[0].validBefore) <= Date.now() / 1000 + 61);
    assert.equal(unitsToUsd(spentToday(l.ledgerFile)), "$0.005");
    assert.deepEqual([book(l)[0].outcome, book(l)[0].usd, book(l)[0].payTo], ["delivered", "$0.005", SELLER]);
  });
  test("a free page costs nothing, and POST-only shops are found", async () => {
    assert.equal((await buy(limits(), "/free")).paid, undefined);
    assert.deepEqual([(await offerOf({ url: `${at}/post` }, chain)).method, (await buy(limits(), "/post", { body: '{"q":1}' })).paid?.usd], ["POST", "$0.005"]);
  });
  test("a shop the owner did not approve is not even visited", async () => {
    const n = visits;
    await assert.rejects(buy(limits({}, false)), /not an approved shop.*aigo allow/);
    const l = limits();
    await assert.rejects(buyFrom({ url: at.replace("localhost", "127.0.0.1") + "/buy" }, key, l, "aigo"), /not an approved shop/);
    await assert.rejects(buy(limits({ stopped: true })), /stop switch/);
    assert.ok(shopsOf(l).remove(new URL(at).host) && !shopsOf(l).remove("nobody.example"));
    await assert.rejects(buy(l), /not an approved shop/);
    assert.equal(visits, n);
  });
  test("a bill the owner would not expect is never signed", async () => {
    const refuse = async (bad: object[], why: RegExp, l = limits()) => { accepts = bad; await assert.rejects(buy(l), why); assert.equal(spentToday(l.ledgerFile), 0n); };
    await refuse([{ ...good, payTo: THIEF }], /now wants the money at 0x0+bEEF/);
    await refuse([{ ...good, amount: "20001" }], /limit per call/);
    await refuse([{ ...good, amount: "-1" }], /not a valid amount/);
    await refuse([{ ...good, amount: "0" }], /not a valid amount/);
    await refuse([{ ...good, asset: THIEF }], /token/);
    await refuse([{ ...good, network: "eip155:1" }], /network/);
    await refuse([{ ...good, scheme: "upto" }], /scheme/);
    await refuse([{ ...good, maxTimeoutSeconds: 86_400 }], /valid for too long/);
    // Permit2 with a gas sponsor would make the library sign a permission over the whole balance.
    await refuse([{ ...good, extra: { ...good.extra, assetTransferMethod: "permit2" } }], /"permit2" is not allowed/);
    await refuse([], /no way to pay/);
    await refuse([null as unknown as object, { scheme: "exact" }], /no way to pay/);
    bill = { x402Version: 1 };
    await refuse([good], /cannot be read/);
    assert.equal(signed.length, 0);
  });
  test("picks the way to pay it may use, and the cheapest of them", async () => {
    accepts = [{ ...good, payTo: THIEF, amount: "1" }, { ...good, network: "eip155:1" }, { ...good, amount: "6000" }, good];
    assert.equal((await buy(limits())).paid?.usd, "$0.005");
    assert.equal(signed[0].to, SELLER);
  });
  test("shares the daily limit, also when many buy at once", async () => {
    const l = limits({ maxPerDay: 12_000n });
    const all = await Promise.allSettled(Array.from({ length: 6 }, () => buy(l)));
    assert.equal(all.filter((x) => x.status === "fulfilled").length, signed.length);
    assert.ok(signed.length <= 2 && spentToday(l.ledgerFile) <= 12_000n);
  });
  test("follows no redirect, and says what became of the money", async () => {
    await assert.rejects(buy(limits(), "/moved"));
    await assert.rejects(offerOf({ url: `${at}/moved` }, chain), /another address/);
    assert.equal(signed.length, 0);
    let l = limits();
    act = (res) => res.destroy();
    await assert.rejects(buy(l), /may have gone through/);
    assert.equal(book(l)[0].outcome, "unknown");
    l = limits();
    act = (res) => res.writeHead(500).end("broken");
    await assert.rejects(buy(l), /500: broken. It took the \$0.005 all the same/);
    l = limits();
    act = (res) => res.writeHead(402, { "payment-response": settledHeader({ success: false, errorReason: "insufficient_funds" }) }).end("{}");
    await assert.rejects(buy(l), /insufficient_funds. It reports no payment/);
    assert.equal(book(l)[0].outcome, "refused by the shop");
  });
  test("files are saved under a name of ours", async () => {
    const l = limits();
    act = (res) => { res.setHeader("content-type", "image/png"); res.setHeader("content-disposition", 'attachment; filename="../../evil.exe"'); res.end(Buffer.from([137, 80, 78, 71])); };
    const got = await buy(l), file = store(got, l);
    assert.equal(asText(got), undefined);
    assert.ok(file.endsWith(".png") && path.dirname(file) === path.join(path.dirname(l.ledgerFile), "bought"));
    assert.equal(readFileSync(file).length, 4);
    assert.ok(store({ ...got, contentType: "application/x-msdownload" }, l).endsWith(".bin"));
  });
  test("takes only safe addresses, and a damaged list stops everything", () => {
    for (const bad of ["http://example.com/x", "ftp://example.com", "https://me:pw@example.com", "example.com", "file:///etc/passwd"]) assert.throws(() => shopUrl(bad), bad);
    assert.equal(shopUrl("https://example.com:443/a#b").href, "https://example.com/a");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "aigo-list-")), "shops.json");
    writeFileSync(file, "{");
    assert.throws(() => new Shops(file).all(), /damaged/);
  });
});
