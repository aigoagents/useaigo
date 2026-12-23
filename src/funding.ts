import { TRANSFER, word, type Chain } from "./network.ts";

/** Whether `from` sent USDC to `to` on this chain in roughly the last week, at the five blocks a second Base makes now. Reads a public node, newest blocks first. */
export async function sentUsdc(chain: Chain, from: string, to: string, ask: typeof fetch = fetch): Promise<boolean> {
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await ask(chain.logsRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    const body = await res.json() as { result?: T };
    if (body.result == null) throw new Error("Base did not answer");
    return body.result;
  };
  const hex = (n: number) => `0x${n.toString(16)}`;
  let top = Number(await rpc<string>("eth_blockNumber", [])) - 5; // nodes behind one address are not all equally up to date
  for (let i = 0; i < 8 && top > 0; i++) {
    const starts: number[] = [];
    for (let n = 0; n < 8 && top > 0; n++, top -= 50_000) starts.push(top);
    const found = await Promise.all(starts.map((at) => rpc<unknown[]>("eth_getLogs", [{ address: chain.usdc, fromBlock: hex(Math.max(0, at - 49_999)), toBlock: hex(at), topics: [TRANSFER, word(from), word(to)] }])));
    if (found.some((logs) => logs.length)) return true;
  }
  return false;
}
