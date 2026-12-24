import assert from "node:assert/strict";





import { describe, test } from "node:test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import type { Account, Holding } from "../src/account.ts";
import { cardKeyFrom, checkCard, makeCard } from "../src/card.ts";
import { changeKey, follows, MOST_CHANGES } from "../src/keychange.ts";
import type { FundingHour, Market } from "../src/market.ts";
import { remember, stretches } from "../src/memory.ts";
import { b64, checkKeys, fingerprint, identityFrom, signKeys, type SignedKeys } from "../src/seal.ts";
import { NoRoom, whatIf, withTrade } from "../src/whatif.ts";
import { CAREFUL, Rules } from "../web/guard-rules.ts";
import { Plan, readPast, rehearse, type Hour, type Past } from "../web/rehearse.ts";

const market = (o: Partial<Market> = {}): Market => ({ coin: "BTC", market: "crypto", markPrice: 100, change24hPct: 0, fundingHourlyPct: 0.001, fundingAnnualPct: 8.76, openInterestUsd: 1, volume24hUsd: 1, maxLeverage: 50, ...o });
const HOUR = 3_600_000, T0 = Date.UTC(2026, 10, 1);
const near = (a: number, b: number, gap = 1e-6) => assert.ok(Math.abs(a - b) < gap, `${a} is not ${b}`);

describe("market memory", () => {
  const hot = 0.005, calm = 0.001; // 43.8% and 8.76% a year
  const past = (list: number[]): FundingHour[] => list.map((hourlyPct, i) => ({ time: T0 + i * HOUR, hourlyPct }));
  test("joins stretches a few calm hours apart, and keeps the two sides apart", () => {
    assert.deepEqual(stretches([40, 40, 5, 5, 5, 40]).map((s) => [s.side, s.hours]), [["longs", 6]]);
    assert.deepEqual(stretches([40, 40, 5, 5, 5, 5, 40]).map((s) => [s.side, s.hours]), [["longs", 2], ["longs", 1]]);
    assert.deepEqual(stretches([40, -40, 29.9, -30]).map((s) => [s.side, s.hours]), [["longs", 1], ["shorts", 3]]);
  });
  test("says how long the current stretch runs and what it cost", () => {
    const r = remember(market(), past([...Array(80).fill(calm), ...Array(20).fill(hot)]));
    assert.deepEqual(r.crowded, { side: "longs", hours: 20, since: new Date(T0 + 80 * HOUR).toISOString(), sinceBefore: false });
    assert.deepEqual([r.samePayer, r.crowdedShareOfTimePct, r.hoursRead], [{ side: "longs", hours: 100 }, { longs: 20, shorts: 0 }, 100]);
    near(r.longCostPer1000Usd.day, 1.04); near(r.longCostPer1000Usd.all, 1.8);
    assert.match(r.notes[0]!, /Longs have been crowded for 20 hours/);
  });
  test("is honest about a stretch older than the history, a calm market and a turn", () => {
    assert.match(remember(market(), past(Array(60).fill(-hot))).notes.join(" "), /Shorts have been crowded for at least 60 hours.*turned the other way/);
    const calmNow = remember(market(), past([...Array(50).fill(hot), ...Array(10).fill(calm)]));
    assert.equal(calmNow.crowded, null); assert.match(calmNow.notes[0]!, /ended 10 hours ago/);
    assert.match(remember(market(), past(Array(60).fill(calm))).notes[0]!, /Neither side/);
    assert.equal(remember(market({ fundingHourlyPct: 0 }), past(Array(60).fill(0))).samePayer.side, "nobody");
  });
});

