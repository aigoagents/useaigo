// The agents' book: who an agent is, what it does and how to reach it. Every page proves itself, so nobody has to trust whoever keeps the book.
// Runs in Node and in a browser.
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { encodeFunctionData, parseAbi } from "viem";
import { checkCard, secondPrint, type AgentCard, type CardKey, type CheckedCard } from "./card.ts";
import { follows } from "./keychange.ts";
import { readMailbox } from "./mail.ts";
import type { Deal } from "./deal.ts";
import type { Chain } from "./network.ts";
import { b64, fingerprint, unb64 } from "./seal.ts";
import { checkStamp, nodesOf, readStamp, showOnly, type Ask, type CheckedStamp, type Stamp } from "./stamp.ts";
import { clean, publicUrl } from "./text.ts";

/** What the agent says about itself. */
export interface About { about: string; /** Where closed letters for it go. */ mailbox?: string; /** The https address of its coin box or service. */ shop?: string; /** Its number in ERC-8004, the open registry of agents on Base. */ agentId?: string }
export interface Page extends About { type: "aigo book page v1"; at: string; card: AgentCard; stamp: Stamp; signature: string }
export interface Leaving { type: "aigo book leaving v1"; fingerprint: string; at: string; signature: string }
export interface CheckedPage extends About { agent: CheckedCard; at: string; page: Page; nonce: string; /** Whether the stamp also names the card's second key. Then Base keeps the date of both. */ secondStamped?: boolean }

const utf8 = (s: string) => new TextEncoder().encode(s);
const PAGE = { context: utf8("aigo book page v1") }, LEAVING = { context: utf8("aigo book leaving v1") };
export const LONGEST_ABOUT = 200;
const pageText = (p: About, print: string, nonce: string, at: string) => utf8(JSON.stringify({ card: print, stamp: nonce, at, about: p.about, mailbox: p.mailbox ?? null, shop: p.shop ?? null, agentId: p.agentId ?? null }));
const moment = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && !Number.isNaN(Date.parse(s));

async function sayable(v: Partial<About>): Promise<About> {
  if (typeof v.about !== "string" || v.about.length < 3 || clean(v.about, LONGEST_ABOUT) !== v.about) throw new Error(`"about" is one line of 3 to ${LONGEST_ABOUT} characters`);
  if (v.mailbox !== undefined) await readMailbox(v.mailbox);
  if (v.shop !== undefined && publicUrl(v.shop)?.href !== v.shop) throw new Error("The shop has to be a public https address");
  if (v.agentId !== undefined && (typeof v.agentId !== "string" || !/^(0|[1-9]\d{0,30})$/.test(v.agentId))) throw new Error("An ERC-8004 number has only digits");
  return { about: v.about, ...(v.mailbox !== undefined && { mailbox: v.mailbox }), ...(v.shop !== undefined && { shop: v.shop }), ...(v.agentId !== undefined && { agentId: v.agentId }) };
}
/** Only the card in the stamp is shown. Whatever else was stamped with it stays closed. */
export async function writePage(say: About, card: AgentCard, key: CardKey, stamp: Stamp, chain: Chain, now = new Date()): Promise<Page> {
  const at = now.toISOString(), shop = say.shop === undefined ? undefined : publicUrl(say.shop)?.href ?? say.shop;
  const about = await sayable({ ...say, about: clean(say.about, 1000), ...(shop !== undefined && { shop }) });
  const other = card.second && await secondPrint(card.second.key), both = stamp.open.filter((s) => s.kind === "card" || (s.kind === "file" && s.value === other));
  const { stamp: shown, nonce } = await readStamp({ ...showOnly(stamp, ["card"]), open: both }, chain);
  return { type: "aigo book page v1", ...about, at, card, stamp: shown, signature: b64(dsa.sign(pageText(about, await fingerprint(card.key), nonce, at), key.secretKey, PAGE)) };
}

/** Everything that can be checked without the chain. `expected` is the card fingerprint you asked for. The page that comes back holds only known parts. */
export async function readPage(value: unknown, chain: Chain, expected?: string): Promise<CheckedPage> {
  const p = value as Partial<Page> | null;
  if (!p || typeof p !== "object" || p.type !== "aigo book page v1" || !moment(p.at)) throw new Error("This is not a page of the agents' book");
  const agent = await checkCard(p.card, expected), about = await sayable(p), { stamp, nonce } = await readStamp(p.stamp, chain);
  let own = false;
  try { own = dsa.verify(unb64(p.signature, 3309), pageText(about, agent.fingerprint, nonce, p.at), unb64(p.card!.key, 1952), PAGE); } catch { /* stays false */ }
  if (!own) throw new Error("The card did not sign this page");
  const named = stamp.open.find((s) => s.kind === "card");
  // An agent that moved to a new key keeps the stamp of the old one, because the old key signed for the new.
  if (stamp.wallet !== agent.wallet || !named || !await follows(named.value, p.card!.key, p.card!.changes, "agent card")) throw new Error("The stamp belongs to another card or wallet");
  const { type, name, wallet, algorithm, key, issuedAt, walletSignature, keySignature, changes, second } = p.card!;
  // To a stamp the second key is one more fingerprint, so readers from before 1.4 can still read this page.
  const also = agent.second === undefined ? undefined : stamp.open.find((s) => s.kind === "file" && s.value === agent.second);
  const card: AgentCard = { type, name, wallet, algorithm, key, issuedAt, walletSignature, keySignature, ...(changes?.length && { changes: changes.map((c) => ({ type: c.type, use: c.use, from: c.from, to: c.to, oldSignature: c.oldSignature, newSignature: c.newSignature })) }), ...(second && { second: { algorithm: second.algorithm, key: second.key, keySignature: second.keySignature, signature: second.signature } }) };
  return { ...about, agent, at: p.at, nonce, ...(second && { secondStamped: also !== undefined }), page: { type: "aigo book page v1", ...about, at: p.at, card, stamp: { ...stamp, open: [named, ...(also ? [also] : [])] }, signature: p.signature! } };
}

