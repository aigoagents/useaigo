// Tickets: paid for once with a wallet, spent later without one. RFC 9497, VOPRF with ristretto255 and SHA-512. Runs in Node and in a browser.
import { ristretto255, ristretto255_oprf } from "@noble/curves/ed25519.js";
import { b64, unb64 } from "./seal.ts";

// `evaluate` is in the library for this mode too, only its types leave it out. A test compares it with the long way round.
const voprf = ristretto255_oprf.voprf as typeof ristretto255_oprf.voprf & { evaluate(secretKey: Uint8Array, input: Uint8Array): Uint8Array };
export const PACK = { count: 20, priceUsd: "0.02", worthUsd: "0.001" } as const;
/** `i` is a random number only the buyer has seen, `o` is aigo's mark on it. */
export interface Ticket { i: string; o: string }
export interface Marked { evaluated: string[]; proof: string }

export const ticketKeys = (seed: Uint8Array) => voprf.deriveKeyPair(seed, new TextEncoder().encode("aigo tickets v1"));

/** The buyer hides fresh random numbers. What aigo gets fits every possible number equally well, whatever computer looks at it later. */
export function blindPack(count: number = PACK.count) {
  const made = Array.from({ length: count }, () => { const input = crypto.getRandomValues(new Uint8Array(32)); return { input, ...voprf.blind(input) }; });
  return {
    blinded: made.map((m) => b64(m.blinded)),
    /** Checks aigo's proof that every mark was made with its one public key, so no buyer can be given a special one. */
    finish({ evaluated, proof }: Marked, publicKey: string): Ticket[] {
      if (evaluated.length !== count) throw new Error("Wrong number of tickets");
      const items = made.map((m, n) => ({ ...m, evaluated: unb64(evaluated[n], 32) }));
      return voprf.finalizeBatch(items, unb64(publicKey, 32), unb64(proof)).map((o, n) => ({ i: b64(made[n]!.input), o: b64(o) }));
    },
  };
}
/** Throws unless this is one full pack of proper, different points. */
export function readBlinded(value: unknown): Uint8Array[] {
  if (!Array.isArray(value) || value.length !== PACK.count || new Set(value).size !== PACK.count) throw new Error("not a pack");
  return value.map((v) => { const p = unb64(v, 32); if (ristretto255.Point.fromBytes(p).is0()) throw new Error("not a point"); return p; });
}
export function markPack({ secretKey, publicKey }: { secretKey: Uint8Array; publicKey: Uint8Array }, blinded: Uint8Array[]): Marked {
  const { evaluated, proof } = voprf.blindEvaluateBatch(secretKey, publicKey, blinded);
  return { evaluated: evaluated.map(b64), proof: b64(proof) };
}
export const markOf = (secretKey: Uint8Array, input: Uint8Array) => voprf.evaluate(secretKey, input);
