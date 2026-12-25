import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { encodePaymentSignatureHeader, decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { usdToUnits, type Limits } from "../src/budget.ts";
import { CHAINS } from "../src/network.ts";
import { asText, buyFrom, offerOf, shopsOf } from "../src/shops.ts";
import { checkWare, openTill, readSales, sumSales, type Sale, type Till, type TillOptions } from "../src/till.ts";

const chain = CHAINS.base, SELLER = "0x000000000000000000000000000000000000dEaD" as const, key = generatePrivateKey(), buyer = privateKeyToAccount(key).address.toLowerCase();
const TX = `0x${"ab".repeat(32)}`;

/** Does what the real service does without a chain: checks the buyer's signature and takes each one once. */
const taken = new Set<string>();
let verdict: "ok" | "quiet" | "refuse" = "ok", settles = 0;
const facilitator: FacilitatorClient = {
  async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: chain.network }], extensions: ["bazaar"], signers: {} } as never; },
  async verify(p, q) {
    const a = (p.payload as any).authorization;
    const good = await verifyTypedData({ address: a.from, signature: (p.payload as any).signature, primaryType: "TransferWithAuthorization",
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: chain.usdc },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) } });
    const fits = good && a.to.toLowerCase() === q.payTo.toLowerCase() && a.value === q.amount && !taken.has(a.nonce);
    return { isValid: fits, payer: a.from, ...(!fits && { invalidReason: "invalid" }) } as never;
  },
  async settle(p) {
    settles++;
    const { nonce, from } = (p.payload as any).authorization;
    if (verdict === "refuse" || taken.has(nonce)) return { success: false, errorReason: "insufficient_funds", transaction: "", network: chain.network } as never;
    taken.add(nonce);
    return { success: true, transaction: TX, network: chain.network, payer: from } as never;
  },
};

let heard: { url: string; headers: Record<string, unknown>; body: string }[] = [], program = "", answerWith = 200;
const own = createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  heard.push({ url: req.url!, headers: req.headers, body });
  if (req.url === "/moved") return void res.writeHead(302, { location: "/now" }).end();
  res.writeHead(answerWith, { "content-type": "application/json", "x-secret": "inside" }).end(JSON.stringify({ sun: true, body }));
});
before(async () => { await new Promise<void>((r) => own.listen(0, "127.0.0.1", r)); program = `http://127.0.0.1:${(own.address() as AddressInfo).port}`; });
after(() => own.close());

const open: Till[] = [];
let sales: Sale[] = [], troubles: string[] = [], seen: "yes" | "no" = "yes";
const box = async (o: Partial<TillOptions> = {}) => {
  const t = await openTill({ wares: [{ from: `${program}/now`, price: "0.01", about: "Says if the sun is out", example: { city: "Oslo" } }], payTo: SELLER, chain, port: 0, facilitator, seen: async () => seen, onSale: (s) => sales.push(s), onTrouble: (x) => troubles.push(x), ...o });
  open.push(t);
  return t;
};
beforeEach(() => { heard = []; sales = []; troubles = []; seen = "yes"; verdict = "ok"; settles = 0; answerWith = 200; });
after(() => Promise.all(open.map((t) => t.close())));

const limits = (at: string): Limits => { const l = { chain, maxPerCall: usdToUnits("0.02"), maxPerDay: usdToUnits("0.25"), allowedPayTo: [], stopped: false, ledgerFile: path.join(mkdtempSync(path.join(tmpdir(), "aigo-till-")), "ledger.json") }; shopsOf(l).allow(at, [SELLER]); return l; };
const sign = async (url: string, method = "GET", change = (x: any) => x) => {
  const bill = decodePaymentRequiredHeader((await fetch(url, { method })).headers.get("payment-required")!);
  return { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(change(await new x402Client().register(chain.network, new ExactEvmScheme(privateKeyToAccount(key))).createPaymentPayload(bill))) };
};

