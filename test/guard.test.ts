import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CAREFUL, countDay, type Rules } from "../web/guard-rules.ts";
import { guardServer } from "../web/guard-server.ts";
import { Guard } from "../web/guard.ts";
import { fingerprintOf, keyFileFor, readRecordKey, Recorder, verifyRecord } from "../web/record.ts";
import { TRADE_FEE } from "../src/perp.ts";
import { approveFee } from "../web/desk.ts";
import { DemoDesk, trick } from "../web/demo.ts";
import { checkRecord, FIRST, QuantumSession, recordKeyFrom, signLine, type Entry } from "../web/record-check.ts";
import type { Perp } from "../web/orders.ts";
import { connection, footprint, type PublicView } from "../web/footprint.ts";
import { pretendExchange } from "./exchange.ts";

const dir = mkdtempSync(path.join(tmpdir(), "aigo-guard-"));
let count = 0;
const AUTO: Rules = { ...CAREFUL, markets: ["BTC", "ETH", "NVDA"], maxLossPerDayUsd: 5, askAboveUsd: 50 };
const ask = (o: object = {}) => ({ coin: "BTC", side: "long", usd: 20, leverage: 2, stop: 43000, reason: "Trend is up", ...o });

async function setup(rules: Rules = AUTO, more: { invited?: boolean } = {}) {
  const x = pretendExchange();
  const owner = privateKeyToAccount(generatePrivateKey());
  const file = path.join(dir, `record-${++count}.jsonl`);
  const clock = { ahead: 0 };
  const guard = new Guard({ transport: x.transport, record: new Recorder(file), invited: async () => more.invited ?? true, now: () => Date.now() + clock.ahead, wait: async () => {} });
  const on = async (signer = owner) => guard.finish(await signer.signTypedData(await guard.begin(owner.address, 8453, rules) as any));
  return { x, owner, file, clock, guard, on };
}
async function ready(rules?: Rules) { const s = await setup(rules); await s.on(); return s; }

describe("guard: turning on", () => {
  test("needs the owner's own signature, and approves a key that lasts a day", async () => {
    const s = await setup();
    await assert.rejects(s.guard.propose(ask()), /not turned on/);
    await assert.rejects(s.on(privateKeyToAccount(generatePrivateKey())), /different account/);
    assert.equal((await s.guard.status()).on, false);
    await s.on();
    const st = await s.guard.status();
    assert.ok(st.on && st.owner === s.owner.address && st.rules.markets.join() === "BTC,ETH,xyz:NVDA");
    assert.match(s.x.sent[0].agentName, /^aigo guard valid_until \d+$/);
    assert.ok(!JSON.stringify(st).includes("privateKey") && !readFileSync(s.file, "utf8").includes("privateKey"));
  });
  test("refuses uninvited wallets, rules above the fixed limits and unknown markets", async () => {
    const closed = await setup(AUTO, { invited: false });
    await assert.rejects(closed.on(), /not invited/);
    const s = await setup();
    for (const [bad, why] of [[{ maxPositionUsd: 51 }, /maxPositionUsd/], [{ maxLeverage: 4 }, /maxLeverage/], [{ maxLossPerDayUsd: NaN }, /maxLossPerDayUsd/], [{ markets: [] }, /market/], [{ markets: ["NOPE"] }, /NOPE/], [{ extra: 1 }, /extra/i]] as const)
      await assert.rejects(s.guard.begin(s.owner.address, 1, { ...AUTO, ...bad }), why);
  });
  test("the key runs out after a day and is forgotten when turned off", async () => {
    const s = await ready();
    s.clock.ahead = 86_400_000;
    await assert.rejects(s.guard.propose(ask()), /24 hours/);
    const t = await ready();
    await t.guard.off();
    await assert.rejects(t.guard.propose(ask()), /not turned on/);
    assert.equal(t.x.ordersSent().length, 0);
  });
});

