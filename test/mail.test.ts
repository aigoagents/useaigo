import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FacilitatorClient } from "@x402/core/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { usdToUnits, type Limits } from "../src/budget.ts";
import { answerChallenge, cardKeyFrom, checkCard, makeCard, type AgentCard, type CardKey } from "../src/card.ts";
import { boxOf, checkIntroduction, introduce, LETTER_LENGTHS, LONGEST_TEXT, mailboxAddress, newMailKeys, openLetter, postage, readMailbox, sealLetter } from "../src/mail.ts";
import { CHAINS } from "../src/network.ts";
import { b64, unb64 } from "../src/seal.ts";
import { buyFrom, offerOf, shopsOf } from "../src/shops.ts";
import { CARD_DOOR, openTill, type Ask, type Till, type TillOptions } from "../src/till.ts";
import { checkRecord, closeLines, QuantumSession, recordKeyFrom, signLine, FIRST, type Entry } from "../web/record-check.ts";

const CLI = path.join(import.meta.dirname, "../npm/dist/cli.js");
const seed = () => crypto.getRandomValues(new Uint8Array(32));
async function agent(name: string, o: { wallet?: `0x${string}` } = {}) {
  const wallet = o.wallet ?? generatePrivateKey(), key = cardKeyFrom(seed());
  return { wallet, key, card: await makeCard(name, privateKeyToAccount(wallet), key) };
}

