import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { privateKeyToAccount } from "viem/accounts";
import { spentToday, unitsToUsd, type Limits } from "../src/budget.ts";
import { createBuyer, purseOf, type BuyerOptions } from "../src/buyer.ts";
import { PACK } from "../src/tickets.ts";
import { products } from "../src/products.ts";
import { Proposal } from "./guard-rules.ts";
import { readFileSync } from "node:fs";

const TOOLS = { data: "aigo_market_data", analysis: "aigo_market_analysis", tool: "aigo_position_check", depth: "aigo_order_cost" } as const;

/** Lets an AI app such as Claude buy from aigo. Speaks MCP on stdin and stdout, so nothing else may print to stdout. */
export async function serveMcp(site: string, readKey: () => `0x${string}` | undefined, limits: Limits, doorFile: string, run: string, seal: BuyerOptions = {}) {
  const server = new McpServer({ name: "aigo", version: "0.2.0" });
  const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] });

  for (const p of products) {
    server.registerTool(TOOLS[p.id], {
      title: p.name,
      description: `${p.description} Costs $${p.priceUsd} in ${limits.chain.currency} per call, paid from this agent's own wallet, or with tickets if it has enough.`,
      inputSchema: p.query,
      // It spends money, so apps should not treat it as a harmless read.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (args: Record<string, unknown>) => {
      try {
        const key = readKey();
        if (!key && !purseOf(limits).left()) throw new Error(`No wallet yet. The owner makes one with: ${run} wallet`);
        const query = new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]));
        const { data, transaction, tickets } = await createBuyer(site, key, limits, console.error, seal)(`${p.path}?${query}`);
        return text({ ...data, paid: tickets ? { tickets } : { usd: p.priceUsd, transaction } });
      } catch (e) {
        return { ...text(e instanceof Error ? e.message : String(e)), isError: true };
      }
    });
  }

  if (seal.identity) server.registerTool("aigo_buy_tickets", {
    title: "Buy private tickets",
    description: `Buys ${PACK.count} tickets for $${PACK.priceUsd} in ${limits.chain.currency} from this agent's own wallet. Later answers are paid with them, $${PACK.worthUsd} each, and aigo cannot tell which wallet bought them. Buy only when the user wants private payments.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async () => {
    try {
      const key = readKey();
      if (!key) throw new Error(`No wallet yet. The owner makes one with: ${run} wallet`);
      return text(await createBuyer(site, key, limits, console.error, seal).buyTickets());
    } catch (e) { return { ...text(e instanceof Error ? e.message : String(e)), isError: true }; }
  });

  server.registerTool("aigo_budget", {
    title: "Wallet and spending",
    description: "Free. The agent wallet's public address, what it has spent on aigo today and its limits. The limits are set by the owner and cannot be changed from here.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    const key = readKey();
    return text({
      wallet: key ? privateKeyToAccount(key).address : null,
      network: limits.chain.name,
      spentToday: unitsToUsd(spentToday(limits.ledgerFile)),
      maxPerDay: unitsToUsd(limits.maxPerDay),
      maxPerCall: unitsToUsd(limits.maxPerCall),
      stopped: limits.stopped,
      ...(seal.identity && { ticketsLeft: purseOf(limits).left(), questionsSealed: true }),
    });
  });

  /** Guard is a separate program the owner runs. Its token for agents can propose, never approve. */
  const guard = async (path: string, body?: object) => {
    let door: { port: number; token: string } | undefined;
    try { door = JSON.parse(readFileSync(doorFile, "utf8")) as typeof door; } catch { /* not running */ }
    try {
      if (!door) throw new Error("closed");
      const res = await fetch(`http://127.0.0.1:${door.port}${path}`, {
        method: body ? "POST" : "GET", signal: AbortSignal.timeout(120_000), redirect: "error",
        headers: { authorization: `Bearer ${door.token}`, "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      const answer = await res.json() as { error?: string };
      return res.ok ? text(answer) : { ...text(answer.error ?? `Guard answered ${res.status}`), isError: true };
    } catch (e) {
      const closed = !door || (e as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED";
      return { ...text(closed ? `aigo Guard is not running. The owner starts it with: ${run} guard` : "Guard did not answer. Call aigo_guard_status before trying again, because an order may have been sent."), isError: true };
    }
  };
  server.registerTool("aigo_guard_status", {
    title: "Trading rules and requests",
    description: "Free. Shows the owner's trading rules, today's loss, open positions, and what became of earlier trade requests. Only the owner can change the rules or approve a request.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => guard("/agent/status"));
  const trades = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  server.registerTool("aigo_guard_open", {
    title: "Ask to open a trade",
    description: "Asks aigo Guard to open a perp position on the owner's Hyperliquid account. REAL MONEY. A stop loss is required. Guard checks the owner's rules, then refuses, waits for the owner, or sends the order. The answer says which.",
    inputSchema: Proposal, annotations: trades,
  }, (args) => guard("/agent/open", args));
  server.registerTool("aigo_guard_close", {
    title: "Ask to close a trade",
    description: "Asks aigo Guard to close the whole position on one market at the market price. REAL MONEY. Runs at once for a position opened through Guard in this session. Otherwise the owner decides.",
    inputSchema: Proposal.pick({ coin: true, reason: true }), annotations: trades,
  }, (args) => guard("/agent/close", args));

  server.registerTool("aigo_guard_tie_check", {
    title: "Check before moving money",
    description: "Free. Before the owner moves money between their trading account and another address, says if the two can already be tied together in public on Hyperliquid, or if the transfer would tie them. Moves nothing.",
    inputSchema: { address: z.string().describe("The other address, 0x and 40 characters") }, annotations: { readOnlyHint: true, openWorldHint: true },
  }, (args) => guard("/agent/ties", args));

  await server.connect(new StdioServerTransport());
}