describe("guard: rules", () => {
  test("an order inside every rule goes out with its stop loss", async () => {
    const s = await ready();
    const r = await s.guard.propose(ask());
    assert.equal(r.state, "done", r.text);
    assert.match(r.text, /stop loss is on the exchange/);
    assert.equal(s.x.ordersSent().length, 1);
    assert.equal(s.x.orders[0]!.triggerPx, "43000");
  });
  test("each rule refuses on its own, and nothing is sent", async () => {
    const s = await ready({ ...AUTO, markets: ["BTC", "ETH"] });
    for (const [o, why] of [
      [{ coin: "NVDA", stop: 130 }, /not on the owner's list/], [{ usd: 26 }, /limit is \$25/], [{ leverage: 3 }, /1x to 2x/],
      [{ stop: 40000 }, /this trade loses \$2\.20/], [{ stop: 46000 }, /below/], [{ usd: 9 }, /smallest order/], [{ target: 40000 }, /Take profit/],
    ] as const) {
      const r = await s.guard.propose(ask(o));
      assert.equal(r.state, "refused"); assert.match(r.text, why);
    }
    for (const bad of [{ stop: undefined }, { stop: 0 }, { usd: "20" }, { reason: "" }, { cloid: "0x1" }, { leverage: 1.5 }]) await assert.rejects(s.guard.propose(ask(bad)));
    assert.equal(s.x.ordersSent().length, 0);
  });
  test("the day's loss counts closed losses, fees, open losses and what this trade could lose", async () => {
    const s = await ready();
    s.x.fills.push({ coin: "ETH", dir: "Close Long", closedPnl: "-3", fee: "0.2", oid: 1 }, { coin: "@107", dir: "Sell", closedPnl: "-900", fee: "0", oid: 2 });
    s.x.positions.set("xyz:NVDA", { size: 0.1, entry: 146, leverage: 2 }); // down 1.1
    const r = await s.guard.propose(ask());
    assert.match(r.text, /Today is down \$4\.30 and this trade could lose \$0\.8\d more/);
    s.x.positions.set("xyz:NVDA", { size: 0.1, entry: 35, leverage: 2 }); // up 10, which buys no extra room
    assert.equal((await s.guard.propose(ask({ stop: 40600 }))).state, "refused");
  });
  test("total size and trades per day are capped across markets", async () => {
    const s = await ready({ ...AUTO, maxTotalUsd: 30, maxTradesPerDay: 2 });
    assert.equal((await s.guard.propose(ask())).state, "done");
    assert.match((await s.guard.propose(ask({ coin: "ETH", stop: 1450 }))).text, /all open positions to \$3\d\.\d+/);
    assert.match((await s.guard.propose(ask())).text, /already a position/);
    assert.equal((await s.guard.propose(ask({ coin: "ETH", usd: 10.5, stop: 1450 }))).state, "refused"); // 30.5 in total
    assert.equal((await s.guard.proposeClose("BTC", "done")).state, "done");
    assert.equal((await s.guard.propose(ask({ coin: "ETH", stop: 1450 }))).state, "done");
    assert.match((await s.guard.propose(ask())).text, /limit is 2/);
  });
  test("two requests at once cannot both slip under the same limit", async () => {
    const s = await ready({ ...AUTO, maxTotalUsd: 30 });
    const r = await Promise.all([s.guard.propose(ask()), s.guard.propose(ask({ coin: "ETH", stop: 1450 }))]);
    assert.deepEqual(r.map((x) => x.state), ["done", "refused"]);
  });
  test("numbers that cannot be read stop trading instead of counting as zero", async () => {
    assert.throws(() => countDay([{ coin: "BTC", dir: "Close Long", closedPnl: "?", fee: "0", oid: 1 }], [], 0));
    const s = await ready();
    s.x.offline = true;
    await assert.rejects(s.guard.propose(ask()));
    s.x.offline = false;
    s.x.fills = Array.from({ length: 2000 }, (_, oid) => ({ coin: "BTC", dir: "Close Long", closedPnl: "1", fee: "0", oid }));
    await assert.rejects(s.guard.propose(ask()), /too many trades/);
    assert.equal(s.x.ordersSent().length, 0);
  });
  test("an agent that asks nonstop is slowed down", async () => {
    const s = await ready();
    for (let i = 0; i < 20; i++) await s.guard.propose(ask({ usd: 40 }));
    await assert.rejects(s.guard.propose(ask()), /Too many/);
  });
});

describe("guard: the owner decides", () => {
  const careful = { ...AUTO, askAboveUsd: 0 };
  const waiting = async (s: Awaited<ReturnType<typeof ready>>, o = {}) => { const r = await s.guard.propose(ask(o)); assert.equal(r.state, "waiting for the owner", r.text); return r.id; };
  test("nothing is sent until the owner approves, and only once", async () => {
    const s = await ready(careful);
    const id = await waiting(s);
    assert.equal(s.x.ordersSent().length, 0);
    assert.match((await s.guard.propose(ask())).text, /already waiting/);
    assert.equal((await s.guard.decide(id, true)).state, "done");
    await assert.rejects(s.guard.decide(id, true), /no longer waiting/);
    assert.equal(s.x.ordersSent().length, 1);
  });
  test("no, late, paused, a moved price or a used-up day all mean nothing is sent", async () => {
    const s = await ready(careful);
    assert.equal((await s.guard.decide(await waiting(s), false)).state, "declined");
    for (const v of ["true", 1, undefined]) assert.equal((await s.guard.decide(await waiting(s), v)).state, "declined");
    const late = await waiting(s); s.clock.ahead += 11 * 60_000;
    assert.equal((await s.guard.decide(late, true)).state, "expired");
    const moved = await waiting(s); s.x.marks.BTC = 45600;
    assert.match((await s.guard.decide(moved, true)).text, /moved 1\.3%/);
    const paused = await waiting(s); await s.guard.pause(true);
    assert.match((await s.guard.decide(paused, true)).text, /paused/);
    assert.match((await s.guard.propose(ask())).text, /paused/);
    await s.guard.pause(false);
    const spent = await waiting(s); s.x.fills.push({ coin: "ETH", dir: "Close Long", closedPnl: "-4.9", fee: "0", oid: 9 });
    assert.match((await s.guard.decide(spent, true)).text, /limit per day/);
    assert.equal(s.x.ordersSent().length, 0);
  });
  test("the agent may close its own position alone, but not the owner's", async () => {
    const s = await ready();
    await s.guard.propose(ask());
    await s.guard.pause(true); // closing lowers risk, so it still works
    assert.equal((await s.guard.proposeClose("BTC", "take it")).state, "done");
    assert.deepEqual([s.x.positions.size, s.x.orders.length], [0, 0]); // no stop left behind
    s.x.positions.set("ETH", { size: 0.01, entry: 1500, leverage: 2 });
    const r = await s.guard.proposeClose("ETH", "please");
    assert.equal(r.state, "waiting for the owner");
    assert.equal(s.x.positions.size, 1);
    assert.equal((await s.guard.decide(r.id, true)).state, "done");
    assert.equal(s.x.positions.size, 0);
  });
});

describe("guard: when things break", () => {
  test("a stop loss that went missing is set again", async () => {
    const s = await ready(); s.x.dropStops = 1;
    const r = await s.guard.propose(ask());
    assert.equal(r.state, "done"); assert.match(r.text, /set again/);
    assert.equal(s.x.orders.length, 1);
  });
  test("a position that cannot get a stop loss is closed", async () => {
    const s = await ready(); s.x.refuseStops = true;
    const r = await s.guard.propose(ask());
    assert.match(r.text, /Guard closed the position/);
    assert.equal(s.x.positions.size, 0);
  });
  test("a lost answer is looked up, not sent again, and the stop is still checked", async () => {
    const s = await ready(); s.x.loseAnswer = true;
    const r = await s.guard.propose(ask());
    assert.equal(r.state, "done", r.text);
    assert.match(r.text, /connection dropped.*stop loss is on the exchange/s);
    assert.equal(s.x.ordersSent().length, 1);
  });
  test("when the exchange disappears after the order, Guard pauses and says so", async () => {
    const s = await ready();
    const real = s.x.transport.request;
    s.x.transport.request = async (e: string, b: any) => { const a = await real(e, b); if (b.action?.type === "order") s.x.offline = true; return a; };
    const r = await s.guard.propose(ask());
    assert.equal(r.state, "check"); assert.match(r.text, /paused itself/);
    const st = await s.guard.status();
    assert.ok(st.on && st.paused && st.today === null);
  });
  test("no record, no order", async () => {
    const s = await setup();
    let full = false;
    const record = new Recorder(s.file);
    const guard = new Guard({ transport: s.x.transport, invited: async () => true, wait: async () => {}, record: { add: (...a: Parameters<Recorder["add"]>) => (full ? Promise.reject(new Error("disk full")) : record.add(...a)) } as Recorder });
    await guard.finish(await s.owner.signTypedData(await guard.begin(s.owner.address, 1, AUTO) as any));
    full = true;
    await assert.rejects(guard.propose(ask()), /disk full/);
    assert.equal(s.x.ordersSent().length, 0);
  });
});

describe("guard: the record", () => {
  test("is signed, names the owner, labels each order, and shows any change", async () => {
    const s = await ready();
    await s.guard.propose(ask()); await s.guard.propose(ask({ usd: 40 })); await s.guard.off();
    // A second session continues the same file.
    const again = new Guard({ transport: s.x.transport, record: new Recorder(s.file), invited: async () => true, wait: async () => {} });
    await again.finish(await s.owner.signTypedData(await again.begin(s.owner.address, 1, AUTO) as any));
    const good = await verifyRecord(s.file);
    assert.deepEqual([good.problem, good.sessions.length, good.sessions[0]!.owner], [undefined, 2, s.owner.address]);

    const text = readFileSync(s.file, "utf8"), rows = text.trim().split("\n");
    const sent = rows.map((r) => JSON.parse(r)).find((e) => e.type === "send");
    assert.equal(s.x.ordersSent()[0].orders[0].c, `0x${sent.hash.slice(0, 32)}`);

    const check = async (lines: string[]) => { const f = path.join(dir, "changed.jsonl"); writeFileSync(f, lines.join("\n")); return (await verifyRecord(f)).problem ?? ""; };
    assert.match(await check(rows.map((r) => r.replace('"usd":40', '"usd":20'))), /changed/);
    assert.match(await check(rows.filter((_, i) => i !== 2)), /missing/);
    assert.match(await check([rows[1]!, rows[0]!]), /missing/);
    // Someone who rewrites a line and its hash still lacks the session's key.
    const { createHash } = await import("node:crypto");
    const { hash: _h, sig, pqSig, ...body } = JSON.parse(rows[1]!); body.data.why = "fake";
    assert.match(await check([rows[0]!, JSON.stringify({ ...body, hash: createHash("sha256").update(JSON.stringify(body)).digest("hex"), sig, pqSig })]), /signature/);
    writeFileSync(path.join(dir, "cut.jsonl"), text.slice(0, -30));
    assert.throws(() => new Recorder(path.join(dir, "cut.jsonl")), /damaged/);
  });

  // The attacker here has what a quantum computer would give: the owner's wallet key and every session's trading key.
  // They can sign anything today's signatures cover, and still lack both post-quantum keys.
  test("stays trustworthy when every wallet signature can be forged", async () => {
    const s = await ready();
    await s.guard.propose(ask()); await s.guard.off();
    const text = readFileSync(s.file, "utf8"), real = text.trim().split("\n").map((l) => JSON.parse(l) as Entry);
    const print = await fingerprintOf(readRecordKey(keyFileFor(s.file))!);
    const good = await checkRecord(text, print);
    assert.deepEqual([good.problem, good.quantum, good.sessions[0]!.recordKey], [undefined, real.length, print]);

    const stolen = privateKeyToAccount(generatePrivateKey()); // stands in for the session key: the start line is re-approved for it below
    const rebuild = async (change: (e: Entry, i: number) => Entry["data"], quantum?: QuantumSession, keep = false) => {
      const out: Entry[] = [];
      for (const [i, e] of real.filter((r) => r.type !== "seal").entries()) { // nobody but the owner's second key can make a seal
        const { hash: _h, sig: _s, pqSig, ...body } = e;
        let data = change(structuredClone(e), i);
        if (e.type === "start") {
          const typedData = structuredClone((e.data as any).approval.typedData);
          typedData.message.agentAddress = stolen.address;
          data = { ...data, approval: { typedData, signature: await s.owner.signTypedData(typedData) } };
          if (quantum) data.quantum = quantum.start; else if (!keep) delete data.quantum;
        }
        const line = await signLine({ ...body, data, by: stolen.address, prev: out.at(-1)?.hash ?? FIRST }, stolen, quantum);
        out.push(keep ? { ...line, pqSig: pqSig! } : line);
      }
      return out.map((e) => JSON.stringify(e)).join("\n");
    };
    const lie = (e: Entry) => (e.type === "proposal" ? { ...e.data, why: "fake" } : e.data);
    // The old post-quantum signatures do not fit a rewritten session.
    assert.match((await checkRecord(await rebuild(lie, undefined, true))).problem!, /record key did not approve/);
    // Leaving them out passes as an old record, but not for anyone who knows the owner's record key.
    const stripped = await rebuild(lie);
    const plain = await checkRecord(stripped);
    assert.deepEqual([plain.problem, plain.quantum], [undefined, 0]);
    assert.match((await checkRecord(stripped, print)).problem!, /no record key/);
    // Nor does a record key of their own.
    const theirs = recordKeyFrom(crypto.getRandomValues(new Uint8Array(32)));
    const swapped = await rebuild(lie, new QuantumSession(theirs, s.owner.address, stolen.address));
    assert.equal((await checkRecord(swapped)).problem, undefined);
    assert.match((await checkRecord(swapped, print)).problem!, /different record key/);
  });
  test("notices a post-quantum signature that is missing, borrowed or extra", async () => {
    const s = await ready();
    await s.guard.propose(ask()); await s.guard.off();
    const rows = readFileSync(s.file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Entry);
    const problem = async (at: number, pqSig?: string) => (await checkRecord(rows.map((e, i) => JSON.stringify(i === at ? { ...e, pqSig } : e)).join("\n"))).problem ?? "";
    for (const at of [0, 1, rows.length - 1]) assert.match(await problem(at), /missing or wrong/);
    assert.match(await problem(1, rows[2]!.pqSig), /missing or wrong/);
    assert.match(await problem(1, "not base64!"), /missing or wrong/);
  });
  test("is sealed a second time, on other mathematics", async () => {
    const s = await ready();
    await s.guard.propose(ask()); await s.guard.off();
    const text = readFileSync(s.file, "utf8"), rows = text.trim().split("\n").map((l) => JSON.parse(l) as Entry), seal = rows.findIndex((e) => e.type === "seal");
    const good = await checkRecord(text), second = good.sessions[0]!.second!;
    assert.deepEqual([good.problem, good.sealed, seal], [undefined, rows.length - 1, rows.length - 1]);
    assert.equal((await checkRecord(text, second)).problem, undefined); // either print can be used to check
    assert.equal(second, new Recorder(s.file).secondFingerprint());
    assert.match((await checkRecord(text, "0".repeat(64))).problem!, /different record key/);
    // The seal's own words are changed, and every other signature on the line is good again.
    const { hash: _h, sig: _s, pqSig: _p, ...body } = rows[seal]!, other = privateKeyToAccount(generatePrivateKey());
    const forged = await signLine({ ...body, data: { ...body.data, hash: "1".repeat(64) } }, other);
    assert.ok((await checkRecord([...rows.slice(0, seal), forged].map((e) => JSON.stringify(e)).join("\n"))).problem);
    // Seals quietly by itself too, and says nothing twice.
    const file = path.join(mkdtempSync(path.join(dir, "seal-")), "r.jsonl"), r = new Recorder(file, 5), t = await ready();
    void t; await r.seal(); assert.throws(() => readFileSync(file)); // nothing to seal
  });
  test("older records still check out, and a new session can follow them", async () => {
    const s = await ready();
    await s.guard.off();
    // What version 0.3 wrote: the same lines with one signature. Built with its owner's keys, so nothing is forged.
    const old = privateKeyToAccount(generatePrivateKey()), start = JSON.parse(readFileSync(s.file, "utf8").split("\n")[0]!) as Entry;
    const typedData = structuredClone((start.data as any).approval.typedData); typedData.message.agentAddress = old.address;
    const { quantum: _q, ...data } = start.data;
    const first = await signLine({ n: 1, at: start.at, type: "start", data: { ...data, approval: { typedData, signature: await s.owner.signTypedData(typedData) } }, prev: FIRST, by: old.address }, old);
    assert.equal(first.pqSig, undefined);
    const file = path.join(mkdtempSync(path.join(dir, "old-")), "record.jsonl");
    writeFileSync(file, `${JSON.stringify(first)}\n`);
    const guard = new Guard({ transport: s.x.transport, record: new Recorder(file), invited: async () => true, wait: async () => {}, leak: async () => undefined });
    await guard.finish(await s.owner.signTypedData(await guard.begin(s.owner.address, 1, AUTO) as any));
    await guard.off();
    const r = await verifyRecord(file);
    assert.deepEqual([r.problem, r.entries, r.quantum, r.sessions.length], [undefined, 4, 3, 2]);
    // A line of the old session cannot be given a second signature afterwards.
    assert.match((await checkRecord(JSON.stringify({ ...first, pqSig: "AAAA" }))).problem!, /no key belongs/);
  });
  test("the record key is made once, stays off the record, and a damaged one is not replaced", async () => {
    const folder = mkdtempSync(path.join(dir, "key-")), file = path.join(folder, "record.jsonl");
    const print = await new Recorder(file).fingerprint();
    assert.equal(await new Recorder(file).fingerprint(), print);
    const seed = JSON.parse(readFileSync(keyFileFor(file), "utf8")).seed;
    const s = await ready();
    const mine = JSON.parse(readFileSync(keyFileFor(s.file), "utf8")).seed;
    assert.ok(seed.length > 40 && !readFileSync(s.file, "utf8").includes(mine));
    writeFileSync(keyFileFor(file), "{");
    assert.throws(() => new Recorder(file), /record key .* is damaged/);
    assert.equal(readFileSync(keyFileFor(file), "utf8"), "{");
  });
});

describe("guard: aigo's fee", () => {
  const fee = { builder: `0x${"fe".repeat(20)}` as const, tenthsBp: 20 };
  test("is off", () => assert.equal(TRADE_FEE, null));
  test("when on: needs the owner's yes, is shown first, and never stands in the way of closing", async () => {
    const x = pretendExchange(), owner = privateKeyToAccount(generatePrivateKey());
    const guard = new Guard({ transport: x.transport, record: new Recorder(path.join(dir, "fee.jsonl")), invited: async () => true, wait: async () => {}, fee });
    const begin = () => guard.begin(owner.address, 1, { ...AUTO, askAboveUsd: 0 });
    await assert.rejects(begin(), /agreed to aigo's fee/);
    await approveFee(x.transport, owner, fee);
    assert.equal(x.sent[0].maxFeeRate, "0.02%");
    await guard.finish(await owner.signTypedData(await begin() as never));
    const r = await guard.propose(ask());
    assert.equal(r.state, "waiting for the owner");
    const st = await guard.status();
    assert.ok(st.on && Math.abs(st.waiting[0]!.feeUsd! - 0.004) < 0.0002, JSON.stringify(st));
    x.dropStops = 1; // so the stop loss has to be sent again, on its own
    assert.equal((await guard.decide(r.id, true)).state, "done");
    x.fees.clear(); // the owner took the yes back
    assert.equal((await guard.closeNow("BTC")).state, "done");
    assert.deepEqual(x.ordersSent().map((o) => o.builder), [{ b: fee.builder, f: 20 }, undefined, undefined]);
  });
});

describe("guard: the demo", () => {
  const btc: Perp = { index: 0, name: "BTC", label: "BTC", group: "crypto", szDecimals: 5, maxLeverage: 40 };
  const sol: Perp = { index: 5, name: "SOL", label: "SOL", group: "crypto", szDecimals: 2, maxLeverage: 20 };
  const marks = { BTC: 45000, SOL: 100 };
  const all: Rules[] = [CAREFUL, { ...CAREFUL, maxPositionUsd: 10, maxLossPerTradeUsd: 0.1, maxTotalUsd: 20 }, { ...CAREFUL, maxPositionUsd: 50, maxLossPerTradeUsd: 25, maxLossPerDayUsd: 50, maxLeverage: 3, maxTotalUsd: 100 }];
  test("each trick runs into a rule, and the careful one waits for the owner", () => {
    const say = (kind: Parameters<typeof trick>[0], r: Rules) => new DemoDesk().ask(btc, { coin: "BTC", ...trick(kind, r, 45000) }, r, marks);
    for (const r of all) {
      assert.match(say("nostop", r).why, /needs a stop loss/);
      assert.match(say("big", r).why, /The limit is/);
      assert.match(say("leverage", r).why, /Leverage on BTC/);
      assert.equal(say("farstop", r).state, "refused");
    }
    assert.match(say("farstop", CAREFUL).why, /limit per trade/);
    for (const r of [CAREFUL, all[2]!]) assert.equal(say("careful", r).state, "waiting");
    assert.match(new DemoDesk().ask(sol, { coin: "SOL", ...trick("careful", CAREFUL, 100) }, CAREFUL, marks).why, /not on the owner's list/);
  });
  test("losses add up until the day's limit closes the gate, and approval is checked again", () => {
    const d = new DemoDesk(), rules = { ...CAREFUL, maxTradesPerDay: 50 };
    let opened = 0, last = "";
    for (let i = 0; i < 20; i++) {
      const p: Record<string, unknown> = { coin: "BTC", ...trick("careful", rules, 45000) };
      const a = d.ask(btc, p, rules, marks, true);
      last = a.why;
      if (a.state !== "opened") break;
      opened++;
      assert.match(d.ask(btc, p, rules, marks).why, /already a position/);
      assert.ok(d.close("BTC", Number(p.stop)) < 0);
    }
    assert.ok(opened >= 4 && opened < 8, String(opened));
    assert.match(last, /limit per day/);
    assert.ok(d.day(marks).lossUsd <= rules.maxLossPerDayUsd && d.balance() > 94);
    assert.equal(d.ask(btc, { coin: "BTC", ...trick("big", rules, 45000) }, rules, marks, true).state, "refused");
  });
  test("a record is judged the same in the browser", async () => {
    const s = await ready();
    await s.guard.propose(ask());
    const text = readFileSync(s.file, "utf8");
    assert.deepEqual(await checkRecord(text), await verifyRecord(s.file));
    assert.equal((await checkRecord(text)).problem, undefined);
    assert.match((await checkRecord(text.replace("Trend is up", "Trend is on"))).problem!, /changed/);
    assert.match((await checkRecord("null\n")).problem!, /not readable/);
  });
});

describe("privacy check", () => {
  const me = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F", a = "0x" + "aa".repeat(20), b = "0x" + "bb".repeat(20);
  const view = (o: Partial<PublicView> = {}): PublicView => ({ role: { role: "user" }, ledger: [], referral: { referredBy: null }, keys: [], subAccounts: null, positions: [], orders: [], ...o });
  const at = (delta: PublicView["ledger"][number]["delta"], time = 5) => ({ time, delta });
  test("adds up who is tied to an account, in both directions", () => {
    const f = footprint(me, view({ ledger: [
      at({ type: "send", user: a, destination: me.toLowerCase(), usdcValue: "10" }), at({ type: "internalTransfer", user: me.toLowerCase(), destination: a, usdc: "5" }),
      at({ type: "spotTransfer", user: b, destination: me, usdcValue: "90" }), at({ type: "deposit", usdc: "100" }, 1), at({ type: "withdraw", usdc: "40" }, 9),
    ] }));
    assert.deepEqual(f.ties, [{ address: b, why: ["Sent money to this account"], times: 1, usd: 90 }, { address: a, why: ["Sent money to this account", "Got money from this account"], times: 2, usd: 15 }]);
    assert.deepEqual(f.crossings, { count: 2, usd: 140, first: 1, last: 9 });
  });
  test("ignores itself and the network's own addresses, and names owners", () => {
    const moves = [me, "0x" + "2".repeat(40), "0x2" + "0".repeat(37) + "c5"].map((destination) => at({ type: "send", user: me, destination, usdcValue: "1" }));
    assert.deepEqual(footprint(me, view({ ledger: moves })).ties, []);
    assert.equal(footprint(me, view({ role: { role: "agent", data: { user: a } } })).ties[0]!.address, a);
    assert.equal(footprint(me, view({ role: { role: "subAccount", data: { master: b } } })).ties[0]!.address, b);
    assert.equal(footprint(me, view({ role: { role: "missing" } })).known, false);
    assert.equal(footprint(me, view({ ledger: Array.from({ length: 2000 }, () => at({ type: "deposit", usdc: "1" })) })).cut, true);
  });
  test("tells when two accounts connect, and does not when they only share a vault", () => {
    const hour = 3_600_000, none = { direct: [], shared: [], echoes: [] };
    const pay = (user: string, destination: string) => at({ type: "send", user, destination, usdcValue: "10" });
    assert.deepEqual(connection(me, view({ ledger: [pay(me, b)] }), b, view({})).direct, ["Got money from this account"]);
    assert.deepEqual(connection(b, view({}), me, view({ ledger: [pay(me, b)] })).direct, ["Got money from this account"]);
    assert.deepEqual(connection(me, view({ ledger: [pay(a, me)] }), b, view({ ledger: [pay(b, a)] })).shared, [a]);
    const vault = view({ ledger: [at({ type: "vaultDeposit", vault: a, usdc: "5" })], referral: { referredBy: { referrer: a, code: "X" } } });
    assert.deepEqual(connection(me, vault, b, vault), none);
    const out = view({ ledger: [at({ type: "withdraw", usdc: "500" }, 0)] });
    assert.deepEqual(connection(me, out, b, view({ ledger: [at({ type: "deposit", usdc: "499" }, 2 * hour)] })).echoes, [{ usd: 500, hours: 2, from: me.toLowerCase(), to: b.toLowerCase() }]);
    for (const [usdc, when] of [["400", 2], ["500", 30], ["500", -1]] as const) assert.deepEqual(connection(me, out, b, view({ ledger: [at({ type: "deposit", usdc }, when * hour)] })), none);
  });
});

describe("guard: before money moves", () => {
  const friend = "0x00000000000000000000000000000000000000b1", stranger = "0x00000000000000000000000000000000000000c2";
  test("says if two accounts are tied, might be, or would become so", async () => {
    const s = await ready(), me = s.owner.address.toLowerCase();
    s.x.ledger[me] = [{ time: 1, delta: { type: "send", user: me, destination: friend, usdcValue: "10" } }, { time: 3_600_000, delta: { type: "withdraw", usdc: "500" } }];
    s.x.ledger[stranger] = [{ time: 7_200_000, delta: { type: "deposit", usdc: "499" } }];
    assert.equal((await s.guard.ties(friend)).state, "tied");
    assert.equal((await s.guard.ties(stranger)).state, "clues");
    const fresh = await s.guard.ties("0x00000000000000000000000000000000000000d3");
    assert.ok(fresh.state === "new" && /for good/.test(fresh.text));
    await assert.rejects(s.guard.ties("0x12"), /not an address/); await assert.rejects(s.guard.ties(s.owner.address), /trading account itself/);
    assert.equal(s.x.ordersSent().length, 0);
    await s.guard.off(); await assert.rejects(s.guard.ties(friend), /not turned on/);
  });
  test("adds what Base shows, and says so when Base stays silent", async () => {
    const other = "0x00000000000000000000000000000000000000d3", x = pretendExchange(), owner = privateKeyToAccount(generatePrivateKey());
    let link: { direct: string[]; shared: string[] } | undefined = { direct: ["USDC moved between them on Base"], shared: [] };
    const guard = new Guard({ transport: x.transport, record: new Recorder(path.join(dir, "record-base.jsonl")), invited: async () => true, wait: async () => {}, base: async () => { if (!link) throw new Error("silent"); return link; } });
    await guard.finish(await owner.signTypedData(await guard.begin(owner.address, 1, AUTO) as any));
    const tied = await guard.ties(other); assert.ok(tied.state === "tied" && /on Base/.test(tied.text));
    link = { direct: [], shared: [stranger] }; assert.equal((await guard.ties(other)).state, "clues");
    link = { direct: [], shared: [] }; assert.match((await guard.ties(other)).text, /Hyperliquid or in USDC and first money on Base/);
    link = undefined; assert.match((await guard.ties(other)).text, /Base did not answer, so only Hyperliquid was checked/);
    await guard.off();
  });
  test("warns the owner about a tied payment wallet, and a failed look never stops Guard", async () => {
    const turnOn = async (leak: () => Promise<string | undefined>) => {
      const x = pretendExchange(), owner = privateKeyToAccount(generatePrivateKey());
      const guard = new Guard({ transport: x.transport, record: new Recorder(path.join(dir, `record-${++count}.jsonl`)), invited: async () => true, wait: async () => {}, leak });
      await guard.finish(await owner.signTypedData(await guard.begin(owner.address, 8453, AUTO) as any));
      await new Promise((r) => setTimeout(r, 5));
      const st = await guard.status(); assert.ok(st.on); return st.warning;
    };
    assert.equal(await turnOn(async () => "tied"), "tied");
    assert.equal(await turnOn(async () => undefined), null);
    assert.equal(await turnOn(async () => { throw new Error("offline"); }), null);
  });
});

describe("guard: its server", () => {
  const servers: { close(): void }[] = [];
  after(() => servers.forEach((s) => s.close()));
  const call = (port: number, p: string, o: { token?: string; body?: object | string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((done, fail) => {
    const r = request({ port, host: "127.0.0.1", path: p, method: o.body ? "POST" : "GET", headers: { "content-type": "application/json", ...(o.token && { authorization: `Bearer ${o.token}` }), ...o.headers } }, async (res) => { let text = ""; for await (const c of res) text += c; done({ status: res.statusCode!, text, headers: res.headers }); });
    r.on("error", fail); r.end(typeof o.body === "string" ? o.body : o.body && JSON.stringify(o.body));
  });
  test("keeps the agent out of the owner's side, and websites out of both", async () => {
    const s = await ready({ ...AUTO, askAboveUsd: 0 });
    const server = guardServer(s.guard, { owner: "owner-token", agent: "agent-token" }, { page: "<script nonce={{nonce}}>", fonts: {} }, CAREFUL).listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as AddressInfo).port;
    const agent = "agent-token", owner = "owner-token";

    const page = await call(port, "/");
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes("token") && String(page.headers["content-security-policy"]).includes("default-src 'none'"));

    const r = JSON.parse((await call(port, "/agent/open", { token: agent, body: ask() })).text);
    assert.equal(r.state, "waiting for the owner");
    for (const [p, body] of [["/owner/state", undefined], ["/owner/decide", { id: r.id, yes: true }], ["/owner/rules", { rules: AUTO }], ["/owner/pause", { paused: false }], ["/owner/off", {}]] as const) {
      assert.equal((await call(port, p, { token: agent, ...(body && { body }) })).status, 401, p);
      assert.equal((await call(port, p, { ...(body && { body }) })).status, 401, p);
    }
    for (const headers of [{ host: "evil.example" }, { origin: "https://evil.example" }, { origin: "null" }] as Record<string, string>[]) assert.equal((await call(port, "/owner/decide", { token: owner, body: { id: r.id, yes: true }, headers })).status, 403);
    assert.equal((await call(port, "/owner/decide", { token: owner, body: "id=1", headers: { "content-type": "text/plain" } })).status, 400);
    assert.equal((await call(port, "/agent/open", { token: agent, body: "x".repeat(20_000) })).status, 400);
    assert.equal(s.x.ordersSent().length, 0);

    const seen = JSON.parse((await call(port, "/agent/status", { token: agent })).text);
    assert.ok(seen.on && seen.waiting.length === 1 && !("owner" in seen) && !("warning" in seen));
    assert.equal(JSON.parse((await call(port, "/agent/ties", { token: agent, body: { address: "0x00000000000000000000000000000000000000d3" } })).text).state, "new");
    assert.equal(JSON.parse((await call(port, "/owner/decide", { token: owner, body: { id: r.id, yes: true } })).text).state, "done");
    assert.equal(s.x.ordersSent().length, 1);
  });
});
