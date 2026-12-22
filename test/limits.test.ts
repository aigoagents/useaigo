import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { reserve, spentToday, unitsToUsd, usdToUnits, type Limits, type Quote } from "../src/budget.ts";
import { sentUsdc } from "../src/funding.ts";
import { CHAINS } from "../src/network.ts";

const TEST = CHAINS["base-sepolia"], USDC = TEST.usdc, PAY_TO = "0x000000000000000000000000000000000000dEaD";
const limits = (o: Partial<Limits> = {}): Limits => ({
  chain: TEST, maxPerCall: usdToUnits("0.02"), maxPerDay: usdToUnits("0.25"), allowedPayTo: [PAY_TO], stopped: false,
  ledgerFile: path.join(mkdtempSync(path.join(tmpdir(), "aigo-")), "ledger.json"), ...o,
});
const quote = (o: Partial<Quote> = {}): Quote => ({ scheme: "exact", network: TEST.network, asset: USDC, amount: "10000", payTo: PAY_TO, maxTimeoutSeconds: 60, ...o });

describe("before anything is signed", () => {
  test("refuses outside the owner's limits, and books nothing", () => {
    for (const o of [{ stopped: true }, { allowedPayTo: [] }, { maxPerCall: 9_999n }, { maxPerDay: 9_999n }]) {
      const l = limits(o);
      assert.ok(reserve(quote(), l));
      assert.equal(spentToday(l.ledgerFile), 0n);
    }
  });
  test("the day's limit holds over many payments", () => {
    const l = limits({ maxPerDay: 25_000n });
    assert.equal(Array.from({ length: 6 }, () => reserve(quote(), l)).filter((why) => why === undefined).length, 2);
    assert.equal(spentToday(l.ledgerFile), 20_000n);
  });
  test("rejects wrong network, token, scheme, long validity and odd amounts", () => {
    for (const o of [{ network: "eip155:8453" }, { asset: PAY_TO }, { scheme: "upto" }, { maxTimeoutSeconds: 86_400 }, { maxTimeoutSeconds: NaN }, { amount: "0" }, { amount: "-1" }, { amount: "1.5" }])
      assert.ok(reserve(quote(o), limits()), JSON.stringify(o));
    assert.equal(reserve(quote(), limits()), undefined);
  });
  test("a damaged ledger blocks payment", () => {
    const l = limits();
    writeFileSync(l.ledgerFile, "{oops");
    assert.throws(() => reserve(quote(), l));
  });
  test("money conversion", () => {
    assert.equal(usdToUnits("0.001"), 1000n);
    assert.equal(unitsToUsd(13_000n), "$0.013");
    assert.equal(unitsToUsd(250_000n), "$0.25");
    for (const bad of ["", "-1", "1e3", "0.0000001", "NaN"]) assert.throws(() => usdToUnits(bad));
  });
});

test("finds a USDC transfer between two wallets, newest blocks first, and gives up after a while", async () => {
  const run = async (hitAt: number) => {
    const asked: any[] = [];
    const found = await sentUsdc(CHAINS.base, PAY_TO, USDC, (async (_u: string, o: RequestInit) => {
      const { method, params } = JSON.parse(String(o.body)); if (method === "eth_blockNumber") return Response.json({ result: "0x989680" });
      asked.push(params[0]); return Response.json({ result: asked.length === hitAt ? [{}] : [] });
    }) as typeof fetch);
    return { found, asked };
  };
  const hit = await run(2);
  assert.ok(hit.found && hit.asked.length === 2 && Number(hit.asked[0].fromBlock) === Number(hit.asked[1].toBlock) + 1);
  assert.ok(Number(hit.asked[0].toBlock) - Number(hit.asked[0].fromBlock) < 50_000);
  const none = await run(0);
  assert.ok(!none.found && none.asked.length === 40);
});