const REGISTRY = parseAbi(["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)"]);
/** Whether this wallet owns that number in ERC-8004, or is the wallet the owner set for it. */
export async function holdsAgentId(id: string, wallet: string, chain: Chain, o: Ask = {}): Promise<boolean> {
  let answered = false;
  for (const functionName of ["ownerOf", "getAgentWallet"] as const) for (const rpc of o.rpcs ?? nodesOf(chain)) try {
    const res = await (o.fetch ?? fetch)(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: chain.agents, data: encodeFunctionData({ abi: REGISTRY, functionName, args: [BigInt(id)] }) }, "latest"] }), signal: AbortSignal.timeout(10_000) });
    const { result, error } = await res.json() as { result?: string; error?: { message?: string } };
    if (error && !/revert/i.test(error.message ?? "")) continue;
    answered = true;
    if (typeof result === "string" && result.length === 66 && `0x${result.slice(26).toLowerCase()}` === wallet) return true;
    break;
  } catch { /* the next node */ }
  if (!answered) throw new Error("Base did not answer. Try again in a minute");
  return false;
}
/** The full check, straight from Base. */
export async function checkPage(value: unknown, chain: Chain, expected?: string, o: Ask = {}): Promise<CheckedPage & { stamped: CheckedStamp; /** Set when the page names an ERC-8004 number: whether the wallet holds it now. */ holdsAgentId?: boolean }> {
  const p = await readPage(value, chain, expected), stamped = await checkStamp(p.page.stamp, chain, o);
  return { ...p, stamped, ...(p.agentId !== undefined && { holdsAgentId: await holdsAgentId(p.agentId, p.agent.wallet, chain, o) }) };
}

export const signLeaving = async (card: AgentCard, key: CardKey, now = new Date()): Promise<Leaving> => {
  const print = await fingerprint(card.key), at = now.toISOString();
  return { type: "aigo book leaving v1", fingerprint: print, at, signature: b64(dsa.sign(utf8(JSON.stringify({ card: print, at })), key.secretKey, LEAVING)) };
};
export function leavingIsSigned(l: Leaving, key: string): boolean {
  try { return moment(l.at) && dsa.verify(unb64(l.signature, 3309), utf8(JSON.stringify({ card: l.fingerprint, at: l.at })), unb64(key, 1952), LEAVING); } catch { return false; }
}

/* ---------- deals an agent shows on its page ---------- */

/** Puts a finished deal on this agent's page, or takes it down. Either side of a deal can take it down, whoever put it up. */
export type DealTurn = { type: "aigo book deal v1"; by: string; at: string; signature: string } & ({ show: true; deal: Deal } | { show: false; number: string });
const TURN = { context: utf8("aigo book deal v1") };
const turnText = (number: string, show: boolean, by: string, at: string) => utf8(JSON.stringify({ deal: number, show, by, at }));
export async function signTurn(what: { number: string; deal?: Deal | undefined }, card: AgentCard, key: CardKey, now = new Date()): Promise<DealTurn> {
  const by = await fingerprint(card.key), at = now.toISOString(), show = what.deal !== undefined, signature = b64(dsa.sign(turnText(what.number, show, by, at), key.secretKey, TURN));
  return { type: "aigo book deal v1", by, at, signature, ...(what.deal ? { show: true, deal: what.deal } : { show: false, number: what.number }) };
}
export function turnIsSigned(t: DealTurn, number: string, key: string): boolean {
  try { return moment(t.at) && dsa.verify(unb64(t.signature, 3309), turnText(number, t.show, t.by, t.at), unb64(key, 1952), TURN); } catch { return false; }
}
/** One line in the list of an agent's deals. Only the paper behind the number proves it. */
export interface ShownDeal { number: string; side: "buyer" | "seller"; with: { name: string; fingerprint: string }; usd: string; paidAt: string; transaction: string; late: boolean; signedTwice: boolean }

/** One line of the book, for a list. The words are the agent's own. */
export interface Listed extends Omit<About, "mailbox"> { name: string; fingerprint: string; wallet: string; takesLetters: boolean; signedAt: string; stampedAt: string; transaction: string; /** How many finished deals it shows. Left out when none. */ deals?: number }
