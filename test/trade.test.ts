import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { approveKey, listCrypto, listStocks, readStatuses, send, snapshot } from "../web/desk.ts";
import { PlanError, planClose, planEntry, planExits, type Caps, type Perp, type Snapshot, type Ticket } from "../web/orders.ts";

const BTC: Perp = { index: 0, name: "BTC", label: "BTC", group: "crypto", szDecimals: 5, maxLeverage: 40 };
const DOGE: Perp = { index: 12, name: "DOGE", label: "DOGE", group: "crypto", szDecimals: 0, maxLeverage: 10 };
const CAPS: Caps = { maxPositionUsd: 50, maxLeverage: 3 };
const now = (o: Partial<Snapshot> = {}): Snapshot => ({ mark: 45000, available: { long: 100, short: 100 }, leverage: { value: 20, isolated: false }, position: undefined, waitingUsd: 0, ...o });
const ticket = (o: Partial<Ticket> = {}): Ticket => ({ side: "long", type: "market", usd: 45, leverage: 3, ...o });
const refuses = (fn: () => unknown, why: RegExp) => assert.throws(fn, (e) => e instanceof PlanError && why.test(e.message));

describe("planning an order", () => {
  test("market long: buys, fills or cancels, at most 1% worse", () => {
    const p = planEntry(BTC, ticket(), now(), CAPS);
    assert.deepEqual({ ...p.orders[0], c: "" }, { a: 0, b: true, p: "45450", s: "0.001", r: false, t: { limit: { tif: "Ioc" } }, c: "" });
    assert.equal(p.setLeverage, 3);
    assert.equal(p.margin, 15);
    assert.ok(p.liquidation! > 30000 && p.liquidation! < 31000);
  });
  test("market short sells below the mark", () => {
    const p = planEntry(BTC, ticket({ side: "short" }), now(), CAPS);
    assert.equal(p.orders[0].b, false);
    assert.equal(p.orders[0].p, "44550");
    assert.ok(p.liquidation! > 45000);
  });
  test("size is rounded down, never up", () => {
    const p = planEntry(DOGE, ticket({ usd: 20 }), now({ mark: 0.123456 }), CAPS);
    assert.equal(p.orders[0].s, "162");
    assert.ok(p.usd <= 20);
  });
  test("limit orders wait at the typed price, and a clear typo is refused", () => {
    const p = planEntry(BTC, ticket({ type: "limit", limitPrice: 44000 }), now(), CAPS);
    assert.deepEqual([p.orders[0].p, p.orders[0].t], ["44000", { limit: { tif: "Gtc" } }]);
    refuses(() => planEntry(BTC, ticket({ type: "limit", limitPrice: 54000 }), now(), CAPS), /1% worse/);
    refuses(() => planEntry(BTC, ticket({ type: "limit" }), now(), CAPS), /Limit price/);
  });
  test("stop loss and take profit go out with the order and can only reduce", () => {
    const p = planEntry(BTC, ticket({ stop: 43000, target: 48000 }), now(), CAPS);
    assert.equal(p.grouping, "normalTpsl");
    const [, tp, sl] = p.orders;
    assert.deepEqual(tp, { a: 0, b: false, p: "43200", s: "0.001", r: true, t: { trigger: { isMarket: true, triggerPx: "48000", tpsl: "tp" } } });
    assert.deepEqual(sl, { a: 0, b: false, p: "38700", s: "0.001", r: true, t: { trigger: { isMarket: true, triggerPx: "43000", tpsl: "sl" } } });
    const short = planEntry(BTC, ticket({ side: "short", stop: 46000 }), now(), CAPS).orders[1]!;
    assert.deepEqual([short.b, short.p], [true, "50600"]);
  });
  test("a stop on the wrong side, or past liquidation, is refused", () => {
    refuses(() => planEntry(BTC, ticket({ stop: 46000 }), now(), CAPS), /below/);
    refuses(() => planEntry(BTC, ticket({ side: "short", stop: 44000 }), now(), CAPS), /above/);
    refuses(() => planEntry(BTC, ticket({ target: 44000 }), now(), CAPS), /Take profit/);
    refuses(() => planEntry(BTC, ticket({ stop: 20000 }), now(), CAPS), /never run/);
  });
  test("the $50 and 3x limits count positions and waiting orders", () => {
    refuses(() => planEntry(BTC, ticket({ usd: 60 }), now(), CAPS), /limit is \$50/);
    refuses(() => planEntry(BTC, ticket({ usd: 45 }), now({ waitingUsd: 20 }), CAPS), /limit is \$50/);
    refuses(() => planEntry(BTC, ticket({ usd: 30 }), now({ position: { size: 0.001, leverage: 3, isolated: true } }), CAPS), /limit is \$50/);
    refuses(() => planEntry(BTC, ticket({ leverage: 4 }), now(), CAPS), /1x to 3x/);
    refuses(() => planEntry(BTC, ticket({ leverage: 2.5 }), now(), CAPS), /1x to 3x/);
  });
  test("bad numbers, small orders, missing margin and flips are refused", () => {
    for (const usd of [NaN, 0, -5, Infinity]) refuses(() => planEntry(BTC, ticket({ usd }), now(), CAPS), /Order size/);
    refuses(() => planEntry(BTC, ticket({ usd: 9 }), now(), CAPS), /smallest order/);
    refuses(() => planEntry(BTC, ticket(), now({ available: { long: 5, short: 100 } }), CAPS), /margin/);
    refuses(() => planEntry(BTC, ticket({ usd: 11 }), now({ mark: 0 }), CAPS), /market price/);
    refuses(() => planEntry(BTC, ticket({ usd: 11 }), now({ position: { size: -0.0001, leverage: 3, isolated: true } }), CAPS), /Close that position/);
    refuses(() => planEntry(BTC, ticket({ usd: 11 }), now({ position: { size: 0.0001, leverage: 20, isolated: false } }), CAPS), /cannot be added/);
  });
  test("closing sells the exact size, only reduces, and ignores the limits", () => {
    const p = planClose(BTC, "0.12345", 45000).orders[0];
    assert.deepEqual([p.b, p.s, p.r, p.p], [false, "0.12345", true, "43650"]);
    const s = planClose(BTC, "-0.5", 45000).orders[0];
    assert.deepEqual([s.b, s.s, s.r], [true, "0.5", true]);
    refuses(() => planClose(BTC, "0.0", 45000), /already closed/);
  });
  test("a stop can be added to an open position", () => {
    const p = planExits(BTC, "-0.001", 45000, 59000, 47000);
    assert.equal(p.grouping, "positionTpsl");
    assert.deepEqual([p.orders[0].b, p.orders[0].r], [true, true]);
    refuses(() => planExits(BTC, "0.001", 45000, null), /Fill in/);
  });
});

