import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { build } from "esbuild";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { answerChallenge, cardKeyFrom, checkAnswer, checkCard, makeCard, newChallenge, secondPrint, slim, type AgentCard } from "../src/card.ts";
import { b64, fingerprint } from "../src/seal.ts";

const wallet = privateKeyToAccount(generatePrivateKey()), other = privateKeyToAccount(generatePrivateKey());
const seed = () => crypto.getRandomValues(new Uint8Array(32)), key = cardKeyFrom(seed()), thief = cardKeyFrom(seed());

describe("agent card", () => {
  test("a good card gives back exactly what was signed, also after a trip through JSON", async () => {
    const card = await makeCard("Harbour watch", wallet, key), print = await fingerprint(b64(key.publicKey));
    const c = await checkCard(JSON.parse(JSON.stringify({ ...card, verified: true, note: "trust me" })), print);
    assert.deepEqual(c, { name: "Harbour watch", wallet: wallet.address.toLowerCase(), fingerprint: print, issuedAt: card.issuedAt, second: await secondPrint(card.second!.key) });
  });
  test("the second key stands or falls with the card, and grows from the same seed", async () => {
    const from = seed(), a = await makeCard("Harbour watch", wallet, cardKeyFrom(from)), b = await makeCard("New name", other, cardKeyFrom(from)), foreign = await makeCard("Harbour watch", other, thief);
    assert.equal(a.second!.key, b.second!.key); assert.notEqual(a.second!.key, foreign.second!.key);
    // Signed by the first key, but over another card; a stranger's key; and each part broken on its own.
    for (const second of [b.second!, foreign.second!, { ...a.second!, key: foreign.second!.key }, { ...a.second!, signature: foreign.second!.signature }, { ...a.second!, keySignature: foreign.second!.keySignature }, { ...a.second!, algorithm: "none" }, null, {}, "yes"])
      await assert.rejects(checkCard({ ...a, second }), /second key/);
    // Without it the card is one from before 1.4: good, and the result says nothing about a second key.
    const old = await checkCard(slim(a)); assert.equal(old.second, undefined); assert.equal(old.fingerprint, (await checkCard(a)).fingerprint);
  });
  test("every changed part is noticed", async () => {
    const card = await makeCard("Harbour watch", wallet, key), foreign = await makeCard("Harbour watch", other, thief);
    const changes: Partial<Record<keyof AgentCard, unknown>>[] = [{ name: "Harbour Watch" }, { wallet: other.address.toLowerCase() }, { wallet: wallet.address }, { issuedAt: "2020-01-01T00:00:00.000Z" }, { issuedAt: "today" }, { key: foreign.key }, { key: "" },
      { keySignature: foreign.keySignature }, { keySignature: undefined }, { walletSignature: foreign.walletSignature }, { walletSignature: "0x" }, { algorithm: "none" }, { type: "aigo agent card v2" }, { name: "Bank\nWallet: 0x0" }, { name: 5 }];
    for (const change of changes) await assert.rejects(checkCard({ ...card, ...change }), Error, JSON.stringify(change));
    for (const junk of [null, 5, "card", [], {}]) await assert.rejects(checkCard(junk), /not an agent card/);
  });
  test("neither half alone is enough", async () => {
    // Somebody else's wallet, own key: the wallet's signature is missing. Somebody else's key, own wallet: the key's is.
    const mine = await makeCard("Harbour watch", wallet, key), theirs = await makeCard("Harbour watch", other, thief, new Date(mine.issuedAt));
    await assert.rejects(checkCard({ ...theirs, wallet: mine.wallet, walletSignature: mine.walletSignature }), /did not sign/);
    await assert.rejects(checkCard({ ...theirs, key: mine.key, keySignature: mine.keySignature }), /did not sign/);
  });
  test("a kept fingerprint catches a new key for the same wallet, and survives a new wallet", async () => {
    const print = await fingerprint(b64(key.publicKey));
    await assert.rejects(checkCard(await makeCard("Harbour watch", wallet, thief), print), /different key/);
    assert.equal((await checkCard(await makeCard("New name", other, key), print)).fingerprint, print);
  });
  test("names cannot carry anything else", async () => {
    for (const name of ["", " a", "a ", "a\nb", "а", "<b>", "a".repeat(41)]) await assert.rejects(makeCard(name, wallet, key), /1 to 40/);
  });
});

