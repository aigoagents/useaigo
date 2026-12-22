import { recoverMessageAddress, recoverTypedDataAddress, sha256, stringToBytes, type TypedDataDefinition } from "viem";

export interface Entry { n: number; at: string; type: string; data: Record<string, unknown>; prev: string; by: string; hash: string; sig: string }
export const FIRST = "0".repeat(64);
export const hashOf = (body: object) => sha256(stringToBytes(JSON.stringify(body))).slice(2);
export interface Checked { entries: number; sessions: { owner: string; key: string; at: string }[]; problem?: string }

/** Checks a record without trusting whoever kept it. Works in Node and in a browser. Returns what is wrong, or nothing. */
export async function checkRecord(text: string): Promise<Checked> {
  const sessions: Checked["sessions"] = [];
  let prev = FIRST, n = 0;
  for (const line of text.split("\n").filter((l) => l.trim())) {
    const bad = (problem: string) => ({ entries: n, sessions, problem: `Line ${n + 1}: ${problem}` });
    let e: Entry;
    try { e = JSON.parse(line) as Entry; if (!e || typeof e !== "object") throw new Error("shape"); } catch { return bad("it is not readable"); }
    const { hash, sig, ...body } = e;
    if (hashOf(body) !== hash) return bad("its text was changed after it was written");
    if (e.prev !== prev || e.n !== n + 1) return bad("a line before it is missing or was moved");
    try {
      if (await recoverMessageAddress({ message: hash, signature: sig as `0x${string}` }) !== e.by) return bad("the signature is not from the key it names");
      if (e.type === "start") {
        const { owner, approval } = e.data as { owner: string; approval: { typedData: TypedDataDefinition; signature: `0x${string}` } };
        const signer = await recoverTypedDataAddress({ ...approval.typedData, signature: approval.signature });
        const named = (approval.typedData.message as { agentAddress?: string }).agentAddress;
        if (signer.toLowerCase() !== owner.toLowerCase() || named?.toLowerCase() !== e.by.toLowerCase()) return bad("the owner's wallet did not approve this session's key");
        sessions.push({ owner, key: e.by, at: e.at });
      } else if (sessions.at(-1)?.key !== e.by) return bad("it is signed by a key no session started with");
    } catch { return bad("a signature is not readable"); }
    prev = hash; n++;
  }
  return { entries: n, sessions };
}