describe("letters", () => {
  test("only the mailbox it was closed for opens it, and every usual letter has the same length", async () => {
    const mine = newMailKeys(), other = newMailKeys(), to = await readMailbox(await mailboxAddress(mine));
    const short = await sealLetter(to, "hi"), long = await sealLetter(to, "x".repeat(LONGEST_TEXT)), huge = await sealLetter(to, "\u{1F600}".repeat(LONGEST_TEXT / 2));
    assert.deepEqual([short.length, long.length, huge.length], [LETTER_LENGTHS[0], LETTER_LENGTHS[0], LETTER_LENGTHS[1]]);
    assert.deepEqual([postage(short), postage(huge)], [1, 3]);
    assert.equal((await openLetter(mine, short)).text, "hi");
    assert.equal((await openLetter(mine, huge)).text.length, LONGEST_TEXT);
    await assert.rejects(openLetter(other, short), /could not be opened/);
    // Same key, another box: the letter is bound to the place it was sent to.
    await assert.rejects(openLetter({ seed: mine.seed, open: other.open }, short), /could not be opened/);
    assert.notEqual(short, await sealLetter(to, "hi"));
    await assert.rejects(sealLetter(to, " "), /empty/);
    await assert.rejects(sealLetter(to, "x".repeat(LONGEST_TEXT + 1)), /up to/);
  });
  test("a letter changed anywhere on the way does not open", async () => {
    const mine = newMailKeys(), letter = unb64(await sealLetter(await readMailbox(await mailboxAddress(mine)), "pay 10"));
    for (const at of [0, 500, 1087, 1100, 1119, 1125, 1140, 9000, letter.length - 1]) {
      const bad = letter.slice(); bad[at]! ^= 1;
      await assert.rejects(openLetter(mine, b64(bad)), /could not be opened/, `byte ${at}`);
    }
    for (const junk of [undefined, 5, "", "AAAA", {}, b64(letter.slice(0, 900))]) await assert.rejects(openLetter(mine, junk), /could not be opened/);
  });
  test("an address with one wrong character is refused", async () => {
    const address = await mailboxAddress(newMailKeys());
    for (const at of [14, 60, 900, address.length - 3]) await assert.rejects(readMailbox(address.slice(0, at) + (address[at] === "A" ? "B" : "A") + address.slice(at + 1)), /not a mailbox/);
    for (const bad of ["", "aigo-mail-1.", address.slice(0, -5), address + "AA", null, 7, "0x" + "0".repeat(40)]) await assert.rejects(readMailbox(bad), /not a mailbox/);
    assert.equal((await readMailbox(` ${address}\n`)).box.length, 64);
  });
  test("a signed letter names its writer, and nobody can pass it on or sign as someone else", async () => {
    const ann = await agent("Ann"), bob = await agent("Bob"), mine = newMailKeys(), to = await readMailbox(await mailboxAddress(mine));
    const got = await openLetter(mine, await sealLetter(to, "from Ann", { from: ann }));
    assert.deepEqual([got.from?.name, got.from?.wallet], ["Ann", privateKeyToAccount(ann.wallet).address.toLowerCase()]);
    assert.equal((await openLetter(mine, await sealLetter(to, "no name"))).from, undefined);
    // Bob puts Ann's card on a letter he signed himself.
    await assert.rejects(openLetter(mine, await sealLetter(to, "from Ann, honest", { from: { card: ann.card, key: bob.key } })), /did not sign/);
    // Bob received Ann's letter and closes it again for somebody else, with her signature.
    const bobs = newMailKeys(), toBob = await readMailbox(await mailboxAddress(bobs));
    const real = JSON.stringify, now = new Date("2026-12-24T00:00:00Z");
    let taken: { card: AgentCard; signature: string } | undefined;
    JSON.stringify = ((v: any, ...r: []) => { if (v?.from?.signature) taken = v.from; return real(v, ...r); }) as typeof JSON.stringify;
    try { await sealLetter(toBob, "I agree", { from: ann, now }); } finally { JSON.stringify = real; }
    assert.ok(taken);
    JSON.stringify = ((v: any, ...r: []) => real(v?.text === "I agree" && !v.to ? { ...v, from: taken } : v, ...r)) as typeof JSON.stringify;
    let forwarded: string;
    try { forwarded = await sealLetter(to, "I agree", { now }); } finally { JSON.stringify = real; }
    await assert.rejects(openLetter(mine, forwarded), /did not sign/);
  });
  test("an introduction shows when the address was swapped", async () => {
    const ann = await agent("Ann"), eve = await agent("Ann"), mine = await mailboxAddress(newMailKeys()), eves = await mailboxAddress(newMailKeys());
    const intro = await introduce(mine, ann.card, ann.key), print = (await checkCard(ann.card)).fingerprint;
    assert.equal((await checkIntroduction(JSON.parse(JSON.stringify(intro)), print)).mailbox, mine);
    await assert.rejects(checkIntroduction({ ...intro, mailbox: eves }, print), /did not sign/);
    await assert.rejects(checkIntroduction(await introduce(eves, eve.card, eve.key), print), /different key/);
    await assert.rejects(checkIntroduction({ ...intro, card: eve.card }), /did not sign/);
    for (const bad of [null, {}, [], "x", { ...intro, type: "aigo agent card v1" }]) await assert.rejects(checkIntroduction(bad), /not a mailbox introduction/);
  });
});

/* ---------- a card at the door ---------- */

