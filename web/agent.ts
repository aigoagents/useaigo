// The buyer agent people download from the site as one file, aigo-agent.mjs.
// The server puts the AIGO line on top, see home.ts. The npm package useaigo runs the same program.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createBuyer } from "../src/buyer.ts";
import { sentUsdc } from "../src/funding.ts";
import { tour, TOUR_OPTIONS } from "../src/tour.ts";
import { HttpTransport } from "@nktkas/hyperliquid";
import hanken from "@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2";
import newsreader from "@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2";
import newsreaderItalic from "@fontsource-variable/newsreader/files/newsreader-latin-wght-italic.woff2";
import guardPage from "./guard.html";
import skillText from "./SKILL.md";
import { CAREFUL, Rules } from "./guard-rules.ts";
import { guardServer, newToken } from "./guard-server.ts";
import { Guard } from "./guard.ts";
import { chain, home, limits, readKey, run, seal, site, walletFile } from "./home.ts";
import { serveMcp } from "./mcp.ts";
import { Recorder, verifyRecord } from "./record.ts";

const HELP = `aigo buyer agent. Buys perp market answers from ${site}
Pays in ${chain.currency} on ${chain.name}${chain.live ? ". This is real money" : ""}.

  ${run} prices     see the prices, free
  ${run} wallet     make a wallet for this agent, or show its address
  ${run} run        pick a market, buy the answers, print a report
  ${run} run --coin ETH --side long --leverage 5 --margin 100
  ${run} tickets    buy 20 private tickets for $0.02. aigo cannot tell which wallet bought them
  ${run} mcp        for AI apps: lets Claude and others buy through this agent
  ${run} skill      save a guide to aigo in Claude's skills folder

aigo Guard: let an AI trade on Hyperliquid inside your rules. Real money, invited wallets only.

  ${run} guard      open Guard on this computer
  ${run} verify     check the signed record of every decision`;