describe("a challenge", () => {
  const card = makeCard("Harbour watch", wallet, key);
  test("is met only by the key, for this challenge, in time", async () => {
    const ask = newChallenge("Shop.example.com"), good = await answerChallenge(ask, await card, key), at = Date.parse(good.at);
    assert.equal((await checkAnswer(JSON.parse(JSON.stringify(good)), ask)).name, "Harbour watch");
    await assert.rejects(checkAnswer(good, newChallenge("shop.example.com")), /different challenge/);
    await assert.rejects(checkAnswer(good, ask, { now: at + 300_001 }), /too old/); await assert.rejects(checkAnswer(good, ask, { now: at - 61_000 }), /too old/);
    await assert.rejects(checkAnswer({ ...good, at: new Date(at + 1).toISOString() }, ask), /not signed/);
    await assert.rejects(checkAnswer(await answerChallenge(ask, await card, thief), ask), /not signed/); // holds a copy of the card only
    await assert.rejects(checkAnswer({ ...good, signature: (await card).keySignature }, ask), /not signed/); // a signature made for something else
    await assert.rejects(checkAnswer(await card, ask), /not an answer/);
  });
  test("must have the right shape", async () => {
    assert.match(newChallenge("localhost:4022"), /^localhost:4022\/[0-9a-f]{64}$/);
    for (const host of ["", "a b", "a/b", "a|b", "https://a.com"]) assert.throws(() => newChallenge(host));
    for (const bad of ["", "shop.example.com", "shop.example.com/12", `${newChallenge("a.com")}/x`]) await assert.rejects(answerChallenge(bad, await card, key), /not a challenge/);
  });
});

test("the program keeps one key, answers only the right place, and never prints a secret", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aigo-card-")), file = path.join(dir, "agent.mjs");
  await build({ entryPoints: ["web/agent.ts"], bundle: true, platform: "node", format: "esm", target: "node24", outfile: file, logLevel: "silent", loader: { ".html": "text", ".md": "text", ".woff2": "binary" }, define: { AIGO: JSON.stringify({ site: "http://127.0.0.1:9", chain: "base", payTo: other.address }) }, banner: { js: "import{createRequire as r}from'node:module';const require=r(import.meta.url);" } });
  const go = (...args: string[]) => new Promise<{ code: number; out: string }>((done) => execFile(process.execPath, [file, ...args], { env: { ...process.env, AIGO_HOME: dir, BUYER_PRIVATE_KEY: "" } }, (e, a, b) => done({ code: e ? 1 : 0, out: a + b })));
  assert.match((await go("card", "--name", "Mine")).out, /No wallet yet/); await go("wallet");
  const first = await go("card", "--name", "Mine"), again = await go("card", "--name", "Mine two"), print = (s: string) => /Fingerprint: (\w{64})/.exec(s)![1];
  assert.equal(print(first.out), print(again.out));
  // Moving to a new key: the old one signs, is kept, and whoever knew it can follow, up to three moves back.
  const card = path.join(dir, "agent-card.json"), read = () => JSON.parse(readFileSync(card, "utf8")) as AgentCard, moving = path.join(dir, "agent-key.json"), start = readFileSync(moving, "utf8"), prints = [print(first.out)!];
  for (let i = 0; i < 4; i++) { const r = await go("card", "renew"); assert.equal(r.code, 0, r.out); assert.ok(!r.out.includes(JSON.parse(readFileSync(moving, "utf8")).seed)); prints.push((await checkCard(read())).fingerprint); }
  assert.equal(new Set(prints).size, 5); assert.ok(readFileSync(card).length < 80_000);
  assert.equal((await checkCard(read(), prints[1])).movedFrom, prints[1]); await assert.rejects(checkCard(read(), prints[0]), /different key/);
  const kept = readdirSync(dir).filter((f) => f.startsWith("agent-key-until-")).sort(); assert.equal(kept.length, 4); assert.equal(readFileSync(path.join(dir, kept[0]!), "utf8"), start);
  assert.match((await go("card", "check", card, "--key", prints[3]!)).out, /moved to a new key/);
  await go("card", "--name", "Mine two"); assert.equal((await checkCard(read(), prints[3])).movedFrom, prints[3]); // a new name keeps the history
  first.out = first.out.replace(prints[0]!, prints[4]!);
  assert.match((await go("card")).out, /Mine two/);
  const ask = (await go("card", "ask", "shop.example.com")).out.trim();
  assert.match((await go("card", "answer", ask, "--to", "other.example.com")).out, /not from other/); assert.equal((await go("card", "answer", ask)).code, 1);
  const answer = await go("card", "answer", ask, "--to", "shop.example.com"), saved = path.join(dir, "answer.json"); writeFileSync(saved, answer.out);
  assert.match((await go("card", "check", saved, "--challenge", ask, "--key", print(first.out)!)).out, /holds this card's key right now/);
  const secrets = [JSON.parse(readFileSync(path.join(dir, "agent-key.json"), "utf8")).seed, JSON.parse(readFileSync(path.join(dir, "wallet.json"), "utf8")).privateKey];
  for (const s of secrets) for (const o of [first, again, answer]) assert.ok(!o.out.includes(s));
  writeFileSync(path.join(dir, "agent-key.json"), JSON.stringify({ seed: b64(seed()) }));
  assert.match((await go("card", "answer", ask, "--to", "shop.example.com")).out, /do not belong together/);
});