describe("the coin box", () => {
  test("aigo's own buyer buys from it, and the sale is written down", async () => {
    const salesFile = path.join(mkdtempSync(path.join(tmpdir(), "aigo-sales-")), "sales.jsonl"), t = await box({ salesFile, name: "Sun" });
    const offer = await offerOf({ url: `${t.address}/now` }, chain);
    assert.deepEqual([offer.price, offer.payTo, offer.description, heard.length], [10_000n, [SELLER], "Says if the sun is out", 0]);
    const got = await buyFrom({ url: `${t.address}/now?city=Rome` }, key, limits(t.address), "aigo");
    assert.equal(JSON.parse(asText(got)!).sun, true);
    assert.deepEqual(got.paid, { usd: "$0.01", transaction: TX });
    assert.deepEqual([heard[0]!.url, heard[0]!.headers["x-aigo-payer"], heard[0]!.headers["x-aigo-paid"], heard[0]!.headers["payment-signature"]], ["/now?city=Rome", buyer, "0.01", undefined]);
    await new Promise((r) => setTimeout(r, 20));
    const book = readSales(salesFile, chain.network);
    assert.deepEqual([book.length, book[0]!.outcome, book[0]!.payer, book[0]!.seen], [1, "paid", buyer, "yes"]);
    const sum = sumSales(book);
    assert.deepEqual([sum.sales, sum.earned, sum.buyers, sum.salesToday], [1, "$0.01", 1, 1]);
    assert.doesNotMatch(readFileSync(salesFile, "utf8"), /Rome|signature/);
  });
  test("nobody gets in without paying, and a payer cannot be made up", async () => {
    const t = await box();
    const bare = await fetch(`${t.address}/now`);
    assert.equal(bare.status, 402);
    for (const h of ["x", Buffer.from("{}").toString("base64"), Buffer.from('{"x402Version":2,"accepted":null,"payload":null}').toString("base64")]) assert.equal((await fetch(`${t.address}/now`, { headers: { "PAYMENT-SIGNATURE": h } })).status, 402);
    for (const change of [(p: any) => ({ ...p, accepted: { ...p.accepted, amount: "1" } }), (p: any) => ({ ...p, payload: { ...p.payload, authorization: { ...p.payload.authorization, value: "1" } } }), (p: any) => ({ ...p, payload: { ...p.payload, authorization: { ...p.payload.authorization, from: SELLER } } })])
      assert.equal((await fetch(`${t.address}/now`, { headers: await sign(`${t.address}/now`, "GET", change) })).status, 402);
    assert.deepEqual([heard.length, settles], [0, 0]);
    await fetch(`${t.address}/now`, { headers: { ...await sign(`${t.address}/now`), "x-aigo-payer": "0xfake", "x-aigo-paid": "999" } });
    assert.deepEqual([heard[0]!.headers["x-aigo-payer"], heard[0]!.headers["x-aigo-paid"]], [buyer, "0.01"]);
  });
  test("one signature buys one answer, also at the same moment", async () => {
    const t = await box(), headers = await sign(`${t.address}/now`);
    const both = await Promise.all([1, 2, 3].map(() => fetch(`${t.address}/now`, { headers })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 402, 402]);
    assert.equal((await fetch(`${t.address}/now`, { headers })).status, 402);
    assert.deepEqual([heard.length, settles], [1, 1]);
  });
  test("a program that fails costs the buyer nothing", async () => {
    const t = await box({ wares: [{ from: `${program}/now`, price: "0.01", about: "Says if the sun is out" }, { from: `${program}/moved`, price: "0.01", about: "Sends people somewhere else" }] });
    answerWith = 500;
    const headers = await sign(`${t.address}/now`), broken = await fetch(`${t.address}/now`, { headers });
    assert.deepEqual([broken.status, settles], [502, 0]);
    answerWith = 422;
    assert.deepEqual([(await fetch(`${t.address}/now`, { headers })).status, settles], [422, 0]);
    answerWith = 200;
    const fine = await fetch(`${t.address}/now`, { headers }); // the same signature is still good
    assert.deepEqual([fine.status, settles, fine.headers.get("x-secret")], [200, 1, null]);
    assert.equal((await fetch(`${t.address}/moved`, { headers: await sign(`${t.address}/moved`) })).status, 502);
  });
  test("a payment that fails gets no answer", async () => {
    const t = await box(); verdict = "refuse";
    const res = await fetch(`${t.address}/now`, { headers: await sign(`${t.address}/now`) });
    assert.equal(res.status, 402);
    assert.doesNotMatch(await res.text(), /"sun"/);
    assert.deepEqual([sales[0]!.outcome, sales[0]!.why], ["refused", "insufficient_funds"]);
  });
  test("stops selling when Base does not show the money twice", async () => {
    const t = await box(); seen = "no";
    for (let i = 0; i < 2; i++) { assert.equal((await fetch(`${t.address}/now`, { headers: await sign(`${t.address}/now`) })).status, 200); await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(t.closed(), true);
    assert.equal((await fetch(`${t.address}/now`)).status, 503);
    assert.match(troubles.at(-1)!, /stopped selling/);
  });
  test("a function can answer, with a JSON body", async () => {
    const t = await box({ wares: [{ path: "/shout", method: "POST", price: "0.001", about: "Writes it in capitals", example: { text: "hola" }, answer: ({ body, payer }) => { const { text } = body as { text?: string }; if (!text) throw new Error("no text"); return { text: text.toUpperCase(), payer }; } }] });
    const got = await buyFrom({ url: `${t.address}/shout`, body: '{"text":"hola"}' }, key, limits(t.address), "aigo");
    assert.deepEqual(JSON.parse(asText(got)!), { text: "HOLA", payer: buyer });
    const headers = { ...await sign(`${t.address}/shout`, "POST"), "content-type": "application/json" };
    assert.equal((await fetch(`${t.address}/shout`, { method: "POST", headers, body: "{" })).status, 400);
    assert.equal((await fetch(`${t.address}/shout`, { method: "POST", headers, body: "{}" })).status, 502);
    assert.equal((await fetch(`${t.address}/shout`, { method: "POST", headers, body: "x".repeat(1_000_001) })).status, 413);
    for (let i = 0; i < 15; i++) assert.match(await (await fetch(`${t.address}/shout`, { method: "POST", headers, body: "x".repeat(5_000_000) })).text(), /larger than 1 MB/); // the reason arrives every time
    assert.equal(settles, 1);
    assert.equal((await fetch(`${t.address}/shout`)).status, 405);
  });
  test("shows its list, and names its public address in the price", async () => {
    const t = await box({ url: "https://shop.example.com", wares: [{ from: `${program}/now`, price: "0.01", about: "Says if the sun is out", example: { city: "Oslo" } }, { path: "/shout", method: "POST", price: "0.001", about: "Writes it in capitals", example: { text: "hola" }, answer: () => 1 }] });
    const list = await (await fetch(t.address)).json() as any;
    assert.deepEqual([list.payment.payTo, list.sells.map((s: any) => s.url), list.sells[1].example], [SELLER, ["https://shop.example.com/now", "https://shop.example.com/shout"], { text: "hola" }]);
    for (const [at, method] of [["/now", "GET"], ["/shout", "POST"]] as const) {
      const bill = decodePaymentRequiredHeader((await fetch(t.address + at, { method })).headers.get("payment-required")!);
      assert.equal(bill.resource?.url, `https://shop.example.com${at}`);
      assert.equal((bill.extensions!.bazaar as any).info.input.method, method);
    }
    assert.equal((await fetch(`${t.address}/other`)).status, 404);
  });
  test("says what is wrong before it opens", async () => {
    const ware = { from: "http://localhost:1/x", price: "0.01", about: "Something useful" };
    for (const [bad, why] of [[{ price: "0.0001" }, /lowest/], [{ price: "free" }, /USD/], [{ price: "500" }, /highest/], [{ about: "x" }, /sentence/], [{ from: "http://example.com/x" }, /https/], [{ from: "http://localhost:1/" }, /path/], [{ from: "http://localhost:1/x?a=1" }, /after \?/], [{ from: undefined }, /source/], [{ method: "DELETE" }, /GET or POST/]] as const)
      assert.throws(() => checkWare({ ...ware, ...bad } as never), why);
    await assert.rejects(box({ payTo: "0x1" }), /not a wallet address/);
    await assert.rejects(box({ payTo: SELLER.replace("dE", "De") }), /every character/);
    await assert.rejects(box({ wares: [] }), /Nothing is for sale/);
    await assert.rejects(box({ url: "https://shop.example.com/x" }), /without a path/);
    await assert.rejects(box({ chain: CHAINS["base-sepolia"] }), /does not take payments|stays closed/);
  });
});