const chain = CHAINS.base, SELLER = "0x000000000000000000000000000000000000dEaD";
let settles = 0;
const facilitator: FacilitatorClient = {
  async getSupported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: chain.network }], extensions: [], signers: {} } as never; },
  async verify(p) { return { isValid: true, payer: (p.payload as any).authorization.from } as never; },
  async settle(p) { settles++; return { success: true, transaction: `0x${"ab".repeat(32)}`, network: chain.network, payer: (p.payload as any).authorization.from } as never; },
};
describe("a card at the door", () => {
  const open: Till[] = [], heard: Ask[] = [];
  after(() => Promise.all(open.map((t) => t.close())));
  const box = async (o: Partial<TillOptions> = {}) => { const t = await openTill({ wares: [{ path: "/dice", price: "0.001", about: "Rolls one fair die", answer: (a) => { heard.push(a); return { rolled: 4 }; } }], payTo: SELLER, chain, port: 0, facilitator, seen: async () => "yes", askCard: true, ...o }); open.push(t); return t; };
  let ann: Awaited<ReturnType<typeof agent>>, bob: typeof ann;
  before(async () => { ann = await agent("Ann"); bob = await agent("Bob"); });
  const show = (a: { card: AgentCard; key: CardKey }) => (challenge: string) => answerChallenge(challenge, a.card, a.key);
  const purse = (at: string, card: boolean): Limits => {
    const limits: Limits = { chain, maxPerCall: usdToUnits("0.01"), maxPerDay: usdToUnits("1"), allowedPayTo: [], stopped: false, ledgerFile: path.join(mkdtempSync(path.join(tmpdir(), "aigo-door-")), "ledger.json") };
    shopsOf(limits).allow(at, [SELLER], card);
    return limits;
  };
  test("sells to an agent that shows its card, once the owner allows that", async () => {
    const t = await box(), url = `${t.address}/dice`;
    assert.equal((await offerOf({ url }, chain)).asksCard, true);
    await assert.rejects(buyFrom({ url }, ann.wallet, purse(t.address, false), "aigo", show(ann)), /only to agents that show their card.*--card/);
    const got = await buyFrom({ url }, ann.wallet, purse(t.address, true), "aigo", show(ann));
    assert.deepEqual([JSON.parse(Buffer.from(got.body).toString()), heard.at(-1)?.card?.name], [{ rolled: 4 }, "Ann"]);
  });
  test("a borrowed card, no card or a wrong one costs nothing", async () => {
    const t = await box(), url = `${t.address}/dice`, before = settles, limits = purse(t.address, true);
    await assert.rejects(buyFrom({ url }, bob.wallet, limits, "aigo", show(ann)), /another wallet|402/);
    await assert.rejects(buyFrom({ url }, ann.wallet, limits, "aigo", show({ card: ann.card, key: bob.key })), /did not accept the card.*Nothing was paid/);
    await assert.rejects(buyFrom({ url }, ann.wallet, limits, "aigo"), /none to show/);
    assert.equal(settles, before);
  });
  test("a challenge works once, only here, and only the named agents get in", async () => {
    const print = (await checkCard(ann.card)).fingerprint, t = await box({ onlyAgents: [print] }), door = t.address + CARD_DOOR;
    const post = async (v: unknown) => { const r = await fetch(door, { method: "POST", body: JSON.stringify(v) }); return [r.status, await r.json() as any] as const; };
    const ask = async (from = door) => (await (await fetch(from)).json() as { challenge: string }).challenge;
    const answer = await answerChallenge(await ask(), ann.card, ann.key);
    assert.equal((await post(answer))[0], 200);
    assert.equal((await post(answer))[0], 403);
    const [status, body] = await post(await answerChallenge(await ask(), bob.card, bob.key));
    assert.ok(status === 403 && /not on the seller's list/.test(body.error));
    const elsewhere = await box();
    assert.equal((await post(await answerChallenge(await ask(elsewhere.address + CARD_DOOR), ann.card, ann.key)))[0], 403);
    for (const junk of [null, {}, [], { challenge: "x" }]) assert.equal((await post(junk))[0], 403);
    await assert.rejects(box({ onlyAgents: ["abc"] }), /64 characters/);
    await assert.rejects(box({ onlyAgents: [] }), /64 characters/);
  });
  test("a box that asks for no card never mentions one", async () => {
    const t = await box({ askCard: false });
    assert.equal((await fetch(t.address + CARD_DOOR)).status, 404);
    assert.equal((await fetch(`${t.address}/dice`)).headers.get("aigo-card"), null);
  });
});

/* ---------- a record with closed lines ---------- */

describe("a record to share", () => {
  let text = "", print = "";
  before(async () => {
    const owner = privateKeyToAccount(generatePrivateKey()), key = privateKeyToAccount(generatePrivateKey()), recordKey = recordKeyFrom(seed()), session = new QuantumSession(recordKey, owner.address, key.address);
    const typedData = { domain: { name: "t", version: "1", chainId: 1, verifyingContract: SELLER as `0x${string}` }, types: { Approve: [{ name: "agentAddress", type: "address" }] }, primaryType: "Approve" as const, message: { agentAddress: key.address } };
    const lines: Entry[] = [];
    const add = async (type: string, data: Record<string, unknown>) => { const e = await signLine({ n: lines.length + 1, at: new Date().toISOString(), type, data, prev: lines.at(-1)?.hash ?? FIRST, by: key.address }, key, session); lines.push(e); };
    await add("start", { owner: owner.address, approval: { typedData, signature: await owner.signTypedData(typedData) }, quantum: session.start });
    await add("proposal", { why: "secret idea" }); await add("refused", { why: "too big" }); await add("send", { coin: "BTC" }); await add("result", { ok: true }); await add("proposal", { why: "another secret" });
    text = lines.map((l) => JSON.stringify(l)).join("\n");
    print = (await checkRecord(text)).sessions[0]!.recordKey!;
  });
  test("closed lines say nothing, and the rest still checks out", async () => {
    const { text: copy, closed } = closeLines(text, ["proposal", "refused"]);
    assert.equal(closed, 3);
    assert.ok(!/secret|too big/.test(copy) && /BTC/.test(copy));
    const r = await checkRecord(copy, print);
    assert.deepEqual([r.problem, r.entries, r.hidden, r.quantum], [undefined, 6, 3, 6]);
    assert.equal((await checkRecord(text, print)).hidden, 0);
    assert.throws(() => closeLines(text, ["start"]), /Cannot hide "start"/);
  });
  test("the program makes the copy and checks it, and never writes over a file", { skip: !existsSync(CLI) && "build first" }, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "aigo-share-")), out = path.join(home, "copy.jsonl");
    writeFileSync(path.join(home, "guard-record.jsonl"), `${text}\n`);
    const run = (...args: string[]) => new Promise<{ code: number; out: string }>((done) => execFile(process.execPath, [CLI, ...args], { env: { ...process.env, AIGO_HOME: home } }, (e, o, err) => done({ code: (e as { code?: number } | null)?.code ?? 0, out: o + err })));
    const made = await run("verify", "--share", out, "--hide", "proposal, refused");
    assert.ok(made.code === 0 && /6 lines, 3 of them closed/.test(made.out), made.out);
    assert.ok(!/secret/.test(readFileSync(out, "utf8")));
    assert.match((await run("verify", "--file", out, "--key", print)).out, /closed 3 lines/);
    assert.match((await run("verify", "--share", out)).out, /exists already/);
    assert.match((await run("verify", "--share", path.join(home, "b.jsonl"), "--hide", "start")).out, /Cannot hide/);
  });
  test("a line that is dropped, swapped, edited or invented shows", async () => {
    const lines = closeLines(text, ["proposal", "refused"]).text.trim().split("\n"), at = (i: number, change: object) => lines.map((l, j) => (j === i ? JSON.stringify({ ...JSON.parse(l), ...change }) : l)).join("\n");
    const bad = async (t: string, why: RegExp) => assert.match((await checkRecord(t)).problem ?? "nothing wrong", why);
    await bad(lines.filter((_, i) => i !== 1).join("\n"), /missing or was moved/);
    await bad([lines[0], lines[2], lines[1], ...lines.slice(3)].join("\n"), /missing or was moved/);
    // Renumbered so the count looks right: the next open line names the hash that should stand before it.
    await bad([lines[0], JSON.stringify({ ...JSON.parse(lines[2]!), n: 2 }), JSON.stringify({ ...JSON.parse(lines[1]!), n: 3 }), ...lines.slice(3)].join("\n"), /missing or was moved/);
    await bad(at(3, { data: { coin: "ETH" } }), /changed after/);
    await bad(at(1, { hash: "0".repeat(64) }), /signature/);
    await bad(at(1, { pqSig: undefined }), /post-quantum/);
    await bad(at(1, { by: SELLER }), /does not belong/);
    await bad(lines.slice(1).join("\n"), /missing or was moved|does not belong/);
  });
});
