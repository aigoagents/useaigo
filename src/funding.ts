import { TRANSFER, word, type Chain } from "./network.ts";

/** Whether `from` sent USDC to `to` on this chain in roughly the last 45 days. Reads a public node, newest blocks first. */
export async function sentUsdc(chain: Chain, from: string, to: string, ask: typeof fetch = fetch): Promise<boolean> {
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await ask(chain.logsRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    const body = await res.json() as { result?: T };
    if (body.result == null) throw new Error("Base did not answer");
    return body.result;
  };
  const hex = (n: number) => `0x${n.toString(16)}`;
  let top = Number(await rpc<string>("eth_blockNumber", [])) - 5; // nodes behind one address are not all equally up to date
  for (let i = 0; i < 40 && top > 0; i++, top -= 50_000) {
    const logs = await rpc<unknown[]>("eth_getLogs", [{ address: chain.usdc, fromBlock: hex(Math.max(0, top - 49_999)), toBlock: hex(top), topics: [TRANSFER, word(from), word(to)] }]);
    if (logs.length) return true;
  }
  return false;
}
