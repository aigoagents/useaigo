import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CHAINS } from "../src/network.ts";
import { compareOnBase, Origins } from "../src/origin.ts";

const chain = CHAINS.base, DAY = 432_000, TOP = 70 * DAY; // five blocks a second
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
interface Move { block: number; from: string; to: string; usdc?: number; eth?: number; signed?: boolean }

/** A small Base with its own past. It answers like the real nodes do, and can be told to fail. */
function base(moves: Move[], o: { busy?: string[]; contracts?: string[]; down?: string[]; broken?: boolean } = {}) {
  const asked: string[] = [], at = (block: string) => (block === "latest" ? Infinity : Number(block)), word = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const held = (a: string, b: number, coin: "usdc" | "eth") => moves.filter((m) => m.block <= b && m[coin]).reduce((s, m) => s + (same(m.to, a) ? m[coin]! : 0) - (same(m.from, a) ? m[coin]! : 0), 0);
  const logs = (f: any) => moves.filter((m) => m.usdc && m.block >= Number(f.fromBlock) && m.block <= Number(f.toBlock) && (!f.topics[1] || f.topics[1] === word(m.from)) && (!f.topics[2] || f.topics[2] === word(m.to)))
    .map((m) => ({ topics: [f.topics[0], word(m.from), word(m.to)], data: `0x${Math.round(m.usdc! * 1e6).toString(16).padStart(64, "0")}`, blockNumber: `0x${m.block.toString(16)}` }));
  const answer = (method: string, p: any[]): unknown => {
    if (method === "eth_blockNumber") return `0x${(TOP + 50).toString(16)}`;
    if (method === "eth_getCode") return o.contracts?.includes(p[0]) ? "0x6080" : "0x";
    if (method === "eth_getTransactionCount") return `0x${(o.busy?.includes(p[0]) ? 90_000 : moves.filter((m) => !m.signed && same(m.from, p[0]) && m.block <= at(p[1])).length).toString(16)}`;
    if (method === "eth_getBalance") return `0x${(BigInt(Math.max(0, Math.round(held(p[0], at(p[1]), "eth") * 1e9))) * 1_000_000_000n).toString(16)}`;
    if (method === "eth_call") return `0x${Math.max(0, Math.round(held(`0x${p[0].data.slice(-40)}`, at(p[1]), "usdc") * 1e6)).toString(16).padStart(64, "0")}`;
    if (method === "eth_getBlockByNumber") return { timestamp: `0x${(1_700_000_000 + Number(p[0]) / 5).toString(16).split(".")[0]}`, transactions: moves.filter((m) => m.eth && m.block === Number(p[0]) && !o.contracts?.includes(m.from)).map((m) => ({ from: m.from, to: m.to, value: "0x5af3107a4000" })) };
    if (method === "eth_getLogs") return logs(p[0]);
    throw new Error(method);
  };
  const fetcher = (async (url: string, init: { body: string }) => {
    asked.push(url);
    if (o.broken || o.down?.includes(url)) return Response.json({ error: { message: "too many requests" } }, { status: 429 });
    return Response.json(JSON.parse(init.body).map((q: any) => ({ id: q.id, result: answer(q.method, q.params) })).reverse());
  }) as unknown as typeof fetch;
  return { asked, o: { chain, fetch: fetcher, wait: async () => {} } };
}

describe("where a wallet's first money came from", () => {
  const [me, friend, exchange, bridge] = [A(0xa1), A(0xb2), A(0xc3), A(0xd4)];
  test("follows the money back to a place that strangers share, on the exact block", async () => {
    const s = base([{ block: 1_234_567, from: exchange, to: friend, eth: 0.5 }, { block: 9_000_001, from: friend, to: me, usdc: 20 }, { block: 9_000_900, from: friend, to: me, usdc: 5 }], { busy: [exchange] });
    const o = await new Origins(s.o).read(me.toUpperCase().replace("0X", "0x"));
    assert.deepEqual(o.steps.map((x) => [x.block, x.coin, x.amount, x.from, x.kind]), [[9_000_001, "USDC", 20, friend, "wallet"], [1_234_567, "ETH", 0.5, exchange, "busy"]]);
  });
  test("names no sender when the money came out of a contract, and nothing for an empty wallet", async () => {
    const s = base([{ block: 5_000_000, from: bridge, to: me, eth: 0.1 }], { contracts: [bridge] });
    assert.deepEqual((await new Origins(s.o).read(me)).steps.map((x) => [x.block, x.from]), [[5_000_000, undefined]]);
    assert.deepEqual((await new Origins(s.o).read(friend)).steps, []);
  });
  test("finds the first filling of a wallet that signed payments emptied and somebody else filled again", async () => {
    const s = base([{ block: TOP - 2 * DAY, from: friend, to: me, usdc: 1 }, { block: TOP - 2 * DAY + 900, from: me, to: bridge, usdc: 1, signed: true }, { block: TOP - 9_000, from: exchange, to: me, usdc: 3 }]);
    const o = await new Origins(s.o).read(me);
    assert.deepEqual([o.steps[0]!.block, o.steps[0]!.from], [TOP - 2 * DAY, friend]);
    // Emptied again now, so its balance shows nothing at all.
    const gone = base([{ block: TOP - 2 * DAY, from: friend, to: me, usdc: 1 }, { block: TOP - 900, from: me, to: bridge, usdc: 1, signed: true }]);
    assert.equal((await new Origins(gone.o).read(me)).steps[0]!.from, friend);
  });
  test("stops when the trail goes in a circle", async () => {
    const s = base([{ block: 100, from: friend, to: me, eth: 1 }, { block: 100, from: me, to: friend, usdc: 1 }]);
    assert.ok((await new Origins({ ...s.o, hops: 9 }).read(me)).steps.length <= 2);
  });
  test("asks the next node when one is busy, and never turns silence into a clean answer", async () => {
    const moves = [{ block: 9_000_001, from: friend, to: me, usdc: 20 }];
    const s = base(moves, { down: [chain.pastRpcs[0]!] });
    assert.equal((await new Origins(s.o).read(me)).steps[0]!.from, friend); assert.ok(s.asked.includes(chain.pastRpcs[1]!));
    await assert.rejects(new Origins(base(moves, { broken: true }).o).read(me));
    await assert.rejects(new Origins(base(moves, { down: [chain.logsRpc] }).o).read(me));
  });
});

describe("two wallets side by side on Base", () => {
  const [a, b, funder, exchange] = [A(0xa1), A(0xb2), A(0xc3), A(0xd4)];
  test("tells a direct tie, a shared funder and a shared exchange apart", async () => {
    const direct = await compareOnBase(base([{ block: 9_000_000, from: a, to: b, usdc: 20 }]).o, a, b);
    assert.match(direct.direct.join(), /first money/);
    const shared = await compareOnBase(base([{ block: 9_000_000, from: funder, to: a, usdc: 20 }, { block: 9_100_000, from: funder, to: b, eth: 1 }]).o, a, b);
    assert.deepEqual(shared, { direct: [], shared: [funder] });
    const strangers = await compareOnBase(base([{ block: 9_000_000, from: exchange, to: a, usdc: 20 }, { block: 9_100_000, from: exchange, to: b, eth: 1 }], { busy: [exchange] }).o, a, b);
    assert.deepEqual(strangers, { direct: [], shared: [] });
  });
});