async function prices() {
  const res = await fetch(new URL("/v1/catalog", site), { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`aigo answered ${res.status}`);
  const { products } = await res.json() as { products: { path: string; priceUsd: string }[] };
  for (const p of products) console.log(`$${p.priceUsd}  ${p.path}`);
}

const doorFile = path.join(home, "guard.json"); // how the MCP server finds a running Guard. Holds the agent's token, never the owner's
const recordFile = path.join(home, "guard-record.jsonl");
const rulesFile = path.join(home, "guard-rules.json");

function savedRules(): Rules {
  try { return Rules.parse(JSON.parse(readFileSync(rulesFile, "utf8"))); } catch { return CAREFUL; }
}
async function guard() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = Number(process.env.AIGO_GUARD_PORT || 4777);
  const tokens = { owner: newToken(), agent: newToken() };
  const g = new Guard({
    transport: new HttpTransport({ timeout: 10_000 }),
    record: new Recorder(recordFile),
    invited: async (owner) => {
      const res = await fetch(new URL(`/api/trade/access?address=${owner}`, site), { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error("aigo could not check this wallet. Try again in a moment.");
      return (await res.json() as { invited: boolean }).invited;
    },
    leak: async (owner) => {
      const key = readKey(), payer = key && privateKeyToAccount(key).address;
      if (!payer) return undefined;
      const cost = "Anyone can tie the answers your agent buys to the trades this account makes. A payment wallet filled from somewhere else would keep them apart.";
      if (payer.toLowerCase() === owner.toLowerCase()) return `Your agent pays for answers from this same account. ${cost}`;
      return await sentUsdc(chain, owner, payer) ? `This account sent USDC to your agent's payment wallet on ${chain.name}. ${cost}` : undefined;
    },
  });
  // Saved rules only fill in the form. They count once the owner turns Guard on with them.
  const save = (rules: unknown) => { try { writeFileSync(rulesFile, JSON.stringify(rules), { mode: 0o600 }); } catch { console.error("The rules could not be saved for next time."); } };
  const server = guardServer(g, tokens, { page: guardPage, fonts: { "/hanken.woff2": hanken, "/newsreader.woff2": newsreader, "/newsreader-italic.woff2": newsreaderItalic } }, savedRules(), save);
  await new Promise<void>((ready, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is taken. Guard may already be running in another window`) : e));
    server.listen(port, "127.0.0.1", ready);
  });
  writeFileSync(doorFile, JSON.stringify({ port, token: tokens.agent }), { mode: 0o600 });
  console.log(`aigo Guard is ready. Open this link in the browser that has your wallet:

  http://127.0.0.1:${port}/#${tokens.owner}

The link is for you only. Never give it to an AI.
Close this window or press Ctrl+C to stop. The trading key is then gone, and stop losses stay on the exchange.`);
  let leaving = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {
    if (leaving) return;
    leaving = true;
    rmSync(doorFile, { force: true });
    void g.off().catch(() => {}).finally(() => process.exit(0));
  });
}
async function verify() {
  const r = await verifyRecord(recordFile);
  if (r.problem) throw new Error(`The record cannot be trusted. ${r.problem}. Everything before it checks out`);
  if (!r.entries) { console.log("There is no record yet."); return; }
  console.log(`${r.entries} lines in ${r.sessions.length} sessions, all signed and unchanged.`);
  for (const s of r.sessions) console.log(`  ${s.at}  key ${s.key} approved by ${s.owner}`);
}

function wallet() {
  let key = readKey();
  if (key) console.log("This agent already has a wallet.");
  else {
    key = generatePrivateKey();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    // "wx" never overwrites a wallet that may hold money.
    writeFileSync(walletFile, JSON.stringify({ address: privateKeyToAccount(key).address, privateKey: key }), { mode: 0o600, flag: "wx" });
    console.log(`New wallet saved in ${walletFile}`);
    console.log("That file is the only copy of the key. Anyone who has it can spend the money.");
  }
  console.log(`Address: ${privateKeyToAccount(key).address}`);
  console.log(chain.live ? "Send it a dollar or two of USDC on Base, no more. It needs no ETH. Whoever sends it is tied to this wallet in public." : "Get test USDC on Base Sepolia at https://faucet.circle.com. Never send real money here.");
}

function skill(to = path.join(homedir(), ".claude", "skills"), force = false) {
  const file = path.join(path.resolve(to), "aigo", "SKILL.md");
  let old: string | undefined;
  try { old = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (old !== undefined && old !== skillText && !force) throw new Error(`${file} exists and is different. Add --force to replace it`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, skillText);
  console.log(`Saved ${file}\nRestart your AI app to use it.`);
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...TOUR_OPTIONS, to: { type: "string" }, force: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  const [command, ...rest] = positionals;
  if (values.help || !command) console.log(HELP);
  else if (rest.length) throw new Error(`Unknown: ${rest.join(" ")}. Run it with --help`);
  else if (command === "prices") await prices();
  else if (command === "wallet") wallet();
  else if (command === "run") {
    const key = readKey();
    if (!key) throw new Error(`No wallet yet. Run: ${run} wallet`);
    process.exitCode = await tour(site, key, limits(), values, console.log, seal);
  } else if (command === "tickets") {
    const key = readKey();
    if (!key) throw new Error(`No wallet yet. Run: ${run} wallet`);
    const { bought, left, transaction } = await createBuyer(site, key, limits(), console.log, seal).buyTickets();
    console.log(`${bought} tickets bought, ${left} on this computer. The next answers use them up, a tenth of a cent each.`);
    if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
    console.log("Wait a while before using them. Tickets spent right after they were bought are easier to guess.");
  } else if (command === "mcp") {
    await serveMcp(site, readKey, limits(), doorFile, run, seal);
  } else if (command === "guard") {
    await guard();
  } else if (command === "skill") {
    skill(values.to, values.force);
  } else if (command === "verify") {
    await verify();
  } else throw new Error(`Unknown command "${command}". Run it with --help`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