/** A pretend exchange that records requests and proves who signed each one. */
function fakeExchange(answer: (action: any) => unknown, info: (body: any) => unknown = () => ({})) {
  const sent: { action: any; signer: string; expiresAfter?: number }[] = [];
  return {
    sent,
    transport: {
      isTestnet: false,
      async request(endpoint: string, body: any): Promise<any> {
        if (endpoint === "info") return info(body);
        const { r, s, v } = body.signature;
        const hash = createL1ActionHash({ action: body.action, nonce: body.nonce, expiresAfter: body.expiresAfter });
        const signer = await recoverTypedDataAddress({
          domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
          types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
          primaryType: "Agent", message: { source: "a", connectionId: hash },
          signature: `${r}${s.slice(2)}${v.toString(16)}` as `0x${string}`,
        });
        sent.push({ action: body.action, signer, expiresAfter: body.expiresAfter });
        return answer(body.action);
      },
    } as any,
  };
}
const ok = { status: "ok", response: { type: "default" } };
const statuses = (...list: unknown[]) => ({ status: "ok", response: { type: "order", data: { statuses: list } } });
const filled = { filled: { totalSz: "0.001", avgPx: "45001", oid: 7 } };
const user = "0x000000000000000000000000000000000000dEaD" as const;
const agent = privateKeyToAccount(generatePrivateKey());
const noWait = async () => {};

