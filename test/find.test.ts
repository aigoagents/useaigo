import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Finder, findShops, readEntry } from "../src/find.ts";
import { CHAINS } from "../src/network.ts";

const chain = CHAINS.base, SELLER = "0x000000000000000000000000000000000000dEaD", OTHER = "0x000000000000000000000000000000000000bEEF";
const quote = (o = {}) => ({ scheme: "exact", network: chain.network, asset: chain.usdc, amount: "2000", payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...o });
const entry = (o = {}) => ({ resource: "https://api.weather.com/now", type: "http", accepts: [quote()], serviceName: "Weather", description: "The weather now", lastUpdated: "2026-12-01T00:00:00Z", extensions: { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { city: "Oslo" } } } } }, quality: { l30DaysTotalCalls: 12, l30DaysUniquePayers: 3, lastCalledAt: "2026-12-20T00:00:00Z" }, ...o });
const catalogs = (coinbase: unknown, payai: unknown) => {
  const asked: string[] = [];
  const get = (async (at: string) => { asked.push(at); const body = at.includes("cdp.coinbase") ? coinbase : payai; if (body instanceof Error) throw body; return new Response(JSON.stringify({ resources: body })); }) as unknown as typeof fetch;
  return { get, asked };
};

describe("finding sellers", () => {
  test("reads an entry", () => {
    assert.deepEqual(readEntry(entry(), "Coinbase", chain), { url: "https://api.weather.com/now", method: "GET", name: "Weather", says: "The weather now", priceUsd: "0.002", payTo: SELLER, example: { city: "Oslo" }, last30Days: { calls: 12, payers: 3 }, lastSeen: "2026-12-20T00:00:00.000Z", listedBy: ["Coinbase"] });
  });
  test("cleans what strangers wrote", () => {
    const f = readEntry(entry({ serviceName: "\u001b[31mBig\u202e  shop\n", description: "a".repeat(900) }), "PayAI", chain)!;
    assert.equal(f.name, "[31mBig shop");
    assert.equal(f.says.length, 220);
    assert.equal(readEntry(entry({ extensions: { bazaar: { info: { input: { queryParams: { q: "x".repeat(900) } } } } } }), "PayAI", chain)!.example, undefined);
  });
  test("leaves out what cannot be bought safely from here", () => {
    for (const resource of ["http://api.weather.com/now", "https://localhost/x", "https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/latest", "https://router.lan/x", "https://user:pw@api.weather.com/", "https://api.weather.com:8443/", "javascript:alert(1)", 7]) assert.equal(readEntry(entry({ resource }), "PayAI", chain), undefined, String(resource));
    for (const accepts of [[], undefined, [quote({ network: "eip155:1" })], [quote({ asset: OTHER })], [quote({ scheme: "upto" })], [quote({ extra: { assetTransferMethod: "permit2" } })], [quote({ amount: "-1" })], [quote({ payTo: "me" })]]) assert.equal(readEntry(entry({ accepts }), "PayAI", chain), undefined);
    assert.equal(readEntry(entry({ extensions: { bazaar: { info: { input: { type: "mcp", toolName: "x" } } } } }), "PayAI", chain), undefined);
  });
  test("asks both, joins the same seller, keeps the first receiver", async () => {
    const { get, asked } = catalogs([entry(), entry({ resource: "https://a.weather.com/a", accepts: [quote({ amount: "90000" })] })], [entry({ quality: undefined }), entry({ resource: "https://b.weather.com/b" }), null, { resource: 1 }]);
    const { shops, silent } = await findShops("weather  now", chain, {}, get);
    assert.deepEqual(shops.map((s) => [s.url, s.listedBy.join()]), [["https://api.weather.com/now", "Coinbase,PayAI"], ["https://a.weather.com/a", "Coinbase"], ["https://b.weather.com/b", "PayAI"]]);
    assert.deepEqual([shops[0]!.last30Days?.payers, silent.length, asked.length], [3, 0, 2]);
    assert.ok(asked.every((a) => a.includes("query=weather+now")));
    const swapped = await findShops("weather", chain, {}, catalogs([entry()], [entry({ accepts: [quote({ payTo: OTHER })] })]).get);
    assert.deepEqual(swapped.shops.map((s) => [s.payTo, s.listedBy.join()]), [[SELLER, "Coinbase"]]);
    assert.equal((await findShops("weather", chain, { maxUsd: "0.01" }, get)).shops.some((s) => s.priceUsd === "0.09"), false);
  });
  test("one silent catalog is said, two are an error", async () => {
    assert.deepEqual((await findShops("weather", chain, {}, catalogs([entry()], new Error("down")).get)).silent, ["PayAI"]);
    await assert.rejects(findShops("weather", chain, {}, catalogs(new Error("x"), new Error("y")).get), /did not answer/);
    await assert.rejects(findShops(" ", chain), /what you are looking for/);
    await assert.rejects(findShops("weather", chain, { limit: 50 }), /1 to 20/);
  });
  test("remembers an answer for a while and has a ceiling", async () => {
    const { get, asked } = catalogs([entry()], []), f = new Finder(chain, get);
    await f.find("weather"); await f.find(" Weather ");
    assert.equal(asked.length, 2);
    for (let i = 0; i < 59; i++) await f.find(`weather ${i}`);
    await assert.rejects(f.find("one more"), /Too many searches/);
  });
});
