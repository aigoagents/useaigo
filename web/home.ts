// What the command line, the MCP server and the SDK share: where to buy, whom to pay, the wallet and the limits.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { usdToUnits, type Limits } from "../src/budget.ts";
import { chooseChain } from "../src/network.ts";

/** Set when the file is built or downloaded: the site, its chain, the only address that may be paid, and how the owner starts the program. */
declare const AIGO: { site: string; chain: string; payTo: string; run?: string; identity?: string };

const env = process.env;
export const run = AIGO.run ?? "node aigo-agent.mjs";
export const site = env.AIGO_URL || AIGO.site;
export const chain = chooseChain(AIGO.chain);
export const home = path.resolve(env.AIGO_HOME || path.join(homedir(), ".aigo"));
export const walletFile = path.join(home, chain.live ? "wallet.json" : "test-wallet.json");

export function readKey(given?: string): `0x${string}` | undefined {
  let key = (given ?? env.BUYER_PRIVATE_KEY)?.trim();
  if (!key) {
    let text: string;
    try { text = readFileSync(walletFile, "utf8"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
    try { key = (JSON.parse(text) as { privateKey: string }).privateKey; }
    catch { throw new Error(`${walletFile} is damaged`); }
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key ?? "")) throw new Error("The wallet key has the wrong shape");
  return key as `0x${string}`;
}

/** aigo's fingerprint is fixed when the file is built or downloaded, like the receiver. */
export const seal = { identity: AIGO.identity, ticketsOnly: !["", "0"].includes(env.AIGO_TICKETS_ONLY?.trim() ?? "") };

export const limits = (own: { maxUsdPerCall?: string | undefined; maxUsdPerDay?: string | undefined } = {}): Limits => ({
  chain,
  maxPerCall: usdToUnits(own.maxUsdPerCall ?? (env.MAX_USD_PER_CALL || "0.02")),
  maxPerDay: usdToUnits(own.maxUsdPerDay ?? (env.MAX_USD_PER_DAY || "0.25")),
  allowedPayTo: [AIGO.payTo],
  stopped: !["", "0"].includes(env.AGENT_STOP?.trim() ?? ""),
  ledgerFile: path.join(home, "ledger.json"),
});
