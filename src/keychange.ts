// How a post-quantum key hands over to the next one: both keys sign the change, so whoever trusted the old one can follow. Runs in Node and in a browser.
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { b64, fingerprint, unb64 } from "./seal.ts";

/** What the key is for. A change signed for one use is worth nothing for the other. */
export type KeyUse = "aigo identity" | "agent card";
export interface KeyChange { type: "aigo key change v1"; use: KeyUse; from: string; to: string; oldSignature: string; newSignature: string }
interface Pair { publicKey: Uint8Array; secretKey: Uint8Array }

const utf8 = (s: string) => new TextEncoder().encode(s);
const CHANGE = { context: utf8("aigo key change v1") };
/** More hand-overs than this in one chain are refused, so nobody can keep a reader busy. */
export const MOST_CHANGES = 8;
/** Each step takes about 14 KB, so a card carries only its latest ones. */
export const CARD_CHANGES = 3;
const words = (use: string, from: string, to: string) => utf8(JSON.stringify({ use, from, to }));

export function changeKey(use: KeyUse, old: Pair, next: Pair): KeyChange {
  const from = b64(old.publicKey), to = b64(next.publicKey), text = words(use, from, to);
  if (from === to) throw new Error("The new key is the same as the old one");
  return { type: "aigo key change v1", use, from, to, oldSignature: b64(dsa.sign(text, old.secretKey, CHANGE)), newSignature: b64(dsa.sign(text, next.secretKey, CHANGE)) };
}
function holds(c: Partial<KeyChange> | null, use: KeyUse): c is KeyChange {
  if (!c || typeof c !== "object" || c.type !== "aigo key change v1" || c.use !== use || typeof c.from !== "string" || typeof c.to !== "string") return false;
  const text = words(use, c.from, c.to);
  try { return dsa.verify(unb64(c.oldSignature, 3309), text, unb64(c.from, 1952), CHANGE) && dsa.verify(unb64(c.newSignature, 3309), text, unb64(c.to, 1952), CHANGE); } catch { return false; }
}

/**
 * Whether the key somebody shows now is the one you knew, or grew out of it through signed changes. `known` is a fingerprint.
 * Whoever steals an old key can sign a change too. So keep the newest fingerprint you have seen, and start from that one.
 */
export async function follows(known: string, key: string, changes: unknown, use: KeyUse): Promise<boolean> {
  const goal = await fingerprint(key);
  let at = known;
  if (at === goal) return true;
  if (!Array.isArray(changes) || changes.length > MOST_CHANGES) return false;
  for (const c of changes as (Partial<KeyChange> | null)[]) {
    if (typeof c?.from !== "string" || await fingerprint(c.from).catch(() => "") !== at) continue; // a step before the one we know
    if (!holds(c, use)) return false;
    at = await fingerprint(c.to);
    if (at === goal) return true;
  }
  return false;
}