describe("sending an order", () => {
  test("sets isolated leverage first, then sends one order signed by the tab key for mainnet", async () => {
    const x = fakeExchange((a) => (a.type === "order" ? statuses(filled) : ok));
    const out = await send(x.transport, agent, user, planEntry(BTC, ticket(), now(), CAPS), 0, noWait);
    assert.deepEqual(out, { state: "filled", text: "Filled 0.001 at 45001." });
    assert.deepEqual(x.sent.map((s) => s.action.type), ["updateLeverage", "order"]);
    assert.equal(x.sent[0]!.action.isCross, false);
    assert.ok(x.sent.every((s) => s.signer === agent.address));
    assert.ok(x.sent[1]!.expiresAfter! <= Date.now() + 15_000);
  });
  test("no order goes out when leverage cannot be set", async () => {
    const x = fakeExchange(() => ({ status: "err", response: "Cannot switch leverage type with open position." }));
    const out = await send(x.transport, agent, user, planEntry(BTC, ticket(), now(), CAPS), 0, noWait);
    assert.equal(out.state, "refused");
    assert.equal(x.sent.length, 1);
  });
  test("a filled order with a refused stop is reported as filled, with a warning", async () => {
    const x = fakeExchange((a) => (a.type === "order" ? statuses(filled, { error: "Invalid TP/SL price." }) : ok));
    const out = await send(x.transport, agent, user, planEntry(BTC, ticket({ stop: 43000 }), now(), CAPS), 0, noWait);
    assert.equal(out.state, "filled");
    assert.match(out.warning!, /Invalid TP\/SL/);
  });
  test("a lost answer is looked up, never sent twice", async () => {
    for (const [status, want] of [[{ status: "unknownOid" }, "refused"], [{ status: "order", order: { status: "filled" } }, "filled"]] as const) {
      const plan = planEntry(BTC, ticket(), now({ leverage: { value: 3, isolated: true } }), CAPS);
      let asked: any;
      const x = fakeExchange(() => { throw new Error("connection lost"); }, (b) => { asked = b; return status; });
      assert.equal((await send(x.transport, agent, user, plan, 0, noWait)).state, want);
      assert.equal(x.sent.length, 1);
      assert.equal(asked.oid, plan.cloid);
    }
  });
  test("an unreadable answer is never called a success", () => {
    for (const r of [undefined, {}, { status: "ok" }, statuses()]) assert.equal(readStatuses(r).state, "unknown");
    assert.equal(readStatuses({ status: "err", response: "User does not exist." }).state, "refused");
  });
  test("the approval names the tab key, lasts one day and is signed by the owner's wallet", async () => {
    const owner = privateKeyToAccount(generatePrivateKey());
    let body: any;
    await approveKey({ isTestnet: false, async request(_e: string, b: any) { body = b; return ok; } } as any, owner, agent.address, 1_800_000_000_000);
    assert.deepEqual([body.action.type, body.action.hyperliquidChain, body.action.agentAddress, body.action.agentName], ["approveAgent", "Mainnet", agent.address.toLowerCase(), "aigo valid_until 1800000000000"]);
  });
  test("asset ids survive delisted markets, and waiting orders are counted", async () => {
    const info = (b: any) => b.type === "meta" ? { universe: [{ name: "OLD", szDecimals: 1, maxLeverage: 5, isDelisted: true }, { name: "BTC", szDecimals: 5, maxLeverage: 40 }] }
      : b.type === "activeAssetData" ? { markPx: "45000", availableToTrade: ["10", "20"], leverage: { type: "cross", value: 20 } }
      : b.type === "clearinghouseState" ? b.dex ? { assetPositions: [] } : { assetPositions: [{ position: { coin: "BTC", szi: "-0.001", leverage: { type: "isolated", value: 2 } } }] }
      : b.dex ? [] : [{ coin: "BTC", reduceOnly: false, sz: "0.001", limitPx: "44000" }, { coin: "BTC", reduceOnly: true, sz: "1", limitPx: "1" }, { coin: "ETH", reduceOnly: false, sz: "1", limitPx: "1" }];
    const { transport } = fakeExchange(() => ok, info);
    const [btc] = await listCrypto(transport);
    assert.equal(btc!.index, 1);
    assert.deepEqual(await snapshot(transport, user, btc!), { mark: 45000, available: { long: 10, short: 20 }, leverage: { value: 20, isolated: false }, position: { size: -0.001, leverage: 2, isolated: true }, waitingUsd: 44 });
  });
  test("stocks get the asset id of their own book, and only live stocks and indices are listed", async () => {
    let collateralToken = 0;
    const info = (b: any) => b.type === "perpDexs" ? [null, { name: "abc" }, { name: "xyz" }]
      : b.type === "perpCategories" ? [["xyz:SP500", "indices"], ["xyz:GOLD", "commodities"], ["xyz:OLD", "stocks"], ["xyz:NVDA", "stocks"]]
      : b.type === "meta" && b.dex === "xyz" ? { collateralToken, universe: [{ name: "xyz:SP500", szDecimals: 3, maxLeverage: 50 }, { name: "xyz:GOLD", szDecimals: 4, maxLeverage: 25 }, { name: "xyz:OLD", szDecimals: 1, maxLeverage: 5, isDelisted: true }, { name: "xyz:NVDA", szDecimals: 3, maxLeverage: 10 }, { name: "xyz:NEW", szDecimals: 3, maxLeverage: 10 }] }
      : undefined;
    const { transport } = fakeExchange(() => ok, info);
    const stocks = await listStocks(transport);
    assert.deepEqual(stocks.map((p) => [p.label, p.group, p.index]), [["SP500", "indices", 120000], ["NVDA", "stocks", 120003]]);
    const plan = planEntry(stocks[1]!, ticket({ usd: 30, stop: 120 }), now({ mark: 135.57 }), CAPS);
    assert.deepEqual([plan.orders[0].a, plan.orders[0].s, plan.orders[0].p], [120003, "0.221", "136.92"]);
    refuses(() => planEntry(stocks[1]!, ticket({ usd: 30 }), now({ mark: 135.57, available: { long: 0, short: 0 } }), CAPS), /Unified account/);
    collateralToken = 5;
    await assert.rejects(listStocks(transport));
  });
  test("positions and orders on the stock book count too", async () => {
    const NVDA: Perp = { index: 110002, name: "xyz:NVDA", label: "NVDA", group: "stocks", szDecimals: 3, maxLeverage: 10 };
    const info = (b: any) => b.type === "activeAssetData" ? { markPx: "135", availableToTrade: ["10", "10"], leverage: { type: "isolated", value: 2 } }
      : b.type === "clearinghouseState" ? { assetPositions: b.dex === "xyz" ? [{ position: { coin: "xyz:NVDA", szi: "0.2", leverage: { type: "isolated", value: 2 } } }] : [] }
      : b.dex === "xyz" ? [{ coin: "xyz:NVDA", reduceOnly: false, sz: "0.1", limitPx: "130" }] : [{ coin: "NVDA", reduceOnly: false, sz: "9", limitPx: "130" }];
    const s = await snapshot(fakeExchange(() => ok, info).transport, user, NVDA);
    assert.deepEqual([s.position?.size, s.waitingUsd], [0.2, 13]);
    refuses(() => planEntry(NVDA, ticket({ usd: 12, leverage: 2 }), s, CAPS), /limit is \$50/);
  });
});