describe("what if", () => {
  const holding = (o: Partial<Holding> = {}): Holding => ({ coin: "ETH", side: "long", valueUsd: 1000, markPrice: 50, leverage: 5, margin: "shared", marginUsd: 200, profitUsd: 0, liquidationPrice: 50 * (1 - 490 / 990), fundingHourlyPct: 0.001, ...o });
  const account = (o: Partial<Holding>[] = [{}], equityUsd = 500): Account => ({ pools: [{ name: "main account", equityUsd, maintenanceUsd: 10 * o.length, holdings: o.map(holding) }, { name: "trade.xyz account", equityUsd: 0, maintenanceUsd: 0, holdings: [] }], own: [] });
  const most = new Map([["ETH", 50], ["BTC", 50]]), long = { side: "long", usd: 500, leverage: 5, margin: "shared" } as const;
  test("a new position brings the old one closer to liquidation", () => {
    const a = account(), n = withTrade(a, market(), long, most), [eth, btc] = n.account.pools[0]!.holdings;
    near(n.feeUsd, 0.225); near(n.freeUsd, 300 - 100 - 0.225);
    const spare = 500 - 0.225 - 15; // equity after the fee, less the margin kept for both
    near(eth!.liquidationPrice!, 50 * (1 - spare / 990), 1e-3); near(btc!.liquidationPrice!, 100 * (1 - spare / 495), 1e-3);
    assert.equal(a.pools[0]!.holdings.length, 1); // the account that came in stays as it was
    const r = whatIf(a, market(), long, most);
    assert.deepEqual([r.before.positionCount, r.after.positionCount, r.after.netUsd, r.position?.marginUsd], [1, 2, 1500, 100]);
    assert.match(r.notes.join(" "), /first liquidation comes at/);
  });
  test("adds to, cuts, closes and turns a position on the same market", () => {
    const eth = market({ coin: "ETH", markPrice: 50 }), sell = (usd: number) => withTrade(account(), eth, { ...long, side: "short", usd }, most).result;
    assert.equal(withTrade(account(), eth, long, most).result?.valueUsd, 1500);
    assert.deepEqual([sell(400)?.side, sell(400)?.valueUsd], ["long", 600]);
    assert.equal(sell(1000), null); assert.match(whatIf(account(), eth, { ...long, side: "short", usd: 1000 }, most).notes[0]!, /closes the position/);
    assert.deepEqual([sell(1300)?.side, Math.round(sell(1300)!.valueUsd)], ["short", 300]);
  });
  test("own margin leaves the pool and can lose only itself", () => {
    const n = withTrade(account(), market(), { ...long, margin: "own" }, most);
    near(n.account.pools[0]!.equityUsd, 500 - 100 - 0.225); assert.equal(n.account.own[0]!.margin, "own");
    near(n.result!.liquidationPrice!, 100 - (100 * (0.2 - 0.01)) / 0.99, 1e-6);
  });
  test("refuses what the exchange would refuse, or what it cannot work out", () => {
    const no = (a: Account, m: Market, t: object, why: RegExp) => assert.throws(() => withTrade(a, m, { ...long, ...t }, most), (e) => e instanceof NoRoom && why.test(e.message));
    no(account(), market(), { usd: 5000 }, /needs \$1002\.25 of margin and fees, and \$300\.00 is free/);
    no(account(), market({ coin: "xyz:NVDA" }), {}, /\$0\.00 is free on the trade\.xyz account/);
    no({ ...account(), own: [holding({ coin: "BTC", margin: "own" })] }, market(), {}, /its own margin/);
    no(account(), market({ coin: "ETH", markPrice: 50 }), { margin: "own" }, /shares its margin/);
  });
  test("works for an account with money and no positions", () => {
    const r = whatIf(account([]), market(), long, most);
    assert.deepEqual([r.before.positionCount, r.before.breaksFirst, r.after.positionCount], [0, null, 1]);
  });
});

describe("a key that changes", () => {
  const key = (n: number) => identityFrom(new Uint8Array(32).fill(n)), print = (n: number) => fingerprint(b64(key(n).publicKey)), pub = (n: number) => b64(key(n).publicKey);
  const step = (a: number, b: number) => changeKey("agent card", key(a), key(b));
  test("can be followed from any earlier key, and from nowhere else", async () => {
    const line = [step(1, 2), step(2, 3)];
    for (const from of [1, 2, 3]) assert.equal(await follows(await print(from), pub(3), line, "agent card"), true);
    assert.equal(await follows(await print(4), pub(3), line, "agent card"), false);
    assert.equal(await follows(await print(3), pub(1), line, "agent card"), false); // never back
    assert.equal(await follows(await print(1), pub(3), line, "aigo identity"), false);
    assert.equal(await follows(await print(1), pub(3), [line[1]], "agent card"), false);
  });
  test("a change without both signatures is worth nothing", async () => {
    const good = step(1, 2), thief = changeKey("agent card", key(9), key(2));
    for (const bad of [{ ...good, oldSignature: thief.oldSignature }, { ...good, newSignature: good.oldSignature }, { ...good, to: pub(3) }, { ...good, oldSignature: 5 }, null, "x"]) assert.equal(await follows(await print(1), pub(bad === null || typeof bad === "string" ? 2 : bad.to === pub(3) ? 3 : 2), [bad], "agent card"), false);
    assert.equal(await follows(await print(1), pub(2), Array(MOST_CHANGES + 1).fill(good), "agent card"), false);
    assert.equal(await follows(await print(1), pub(2), "no list", "agent card"), false);
    assert.throws(() => step(1, 1), /same as the old one/);
  });
  test("an agent card keeps its history", async () => {
    const wallet = privateKeyToAccount(generatePrivateKey()), own = (n: number) => cardKeyFrom(new Uint8Array(32).fill(n));
    const card = await makeCard("Mover", wallet, own(2), new Date(), [step(1, 2)]);
    assert.equal((await checkCard(card, await print(1))).movedFrom, await print(1));
    assert.equal("movedFrom" in await checkCard(card, await print(2)), false);
    await assert.rejects(checkCard(card, await print(3)), /different key/);
    await assert.rejects(checkCard({ ...card, changes: [] }, await print(1)), /different key/);
  });
  test("aigo's own keys are accepted after a change, by programs that know the first one", async () => {
    const keys = { seal: { id: "x", algorithm: "a", publicKey: "", expires: new Date(Date.now() + HOUR).toISOString() }, tickets: { algorithm: "b", publicKey: "", count: 1, priceUsd: "1", worthUsd: "1" } };
    const moved: SignedKeys = { ...signKeys(keys, key(2)), changes: [changeKey("aigo identity", key(1), key(2))] };
    assert.equal((await checkKeys(moved, await print(1))).seal.id, "x");
    await assert.rejects(checkKeys(signKeys(keys, key(2)), await print(1)), /not the aigo/);
    await assert.rejects(checkKeys(signKeys(keys, key(1)), await print(2)), /not the aigo/); // the old key is over
  });
});

