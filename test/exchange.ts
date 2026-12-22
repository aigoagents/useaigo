import { createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { recoverTypedDataAddress } from "viem";

/** A small pretend Hyperliquid that keeps positions, orders and fills, and only obeys keys the owner approved. */
export function pretendExchange() {
  const x = {
    marks: { BTC: 45000, ETH: 1500, "xyz:NVDA": 135 } as Record<string, number>,
    margin: 100,
    positions: new Map<string, { size: number; entry: number; leverage: number }>(),
    orders: [] as { coin: string; oid: number; triggerPx: string; sz: string }[],
    fills: [] as { coin: string; dir: string; closedPnl: string; fee: string; oid: number; cloid?: string }[],
    sent: [] as any[],
    approved: new Set<string>(),
    fees: new Map<string, number>(), // builder and the rate the owner agreed to
    dropStops: 0, // how many stop losses the exchange loses
    refuseStops: false,
    offline: false,
    ledger: {} as Record<string, { time: number; delta: object }[]>, // money movements by account, lower case
    loseAnswer: false,
  };
  const names = ["BTC", "ETH", "xyz:NVDA"];
  const assetOf: Record<number, string> = { 0: "BTC", 1: "ETH", 110000: "xyz:NVDA" };
  let oid = 100;

  function info(b: any): unknown {
    const mine = (coin: string) => Boolean(b.dex) === coin.includes(":");
    switch (b.type) {
      case "meta": return b.dex ? { collateralToken: 0, universe: [{ name: "xyz:NVDA", szDecimals: 3, maxLeverage: 10 }] } : { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 25 }] };
      case "perpDexs": return [null, { name: "xyz" }];
      case "perpCategories": return [["xyz:NVDA", "stocks"]];
      case "maxBuilderFee": return x.fees.get(b.builder.toLowerCase()) ?? 0;
      case "userRole": return { role: "user" };
      case "userNonFundingLedgerUpdates": return x.ledger[b.user.toLowerCase()] ?? [];
      case "referral": return { referredBy: null };
      case "extraAgents": return [];
      case "subAccounts": return null;
      case "activeAssetData": return { markPx: String(x.marks[b.coin]), availableToTrade: [String(x.margin), String(x.margin)], leverage: { type: "cross", value: 20 } };
      case "clearinghouseState": return { time: Date.now(), assetPositions: names.filter((n) => mine(n) && x.positions.has(n)).map((coin) => {
        const p = x.positions.get(coin)!; const mark = x.marks[coin]!;
        return { position: { coin, szi: String(p.size), entryPx: String(p.entry), positionValue: String(Math.abs(p.size) * mark), unrealizedPnl: String((mark - p.entry) * p.size), liquidationPx: null, leverage: { type: "isolated", value: p.leverage } } };
      }) };
      case "frontendOpenOrders": return x.orders.filter((o) => mine(o.coin)).map((o) => ({ ...o, reduceOnly: true, orderType: "Stop Market", limitPx: o.triggerPx, isTrigger: true, side: "A" }));
      case "userFillsByTime": return x.fills;
      case "orderStatus": { const f = x.fills.find((i) => i.cloid === b.oid); return f ? { status: "order", order: { status: "filled" } } : { status: "unknownOid" }; }
      default: throw new Error(`pretend exchange: ${b.type}`);
    }
  }

  function act(a: any): unknown {
    const ok = { status: "ok", response: { type: "default" } };
    if (a.type === "updateLeverage") return ok;
    if (a.type === "cancel") { x.orders = x.orders.filter((o) => !a.cancels.some((c: any) => c.o === o.oid)); return { status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } }; }
    if (a.type === "order" && a.builder && (x.fees.get(a.builder.b) ?? 0) < a.builder.f) return { status: "err", response: "Builder fee has not been approved." };
    if (a.type !== "order") throw new Error(`pretend exchange: ${a.type}`);
    const statuses = a.orders.map((o: any) => {
      const coin = assetOf[o.a]!; const mark = x.marks[coin]!; const size = Number(o.s) * (o.b ? 1 : -1);
      if (o.t.trigger) {
        if (x.refuseStops) return { error: "Invalid TP/SL price." };
        if (o.t.trigger.tpsl === "sl" && x.dropStops > 0) { x.dropStops--; return "waitingForFill"; }
        if (o.t.trigger.tpsl === "sl") x.orders.push({ coin, oid: ++oid, triggerPx: o.t.trigger.triggerPx, sz: o.s });
        return "waitingForFill";
      }
      const held = x.positions.get(coin);
      const id = ++oid;
      if (o.r) {
        x.positions.delete(coin);
        x.fills.push({ coin, dir: "Close Long", closedPnl: String((mark - held!.entry) * held!.size), fee: "0.01", oid: id, cloid: o.c });
      } else {
        x.positions.set(coin, { size, entry: mark, leverage: 2 });
        x.fills.push({ coin, dir: o.b ? "Open Long" : "Open Short", closedPnl: "0", fee: "0.01", oid: id, cloid: o.c });
      }
      return { filled: { totalSz: o.s, avgPx: String(mark), oid: id } };
    });
    return { status: "ok", response: { type: "order", data: { statuses } } };
  }

  const transport = {
    isTestnet: false,
    async request(endpoint: string, body: any): Promise<any> {
      if (x.offline) throw new Error("offline");
      if (endpoint === "info") return info(body);
      const a = body.action;
      const sig = body.signature;
      const signature = `${sig.r}${sig.s.slice(2)}${sig.v.toString(16)}` as `0x${string}`;
      if (a.type === "approveAgent") { x.approved.add(a.agentAddress.toLowerCase()); x.sent.push(a); return { status: "ok", response: { type: "default" } }; }
      if (a.type === "approveBuilderFee") { x.fees.set(a.builder, parseFloat(a.maxFeeRate) * 1000); x.sent.push(a); return { status: "ok", response: { type: "default" } }; }
      const signer = await recoverTypedDataAddress({
        domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
        types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] }, primaryType: "Agent",
        message: { source: "a", connectionId: createL1ActionHash({ action: a, nonce: body.nonce, expiresAfter: body.expiresAfter }) }, signature,
      });
      if (!x.approved.has(signer.toLowerCase())) return { status: "err", response: `User or API Wallet ${signer} does not exist.` };
      x.sent.push(a);
      const answer = act(a);
      if (x.loseAnswer && a.type === "order") { x.loseAnswer = false; throw new Error("connection lost"); }
      return answer;
    },
  };
  return Object.assign(x, { transport: transport as any, ordersSent: () => x.sent.filter((a) => a.type === "order") });
}
