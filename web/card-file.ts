// Where this computer keeps the agent's own post-quantum key and its card. Neither can move money.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { answerChallenge, askerOf, cardKeyFrom, checkCard, makeCard, slim, type AgentCard, type CardAnswer, type CardKey } from "../src/card.ts";
import { CARD_CHANGES, changeKey } from "../src/keychange.ts";
import { b64, unb64 } from "../src/seal.ts";
import { chain, home, readKey, run } from "./home.ts";

const live = (name: string) => path.join(home, chain.live ? name : `test-${name}`);
export const cardFile = live("agent-card.json");
const keyFile = live("agent-key.json");
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };

function key(make: boolean): CardKey {
  const text = read(keyFile);
  if (text !== undefined) {
    try { return cardKeyFrom(unb64((JSON.parse(text) as { seed: string }).seed, 32)); }
    catch { throw new Error(`The agent key ${keyFile} is damaged. Put back a copy, or move it somewhere else to start with a new key`); }
  }
  if (!make) throw new Error(`${keyFile} is missing. Put it back, or make a new card with: ${run} card --name "Your agent"`);
  const seed = crypto.getRandomValues(new Uint8Array(32));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = openSync(keyFile, "wx", 0o600); // never over an existing key
  try { writeSync(fd, `${JSON.stringify({ use: "aigo agent card key", algorithm: "ML-DSA-65", seed: b64(seed) })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return cardKeyFrom(seed);
}
export function savedCard(): AgentCard | undefined {
  const text = read(cardFile);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as AgentCard; } catch { throw new Error(`${cardFile} is damaged. Make it again with: ${run} card --name "Your agent"`); }
}
/** Signs a card for this agent's wallet. An older card is replaced, the key behind it stays, so its fingerprint does too. */
export async function issueCard(name: string, given?: string): Promise<AgentCard> {
  const wallet = readKey(given);
  if (!wallet) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const own = key(true), old = savedCard();
  // The steps that led to this key stay on the card, or agents who knew an older one would lose track.
  const card = await makeCard(name, privateKeyToAccount(wallet), own, new Date(), old?.key === b64(own.publicKey) ? old.changes : []), next = `${cardFile}.new`;
  writeFileSync(next, `${JSON.stringify(card, null, 1)}\n`, { mode: 0o600 }); renameSync(next, cardFile);
  return card;
}
/** Moves this agent to a new key. The old one signs for the new one, so whoever knows the old fingerprint can follow. The old key file is kept under another name. */
export async function renewKey(given?: string): Promise<{ card: AgentCard; oldKeyFile: string }> {
  const wallet = readKey(given), card = savedCard(), old = key(false);
  if (!wallet) throw new Error(`No wallet yet. Run: ${run} wallet`);
  if (!card) throw new Error(`No card yet. Make one with: ${run} card --name "Your agent"`);
  if (card.key !== b64(old.publicKey)) throw new Error("The card and the key on this computer do not belong together. Make the card again");
  const seed = crypto.getRandomValues(new Uint8Array(32)), next = cardKeyFrom(seed);
  const fresh = await makeCard(card.name, privateKeyToAccount(wallet), next, new Date(), [...card.changes ?? [], changeKey("agent card", old, next)].slice(-CARD_CHANGES));
  const oldKeyFile = `${keyFile.slice(0, -5)}-until-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, waiting = `${keyFile}.new`, paper = `${cardFile}.new`;
  const fd = openSync(waiting, "w", 0o600);
  try { writeSync(fd, `${JSON.stringify({ use: "aigo agent card key", algorithm: "ML-DSA-65", seed: b64(seed) })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  writeFileSync(paper, `${JSON.stringify(fresh, null, 1)}\n`, { mode: 0o600 });
  renameSync(keyFile, oldKeyFile); renameSync(waiting, keyFile); renameSync(paper, cardFile);
  return { card: fresh, oldKeyFile };
}
/** The card and the key behind it, for signing as this agent. With `whole`, the card keeps its second key, which makes it 15 KB bigger. */
export async function cardWithKey(whole = false): Promise<{ card: AgentCard; key: CardKey }> {
  const card = savedCard();
  if (!card) throw new Error(`No card yet. The owner makes one with: ${run} card --name "Your agent"`);
  await checkCard(card);
  const own = key(false);
  if (card.key !== b64(own.publicKey)) throw new Error("The card and the key on this computer do not belong together. Make the card again");
  return { card: whole ? card : slim(card), key: own };
}
/** Answers a challenge, but only for the place the caller believes it is talking to. */
export async function answerAs(challenge: string, to: string): Promise<CardAnswer> {
  if (askerOf(challenge) !== to.toLowerCase()) throw new Error(`This challenge comes from ${askerOf(challenge)}, not from ${to}. Do not answer it`);
  const { card, key: own } = await cardWithKey();
  return answerChallenge(challenge, card, own);
}