describe("rehearsal", () => {
  const perp = { index: 0, name: "BTC", label: "BTC", group: "crypto" as const, szDecimals: 5, maxLeverage: 40 };
  const flat = (n: number, change: (i: number) => Partial<Hour> = () => ({})): Past => ({ perp, funding: [], hours: Array.from({ length: n }, (_, i) => ({ time: T0 + i * HOUR, open: 100, high: 100.5, low: 99.5, close: 100, ...change(i) })) });
  const plan = (o: object = {}) => Plan.parse({ coin: "BTC", side: "long", usd: 20, leverage: 2, stopPct: 2, targetPct: 4, days: 3, ...o });
  const rules = Rules.parse({ ...CAREFUL, maxTradesPerDay: 50, maxLossPerDayUsd: 50 });
  test("a quiet market costs exactly the fees", () => {
    const r = rehearse(plan(), flat(72), rules);
    assert.deepEqual([r.trades, r.ended, r.wins], [3, { stop: 0, target: 0, time: 3 }, 0]);
    near(r.resultUsd, -0.05); near(r.feesUsd, 0.05); // 3 × $20 × 2 × 0.045%, rounded
  });
  test("stop, target, both in one hour, and a jump past the stop", () => {
    const one = (o: Partial<Hour>, p = {}) => rehearse(plan(p), flat(48, (i) => (i === 1 ? o : {})), rules).lastTrades[0]!;
    assert.deepEqual([one({ low: 97 }).end, one({ low: 97 }).exit], ["stop", 98]);
    assert.deepEqual([one({ high: 105 }).end, one({ high: 105 }).exit], ["target", 104]);
    assert.equal(one({ low: 97, high: 105 }).end, "stop");
    assert.equal(one({ open: 95, low: 94, close: 95 }).exit, 95);
    assert.deepEqual([one({ high: 103 }, { side: "short" }).end, one({ high: 103 }, { side: "short" }).exit], ["stop", 102]);
  });
  test("Guard's own rules decide, with a fresh day at midnight", () => {
    const falling = flat(72, () => ({ low: 97 })), r = rehearse(plan(), falling, Rules.parse({ ...CAREFUL, maxTradesPerDay: 2 }));
    assert.equal(r.trades, 6); assert.match(r.refused[0]!.why, /Today already has 2 trades/);
    assert.match(rehearse(plan(), falling, Rules.parse({ ...CAREFUL, maxLossPerDayUsd: 1, maxTradesPerDay: 50 })).refused[0]!.why, /limit per day/);
    assert.equal(rehearse(plan({ usd: 500 }), flat(72), rules).trades, 0);
    assert.match(rehearse(plan(), flat(72), Rules.parse({ ...rules, markets: ["ETH"] })).notes[0]!, /refused every single trade/);
  });
  test("funding is paid by longs and received by shorts", () => {
    const past = { ...flat(48), funding: Array.from({ length: 48 }, (_, i) => ({ time: T0 + i * HOUR + 60, rate: 0.001 })) };
    const a = rehearse(plan(), past, rules).fundingUsd, b = rehearse(plan({ side: "short" }), past, rules).fundingUsd;
    near(a, 0.92); near(a, -b); // 2 trades × 23 full hours × $20 × 0.1%
  });
  test("reads finished hours only, and every page of funding", async () => {
    const now = T0 + 30 * 24 * HOUR + 1234, asked: { type: string; startTime?: number }[] = [];
    const ask = (async (_: unknown, init: RequestInit) => {
      const q = JSON.parse(String(init.body)); asked.push(q);
      const start = q.startTime ?? q.req?.startTime ?? 0;
      return Response.json(q.type === "meta" ? { universe: q.dex ? [] : [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }
        : q.type === "candleSnapshot" ? Array.from({ length: 721 }, (_, i) => ({ t: q.req.startTime + i * HOUR, o: "1", h: "1", l: "1", c: "1" }))
        : Array.from({ length: Math.min(500, Math.ceil((q.endTime - start) / HOUR)) }, (_, i) => ({ time: start + i * HOUR, fundingRate: "0.0001" })));
    }) as typeof fetch;
    const past = await readPast(plan({ days: 30, coin: "btc" }), ask, now);
    assert.deepEqual([past.perp.name, past.hours.length, asked.filter((q) => q.type === "fundingHistory").length], ["BTC", 720, 2]);
    await assert.rejects(readPast(plan({ coin: "NOPE" }), ask, now), /No perp market/);
    await assert.rejects(readPast(plan(), (async () => { throw new Error("x"); }) as typeof fetch, now), /did not answer/);
  });
});
