// A small stand-in for Base: it writes down payments the way USDC does, and answers the questions the programs ask a node.
import { TRANSFER, word, type Chain } from "../src/network.ts";
import { USED } from "../src/stamp.ts";

export interface FakeLog { address: string; topics: string[]; data: string; transactionHash: string; blockNumber: string }
export class FakeBase {
  chain: Chain; top = 1_000; silent = false; asked: string[] = [];
  txs = new Map<string, { status: string; blockNumber: string; logs: FakeLog[] }>();
  holders = new Map<string, string>(); // ERC-8004 number to owner
  constructor(chain: Chain) { this.chain = chain; }
  /** One transaction with these payments in it, in order. */
  pay(payments: { from: string; to: string; value: string; nonce: string }[], status = "0x1", address: string = this.chain.usdc): string {
    const transactionHash = `0x${(this.txs.size + 1).toString(16).padStart(64, "a")}`, blockNumber = `0x${(++this.top).toString(16)}`;
    const log = (topics: string[], data: string) => ({ address, topics, data, transactionHash, blockNumber });
    this.txs.set(transactionHash, { status, blockNumber, logs: payments.flatMap((p) => [log([USED, word(p.from), p.nonce], "0x"), log([TRANSFER, word(p.from), word(p.to)], `0x${BigInt(p.value).toString(16).padStart(64, "0")}`)]) });
    return transactionHash;
  }
  answer(method: string, params: any[]): unknown {
    if (method === "eth_getTransactionReceipt") return this.txs.get(params[0]) ?? null;
    if (method === "eth_getBlockByNumber") return { timestamp: `0x${(1_700_000_000 + Number(params[0]) * 2).toString(16)}` };
    if (method === "eth_blockNumber") return `0x${this.top.toString(16)}`;
    if (method === "eth_getLogs") return [...this.txs.values()].flatMap((t) => t.logs).filter((l) => (params[0].topics as string[]).every((t, i) => l.topics[i] === t));
    if (method === "eth_call" && params[0].data.startsWith("0xe94a0102")) { // authorizationState of USDC
      const wallet = `0x${params[0].data.slice(10, 74)}`, nonce = `0x${params[0].data.slice(74)}`;
      return `0x${[...this.txs.values()].some((t) => t.status === "0x1" && t.logs.some((l) => l.topics[0] === USED && l.topics[1] === wallet && l.topics[2] === nonce)) ? "1".padStart(64, "0") : "0".repeat(64)}`;
    }
    if (method === "eth_call") { const owner = this.holders.get(String(BigInt(`0x${params[0].data.slice(10)}`))); if (!owner || !params[0].data.startsWith("0x6352211e")) throw new Error("execution reverted"); return word(owner); }
    throw new Error(`unknown ${method}`);
  }
  fetch: typeof fetch = async (_url, init) => {
    if (this.silent) throw new Error("socket closed");
    const { method, params } = JSON.parse(String(init!.body)) as { method: string; params: any[] };
    this.asked.push(method);
    try { return Response.json({ jsonrpc: "2.0", id: 1, result: this.answer(method, params) }); }
    catch (e) { return Response.json({ jsonrpc: "2.0", id: 1, error: { message: (e as Error).message } }); }
  };
}
