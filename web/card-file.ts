// Where this computer keeps the agent's own post-quantum key and its card. Neither can move money.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { answerChallenge, askerOf, cardKeyFrom, checkCard, makeCard, type AgentCard, type CardAnswer, type CardKey } from "../src/card.ts";
import { b64, fingerprint, unb64 } from "../src/seal.ts";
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
export async function issueCard(name: string, own?: string): Promise<AgentCard> {
  const wallet = readKey(own);
  if (!wallet) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const card = await makeCard(name, privateKeyToAccount(wallet), key(true)), next = `${cardFile}.new`;
  writeFileSync(next, `${JSON.stringify(card, null, 1)}\n`, { mode: 0o600 }); renameSync(next, cardFile);
  return card;
}
/** Answers a challenge, but only for the place the caller believes it is talking to. */
export async function answerAs(challenge: string, to: string): Promise<CardAnswer> {
  if (askerOf(challenge) !== to.toLowerCase()) throw new Error(`This challenge comes from ${askerOf(challenge)}, not from ${to}. Do not answer it`);
  const card = savedCard();
  if (!card) throw new Error(`No card yet. The owner makes one with: ${run} card --name "Your agent"`);
  await checkCard(card);
  const own = key(false);
  if (await fingerprint(card.key) !== await fingerprint(b64(own.publicKey))) throw new Error("The card and the key on this computer do not belong together. Make the card again");
  return answerChallenge(challenge, card, own);
}
