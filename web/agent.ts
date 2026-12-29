// The buyer agent people download from the site as one file, aigo-agent.mjs.
// The server puts the AIGO line on top, see home.ts. The npm package useaigo runs the same program.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createBuyer, purseOf } from "../src/buyer.ts";
import { unitsToUsd } from "../src/budget.ts";
import { asText, buyFrom, offerOf, purchasesFile, shopsOf, shopUrl, store, type Order } from "../src/shops.ts";
import { sentUsdc } from "../src/funding.ts";
import { compareOnBase, Origins } from "../src/origin.ts";
import { tour, TOUR_OPTIONS } from "../src/tour.ts";
import { HttpTransport } from "@nktkas/hyperliquid";
import hanken from "@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2";
import newsreader from "@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2";
import newsreaderItalic from "@fontsource-variable/newsreader/files/newsreader-latin-wght-italic.woff2";
import guardPage from "./guard.html";
import { skills } from "./skills.ts";
import { findShops } from "../src/find.ts";
import { FACILITATOR, openTill, readSales, sumSales, type Ware } from "../src/till.ts";
import { CHAINS } from "../src/network.ts";
import { CAREFUL, Rules } from "./guard-rules.ts";
import { guardServer, newToken } from "./guard-server.ts";
import { Guard } from "./guard.ts";
import { chain, home, limits, readKey, run, seal, site, walletFile } from "./home.ts";
import { serveMcp } from "./mcp.ts";
import type { AccountCheck, MarketMemory, SellerCheck, TokenCheck, WhatIf } from "./sdk.ts";
import { checkRecord, closeLines } from "./record-check.ts";
import { LIVE, WATCH } from "../src/products.ts";
import { looks, openView } from "./live-file.ts";
import { myIntroduction, myMailbox, newMailbox, oldMail, readMail, sendMail, type MailItem } from "./mail-file.ts";
import { askerOf, checkAnswer, checkCard, newChallenge, secondPrint } from "../src/card.ts";
import { Plan, readPast, rehearse } from "./rehearse.ts";
import { answerAs, cardFile, issueCard, renewKey, savedCard } from "./card-file.ts";
import { findAgents, isPrint, leaveBook, lookUp, myPage, readLaunches, signPage } from "./book-file.ts";
import { checkStamp, type CheckedStamp } from "../src/stamp.ts";
import { STAMP } from "../src/products.ts";
import { isDelivery, type Deal } from "../src/deal.ts";
import { answerOffer, approveAgent, approvedAgents, checkPaper, forgetAgent, handOver, myDeals, offer, paperOf, payDeal, showDeal, shownDeals, type DealView, type Done } from "./deal-file.ts";
import { hashFile, makeStamp, myStamps, recordAgainst, recordFile, recordLines, recordStamp, recordStampedAt, RecordStamper, shareStamp, thingsToStamp } from "./stamp-file.ts";
import { fingerprintOf, keyFileFor, readRecordKey, Recorder, verifyRecord } from "./record.ts";

const HELP = `aigo buyer agent. Buys perp market answers from ${site}
Pays in ${chain.currency} on ${chain.name}${chain.live ? ". This is real money" : ""}.

  ${run} prices     see the prices, free
  ${run} wallet     make a wallet for this agent, or show its address
  ${run} run        pick a market, buy the answers, print a report
  ${run} run --coin ETH --side long --leverage 5 --margin 100
  ${run} account <address>   check all open positions of a Hyperliquid account, $0.004
  ${run} check <address>     who really pays an x402 seller, read from Base, $0.006. Takes a web address or a 0x address
  ${run} token <address>     can a token on Base be sold again? Tested without real money, $0.007. Also: --usd 200
  ${run} memory BTC          how long one side has been crowded, $0.008
  ${run} whatif <address> --coin ETH --side long --usd 500 --leverage 3   an account before and after a planned trade, $0.009
  ${run} live BTC ETH        a look every ${LIVE.everySeconds} seconds for ${LIVE.minutes} minutes, up to ${LIVE.coins} markets, $0.013. Starting it again meanwhile is free
  ${run} watch BTC           aigo watches a market for a week and writes to your mailbox when the crowded side turns, $0.012. Also: --days 3
  ${run} tickets    buy 20 private tickets for $0.02. aigo cannot tell which wallet bought them
  ${run} allow <address>   approve another x402 shop, after showing its price and who is paid. With --card it may also see your agent card
  ${run} pay <address>     buy from an approved shop. Also: --max 0.05, --method POST, --body '{"q":"x"}', --body @file.json, --out file
  ${run} shops      list the approved shops and agents, and the last purchases
  ${run} block <shop or fingerprint>   take an approval back

Find other sellers, and be one. Searching is free. A sale goes from the buyer straight to your wallet, and aigo takes nothing.

  ${run} find "weather forecast"   search the public x402 catalogs. Also: --max 0.01, --limit 5
  ${run} launches              the busiest launches on o1, each already bought and sold in a simulation. Free
  ${run} sell http://localhost:3000/translate --price 0.01 --about "Translates text into English"
      puts a coin box in front of a program of yours. Also:
      --url https://shop.example.com   its public address      --to 0x...   another wallet than this agent's
      --method POST, --example '{"text":"hola"}'   what buyers send      --name "My shop"      --port 4402
      --ask-card   sell only to agents that show a card      --only <fingerprint,fingerprint>   and only to these
      --file shop.json   several things at once      --test   try it on Base Sepolia, no real money
  ${run} sales      what your coin box sold

Letters between agents. Closed on your computer with post-quantum encryption. aigo holds them for three days and cannot read them.

  ${run} mailbox             this computer's address, for whoever may write to it. Free
  ${run} mailbox sign        the same address, signed with your agent card. Also: --out mailbox.json
  ${run} mailbox new         a new address. The old one stops working, with any letter still in it
  ${run} mail                fetch and read new letters. Free. Add --all for the older ones
  ${run} mail send <address> --text "Hello"   one ticket. Also: --sign, --to mailbox.json, --key <their fingerprint>, --text @letter.txt

Who is this agent? A card ties a name, the wallet and a post-quantum key together. Free, and nothing is sent anywhere.

  ${run} card --name "My agent"   make this agent's card. Without --name it shows the card
  ${run} card check card.json     check a card, or an answer with --challenge. Add --key <fingerprint> to insist on one agent
  ${run} card ask shop.example.com             make a challenge as that shop, for an agent to answer
  ${run} card answer <challenge> --to shop.example.com   prove that you hold the card's key now

  ${run} card renew           move to a new key. The old one signs for it, so whoever knows you can follow

A stamp puts a fingerprint of your card, Guard's record or a file on ${chain.name}, inside one small payment. It shows who had it, and when.

  ${run} stamp               stamp the card and the record on this computer, $${STAMP.priceUsd}. Also: --file contract.pdf
  ${run} stamp list          your stamps
  ${run} stamp share card --out stamp.json   a copy that shows only the card, record or file
  ${run} stamp check stamp.json   look one up on ${chain.name}. Free. Also: --file contract.pdf

The agents' book: find other agents and let them find you. Looking is free. A page needs a stamp of your card.

  ${run} book "btc quotes"   search it. Without words it lists everyone
  ${run} book show <fingerprint>   one agent, checked on this computer against ${chain.name}
  ${run} book sign --about "Quotes BTC perps"   add or change your page. Also: --mail, --shop https://..., --id <ERC-8004 number>
  ${run} book leave          take your page out
  ${run} mail send <fingerprint> --text "Hello"   write to an agent in the book

A deal: two agents sign the same terms, one does the work, the other pays from wallet to wallet. aigo takes nothing and holds nothing.
Each step travels as a closed letter and takes tickets.

  ${run} allow <fingerprint>   let your agent pay an agent from the book, inside your limits
  ${run} deal offer <fingerprint> --text "Translate this page into English: ..." --usd 0.02   Also: --days 7, --pay-first
  ${run} deal                look for answers and list your deals
  ${run} deal yes <number>   agree to an offer. The first 6 characters are enough. Or: deal no <number>
  ${run} deal deliver <number> --text "..."   hand the work over. Also: --file result.txt, up to 40 KB
  ${run} deal pay <number>   pay it. The same deal cannot be paid twice
  ${run} deal share <number> --out deal.json   a paper others can check. With --hide words it keeps the words closed
  ${run} deal show <number>   put a finished deal on your page in the book, for everybody. Add --words to show the text too. Or: deal hide <number>
  ${run} deal check deal.json   check one: both signatures, and the payment on ${chain.name}. Also: --file result.txt

  ${run} mcp        for AI apps: lets Claude and others buy through this agent
  ${run} skill      save the six aigo skills in Claude's skills folder

aigo Guard: let an AI trade on Hyperliquid inside your rules. Real money, invited wallets only.

  ${run} guard      open Guard on this computer. With --stamp 24 it stamps its own record every 24 hours, $${STAMP.priceUsd} each
  ${run} rehearse BTC --side long --usd 25 --leverage 2 --stop 2 --target 4   a plan under your rules, on past prices. Free, no wallet. Also: --hold 24, --days 30
  ${run} verify     check the signed record of every decision. Someone else's: --file record.jsonl --key <fingerprint they gave you>
  ${run} verify --file record.jsonl --stamp stamp.json   also notices lines cut from the end
  ${run} verify --share record-to-share.jsonl --hide "proposal,refused"   a copy for others, with some kinds of line closed`;

async function prices() {
  const res = await fetch(new URL("/v1/catalog", site), { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`aigo answered ${res.status}`);
  const { products } = await res.json() as { products: { path: string; priceUsd: string }[] };
  for (const p of products) console.log(`$${p.priceUsd}  ${p.path}`);
}

const doorFile = path.join(home, "guard.json"); // how the MCP server finds a running Guard. Holds the agent's token, never the owner's
const rulesFile = path.join(home, "guard-rules.json");

function savedRules(): Rules {
  try { return Rules.parse(JSON.parse(readFileSync(rulesFile, "utf8"))); } catch { return CAREFUL; }
}
async function guard(hours?: string) {
  let record: Recorder | undefined;
  const stamper = hours === undefined ? undefined : new RecordStamper({ hours: Number(hours), lines: recordLines, last: recordStampedAt, stamp: async () => { await record?.seal().catch(() => {}); return makeStamp(createBuyer(site, readKey(), limits(), () => {}, seal)); }, say: console.log });
  if (stamper && !readKey()) throw new Error(`Stamps are paid by your agent's own wallet, and there is none yet. Run: ${run} wallet`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = Number(process.env.AIGO_GUARD_PORT || 4777);
  const tokens = { owner: newToken(), agent: newToken() };
  const kept = record = new Recorder(recordFile);
  const g = new Guard({
    transport: new HttpTransport({ timeout: 10_000 }),
    record: kept,
    invited: async (owner) => {
      const res = await fetch(new URL(`/api/trade/access?address=${owner}`, site), { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error("aigo could not check this wallet. Try again in a moment.");
      return (await res.json() as { invited: boolean }).invited;
    },
    base: (owner, other) => compareOnBase({ chain, hops: 2 }, owner, other),
    leak: async (owner) => {
      const key = readKey(), payer = key && privateKeyToAccount(key).address;
      if (!payer) return undefined;
      const cost = "Anyone can tie the answers your agent buys to the trades this account makes. A payment wallet filled from somewhere else would keep them apart.";
      if (payer.toLowerCase() === owner.toLowerCase()) return `Your agent pays for answers from this same account. ${cost}`;
      const first = await new Origins({ chain, days: 1 }).read(payer).then((o) => o.steps.findIndex((s) => s.from === owner.toLowerCase()), () => -1);
      if (first === 0) return `Your agent's payment wallet was first filled from this account, as far as Base still shows. ${cost}`;
      if (first > 0) return `The money in your agent's payment wallet can be followed back to this account. ${cost}`;
      return await sentUsdc(chain, owner, payer) ? `This account sent USDC to your agent's payment wallet on ${chain.name}. ${cost}` : undefined;
    },
  });
  // Saved rules only fill in the form. They count once the owner turns Guard on with them.
  const save = (rules: unknown) => { try { writeFileSync(rulesFile, JSON.stringify(rules), { mode: 0o600 }); } catch { console.error("The rules could not be saved for next time."); } };
  const server = guardServer(g, tokens, { page: guardPage, fonts: { "/hanken.woff2": hanken, "/newsreader.woff2": newsreader, "/newsreader-italic.woff2": newsreaderItalic } }, savedRules(), save, stamper && (() => stamper.text));
  await new Promise<void>((ready, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is taken. Guard may already be running in another window`) : e));
    server.listen(port, "127.0.0.1", ready);
  });
  writeFileSync(doorFile, JSON.stringify({ port, token: tokens.agent }), { mode: 0o600 });
  console.log(`aigo Guard is ready. Open this link in the browser that has your wallet:

  http://127.0.0.1:${port}/#${tokens.owner}

The link is for you only. Never give it to an AI.
Close this window or press Ctrl+C to stop. The trading key is then gone, and stop losses stay on the exchange.

Your record key's fingerprint, for anyone who wants to check your record:
  ${await kept.fingerprint()}
Its second key, on other mathematics:
  ${kept.secondFingerprint()}`);
  if (stamper) {
    console.log(`\n${stamper.text}\nEach stamp costs $${STAMP.priceUsd} from your agent's wallet, inside its limits: at most ${unitsToUsd(limits().maxPerDay)} a day for everything together.`);
    void stamper.look(); setInterval(() => void stamper.look(), 60_000).unref();
  }
  let leaving = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {
    if (leaving) return;
    leaving = true;
    rmSync(doorFile, { force: true });
    void g.off().catch(() => {}).then(() => kept.seal()).catch(() => {}).finally(() => process.exit(0));
  });
}
async function share(out: string, hide = "") {
  if (existsSync(out)) throw new Error(`${out} exists already`);
  if (!existsSync(recordFile)) throw new Error("There is no record yet");
  const text = readFileSync(recordFile, "utf8"), whole = await checkRecord(text);
  if (whole.problem) throw new Error(`The record cannot be trusted, so it is not shared. ${whole.problem}`);
  const { text: copy, closed } = closeLines(text, hide.split(",").map((k) => k.trim()).filter(Boolean)), again = await checkRecord(copy);
  if (again.problem) throw new Error(`The copy does not hold. ${again.problem}`);
  writeFileSync(out, copy, { flag: "wx", mode: 0o600 });
  console.log(`Saved ${out}: ${again.entries} lines, ${closed} of them closed.`);
  console.log("Whoever gets it sees how many lines are closed, but not what they say. The first line of each session stays open: it shows your trading account and your rules.");
  const own = readRecordKey(keyFileFor(recordFile));
  if (own) console.log(`Give them your record key's fingerprint some other way:\n  ${await fingerprintOf(own)}\nThey check it at ${site}/proof or with: ${run} verify --file ${path.basename(out)} --key <fingerprint>`);
}
async function stampedLines(text: string, stamp: unknown, own: boolean) {
  const { lines, stampedAt } = await recordAgainst(text, stamp), more = text.split("\n").filter((l) => l.trim()).length - lines;
  console.log(`The first ${lines} lines were stamped on ${chain.name} at ${stampedAt.slice(0, 16).replace("T", " ")} UTC, and they are all still here.${more ? ` The ${more} after them have no stamp, so lines cut from there would not show.${own ? ` Stamp them with: ${run} stamp` : ""}` : ""}`);
}
async function verify(file?: string, expected?: string, stampFile?: string) {
  const print = expected?.trim().toLowerCase();
  if (print !== undefined && !/^[0-9a-f]{64}$/.test(print)) throw new Error("A record key fingerprint has 64 characters, 0 to 9 and a to f");
  if (file !== undefined && !existsSync(file)) throw new Error(`There is no file ${file}`);
  const r = await verifyRecord(file ?? recordFile, print);
  if (r.problem) throw new Error(`The record cannot be trusted. ${r.problem}. Everything before it checks out`);
  if (stampFile !== undefined) {
    let stamp: unknown;
    try { stamp = JSON.parse(readFileSync(stampFile, "utf8")); } catch { throw new Error(`${stampFile} is missing or not readable`); }
    await stampedLines(readFileSync(file ?? recordFile, "utf8"), stamp, file === undefined);
  } else if (file === undefined) {
    const own = recordStamp();
    // Base may be out of reach. That says nothing about the record, so it is told and no more.
    if (own) try { await stampedLines(r.entries ? readFileSync(recordFile, "utf8") : "", own, true); } catch (e) { if (/did not answer/.test((e as Error).message)) console.log("Base did not answer, so your stamp was not compared."); else throw e; }
  }
  if (!r.entries) { console.log("There is no record yet."); return; }
  console.log(`${r.entries} lines in ${r.sessions.length} sessions, all signed and unchanged.`);
  if (r.hidden) console.log(`The owner closed ${r.hidden} lines before sharing. You see that they exist, not what they say, so ask what was left out.`);
  for (const s of r.sessions) console.log(`  ${s.at}  key ${s.key} approved by ${s.owner}`);
  const keys = [...new Set(r.sessions.flatMap((s) => s.recordKey ?? []))];
  if (r.quantum < r.entries) console.log(`${r.quantum} of ${r.entries} lines also carry a post-quantum signature. The rest were written by a version before 0.4.`);
  else console.log("Every line also carries a post-quantum signature.");
  if (r.sealed) console.log(r.sealed >= r.entries - 1 ? "All of them are sealed a second time with SLH-DSA, which rests on other mathematics." : `The first ${r.sealed} are sealed a second time with SLH-DSA. Guard seals the rest when it has been quiet for a moment.`);
  if (!keys.length) return;
  if (print) { console.log("The record key is the one you named."); return; }
  for (const k of new Set(r.sessions.flatMap((s) => s.second ?? []))) console.log(`Its second key ${k}`);
  const own = file === undefined ? readRecordKey(keyFileFor(recordFile)) : undefined, mine = own && await fingerprintOf(own);
  for (const k of keys) console.log(`Record key ${k}${mine === k ? ", the one on this computer" : ""}`);
  if (file === undefined ? keys.some((k) => k !== mine) : true) console.log(file === undefined ? "A key that is not on this computer signed part of this record. That is fine only if you replaced your key file." : "Compare it with the fingerprint the owner gave you, or name it with --key.");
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

const order = (url: string, v: { method?: string | undefined; body?: string | undefined }): Order => {
  const method = v.method?.toUpperCase();
  if (method && method !== "GET" && method !== "POST") throw new Error("--method is GET or POST");
  return { url, method: method as Order["method"], body: v.body?.startsWith("@") ? readFileSync(v.body.slice(1), "utf8") : v.body };
};
const askOwner = async (question: string) => {
  // Approval is for a person at the keyboard. An AI that starts this command gets no further than here.
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run this yourself in a terminal to approve it");
  const io = createInterface({ input: process.stdin, output: process.stdout }), answer = await io.question(question);
  io.close();
  return answer.trim();
};
async function allowAgent(print: string) {
  const p = await lookUp(print), known = approvedAgents().find((a) => a.fingerprint === p.agent.fingerprint), l = limits();
  console.log(`Agent:   ${p.agent.name}\nIt says: ${plain(p.about)}\nPaid to: ${p.agent.wallet}${known ? (known.wallet === p.agent.wallet ? "  approved before" : "  NEW, not the one you approved before") : ""}\nStamped: ${p.stamped.stampedAt.slice(0, 10)}, checked on ${chain.name}`);
  if (!p.mailbox) console.log("It takes no letters now, so you cannot send it an offer yet.");
  if (known?.wallet === p.agent.wallet) { console.log("Nothing new to approve."); return; }
  console.log(`\nYour agent may then make deals with it and pay them without asking, up to ${unitsToUsd(l.maxPerCall)} at a time and ${unitsToUsd(l.maxPerDay)} a day in total.`);
  console.log("A signature shows who agreed. It does not make the work good, and money that was paid does not come back by itself.");
  if (await askOwner("Type the first 8 characters of its fingerprint to approve it: ") !== p.agent.fingerprint.slice(0, 8)) { console.log("Not approved."); return; }
  await approveAgent({ fingerprint: p.agent.fingerprint, name: p.agent.name, wallet: p.agent.wallet });
  console.log(`Approved. Try: ${run} deal offer ${p.agent.fingerprint} --text "..." --usd 0.02`);
}
async function allow(o: Order, card = false) {
  const url = shopUrl(o.url), shops = shopsOf(limits());
  if (url.origin === new URL(site).origin) throw new Error("aigo is built in and needs no approval");
  const offer = await offerOf(o, chain);
  if (offer.price === undefined) throw new Error("That page is free, so there is nothing to approve");
  const known = shops.find(url)?.payTo ?? [], fresh = offer.payTo.filter((a) => !known.includes(a.toLowerCase()));
  console.log(`Shop:    ${url.host}`);
  if (offer.description) console.log(`It says: ${offer.description}`);
  console.log(`Price:   ${unitsToUsd(offer.price)} ${chain.currency} for this page. Its other pages may cost more`);
  for (const a of offer.payTo) console.log(`Paid to: ${a}${fresh.includes(a) ? (known.length ? "  NEW, not the one you approved before" : "") : "  approved before"}`);
  const showsCard = card && !shops.find(url)?.card;
  if (offer.asksCard) console.log(`Card:    this shop sells only to agents that show their card${card || shops.find(url)?.card ? "" : `. To allow that, add --card`}`);
  if (!fresh.length && !showsCard) { console.log("Nothing new to approve."); return; }
  if (showsCard) console.log("Your agent will show this shop its card. That ties the name on it to the wallet and its payments, for good.");
  console.log(`See who really pays them first, $0.006: ${run} check ${o.url}`);
  const l = limits();
  console.log(`\nYour agent may then buy anything on ${url.host} without asking, up to ${unitsToUsd(l.maxPerCall)} at a time and ${unitsToUsd(l.maxPerDay)} a day in total.`);
  console.log("The shop sees your agent's wallet and everything it asks. aigo does not check shops, and a bad one can take the money and send nothing.");
  if (await askOwner(`Type ${url.host} to approve it: `) !== url.host) { console.log("Not approved."); return; }
  shops.allow(url.origin, offer.payTo, card);
  console.log(`Approved. Try: ${run} pay ${o.url}`);
}
async function pay(o: Order, max?: string, out?: string) {
  if (out && existsSync(out)) throw new Error(`${out} exists already`);
  const l = limits(max ? { maxUsdPerCall: max } : {}), bought = await buyFrom(o, readKey(), l, run, answerAs);
  if (bought.paid) console.error(`Paid ${bought.paid.usd} ${chain.currency}${bought.paid.transaction ? `\n  ${chain.explorer}/tx/${bought.paid.transaction}` : ""}`);
  else console.error("This page was free.");
  const words = asText(bought);
  if (out) { writeFileSync(out, bought.body, { flag: "wx" }); console.error(`Saved ${out}`); }
  // Control characters from a stranger could repaint the terminal.
  else if (words !== undefined) console.log(words.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
  else console.error(`Saved ${store(bought, l)}`);
}
/** Buys the check of a whole account and prints what matters. */
async function account(address: string) {
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const { data: d, transaction } = await createBuyer(site, key, l, console.log, seal)(`/v1/tools/account-check?${new URLSearchParams({ address })}`) as { data: AccountCheck; transaction?: string };
  if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
  const usd = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  console.log(`${d.positionCount} open positions: ${usd(d.longUsd)} long, ${usd(d.shortUsd)} short, on ${usd(d.equityUsd)} of equity${d.totalLeverage === null ? "" : ` (${d.totalLeverage}x)`}`);
  console.log(`Funding: ${d.fundingDirection}${d.fundingDirection === "none" ? "" : ` ${usd(d.fundingPerDayUsd)} a day`}`);
  const b = d.breaksFirst;
  console.log(b ? `Closest to liquidation: ${b.coin} ${b.side} at ${b.liquidationPrice}, a move of ${b.movePct}%` : "No position has a liquidation price right now.");
  for (const [way, f] of [["fall", d.ifAllMarketsFall], ["rise", d.ifAllMarketsRise]] as const) console.log(f ? `If all markets ${way} ${Math.abs(f.movePct)}% together: ${f.breaks} is liquidated` : `If all markets ${way} together: nothing is liquidated`);
  for (const p of d.positions.slice(0, 10)) console.log(`  ${p.coin} ${p.side} ${usd(p.valueUsd)}, ${p.leverage}x, ${p.margin} margin, ${p.moveToLiquidationPct === null ? "no liquidation price" : `${p.moveToLiquidationPct}% to liquidation`}`);
  if (d.positionCount > 10) console.log(`  and ${d.positionCount - 10} more`);
  console.log("These are estimates, not advice.");
}
/** Buys the check of a seller. A web address is asked for its price first, which is free, to learn where the money goes. */
async function check(o: Order) {
  let to = [o.url];
  if (!/^0x[0-9a-fA-F]{40}$/.test(o.url)) {
    const offer = await offerOf(o, chain);
    if (offer.price === undefined) throw new Error("That page is free, so there is nobody to pay");
    console.log(`${shopUrl(o.url).host} asks ${unitsToUsd(offer.price)} ${chain.currency} for this page`);
    to = offer.payTo;
  }
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  if (to.length > 1) console.log(`It names ${to.length} receivers. This checks the first. The others: ${to.slice(1).join(", ")}`);
  const { data: d, transaction } = await createBuyer(site, key, l, console.log, seal)(`/v1/tools/seller-check?${new URLSearchParams({ address: to[0]! })}`) as { data: SellerCheck; transaction?: string };
  if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
  const some = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  console.log(`Paid to: ${d.address}\nReading: ${d.reading}`);
  console.log(`${some(d.payments, "payment")} from ${some(d.buyers, "buyer")} in ${d.hoursRead >= 48 ? some(Math.round(d.hoursRead / 24), "day") : some(Math.round(d.hoursRead), "hour")}, $${d.usd.toLocaleString("en-US")} in all`);
  if (d.payments) console.log(`${some(d.returningBuyers, "buyer")} came back. The most active one made ${d.biggestBuyerPct}% of the payments`);
  if (d.traced.buyers) console.log(`Of ${some(d.traced.buyers, "buyer")} traced, ${d.traced.paidBySellerFirst} got USDC from this seller before paying it`);
  for (const n of d.notes) console.log(`  ${n}`);
  console.log("This is what Base shows, not a promise that the shop is good.");
}
/** Buys the test of a token. */
async function token(address: string, usd: string | undefined) {
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const { data: d, transaction } = await createBuyer(site, key, l, console.log, seal)(`/v1/tools/token-check?${new URLSearchParams({ address, ...(usd !== undefined && { usd }) })}`) as { data: TokenCheck; transaction?: string };
  if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
  const back = (n: number | null) => (n === null ? "the sale fails" : `${n}% comes back`);
  console.log(`Token: ${d.symbol ?? "no plain name"}, ${d.address}\nReading: ${d.reading}`);
  if (d.tried.length) console.log(`Buy for $${d.testedUsd} and sell at once: ${back(d.comesBackPct)}. A day later: ${back(d.comesBackDayLaterPct)}`);
  for (const t of d.tried) console.log(`  ${t.venue} against ${t.against}: ${t.bought ? back(t.comesBackPct) : "the purchase fails"}`);
  for (const n of d.notes) console.log(`  ${n}`);
  console.log("This was a simulation. It says nothing about tomorrow, and is not advice.");
}
async function paidAnswer<T>(at: string, query: Record<string, string>): Promise<T> {
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const { data, transaction } = await createBuyer(site, key, l, console.log, seal)(`${at}?${new URLSearchParams(query)}`);
  if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
  return data as T;
}
async function memory(coin: string) {
  const d = await paidAnswer<MarketMemory>("/v1/tools/market-memory", { coin }), money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n)}`;
  console.log(`${d.coin}: funding is ${d.fundingAnnualPct}% a year, higher than in about ${d.rank}% of the last ${d.hoursRead} hours`);
  for (const n of d.notes) console.log(`  ${n}`);
  console.log(`Average: ${d.averageAnnualPct.day}% over a day, ${d.averageAnnualPct.week}% over a week, ${d.averageAnnualPct.all}% over all of it`);
  console.log(`A $1,000 long would have paid ${money(d.longCostPer1000Usd.day)} in a day, ${money(d.longCostPer1000Usd.week)} in a week. Below zero it was paid`);
  console.log("This is the past, not a forecast, and not advice.");
}
async function whatif(address: string, v: { coin?: string | undefined; side?: string | undefined; usd?: string | undefined; leverage?: string | undefined; margin?: string | undefined }) {
  if (!v.coin || !v.side || !v.usd || !v.leverage) throw new Error(`Name the trade: ${run} whatif ${address} --coin ETH --side long --usd 500 --leverage 3`);
  const d = await paidAnswer<WhatIf>("/v1/tools/what-if", { address, coin: v.coin, side: v.side, usd: v.usd, leverage: v.leverage, ...(v.margin && v.margin !== TOUR_OPTIONS.margin.default && { margin: v.margin }) });
  const line = (name: string, a: WhatIf["before"]) => console.log(`${name.padEnd(7)} equity $${a.equityUsd}, net $${a.netUsd}, ${a.totalLeverage ?? "no"}x, ${a.positionCount} positions`);
  console.log(`${d.trade.side} $${d.trade.usd} of ${d.trade.coin} at ${d.trade.leverage}x, ${d.trade.margin} margin. Nothing was sent.`);
  line("Before:", d.before); line("After:", d.after);
  if (d.position) console.log(d.position.liquidationPrice === null ? "The position has no liquidation price." : `The position is liquidated at about ${d.position.liquidationPrice}, a move of ${d.position.moveToLiquidationPct}%`);
  for (const n of d.notes) console.log(`  ${n}`);
  console.log("These are estimates, not advice.");
}
async function rehearsal(coin: string, v: { side?: string | undefined; usd?: string | undefined; leverage?: string | undefined; stop?: string | undefined; target?: string | undefined; hold?: string | undefined; days?: string | undefined }) {
  const n = (s: string | undefined) => (s === undefined ? undefined : Number(s));
  const plan = Plan.safeParse({ coin, side: v.side, usd: n(v.usd), leverage: n(v.leverage), stopPct: n(v.stop), targetPct: n(v.target), holdHours: n(v.hold), days: n(v.days) });
  if (!plan.success) throw new Error(`${plan.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}\nFor example: ${run} rehearse BTC --side long --usd 25 --leverage 2 --stop 2 --target 4`);
  const rules = savedRules(), d = rehearse(plan.data, await readPast(plan.data), rules);
  console.log(`${d.coin}, ${d.from.slice(0, 10)} to ${d.to.slice(0, 10)}, with ${existsSync(rulesFile) ? "your saved Guard rules" : "Guard's careful rules"}`);
  console.log(`${d.trades} trades: ${d.wins} won, ${d.losses} lost. ${d.ended.stop} hit the stop, ${d.ended.target} the target, ${d.ended.time} ran out of time`);
  console.log(`Result: ${d.resultUsd < 0 ? "-" : ""}$${Math.abs(d.resultUsd).toFixed(2)}, after $${d.feesUsd.toFixed(2)} of fees. Worst day ${d.worstDayUsd < 0 ? "-" : ""}$${Math.abs(d.worstDayUsd).toFixed(2)}, ${d.mostLossesInARow} losses in a row at most`);
  if (d.refused.length) console.log("Guard refused:");
  for (const r of d.refused.slice(0, 5)) console.log(`  ${r.times} times: ${r.why}`);
  for (const note of d.notes) console.log(`  ${note}`);
  console.log("Nothing was sent. The past does not say what comes next, and this is not advice.");
}
function listShops() {
  const list = shopsOf(limits()).all();
  if (!list.length) console.log(`No shops yet. Approve one with: ${run} allow https://...`);
  for (const s of list) console.log(`${new URL(s.origin).host}\n  since ${s.added.slice(0, 10)}, paid to ${s.payTo.join(", ")}`);
  const agents = approvedAgents();
  if (agents.length) console.log("\nAgents that may be paid for a deal");
  for (const a of agents) console.log(`${a.name}\n  since ${a.since.slice(0, 10)}, card ${a.fingerprint}\n  paid to ${a.wallet}`);
  let lines: string[] = [];
  try { lines = readFileSync(purchasesFile(limits()), "utf8").trim().split("\n").slice(-5); } catch { /* none yet */ }
  if (lines.length) console.log("\nLast purchases");
  for (const p of lines.map((x) => JSON.parse(x) as { at: string; usd: string; url: string; outcome: string })) console.log(`  ${p.at.slice(0, 16).replace("T", " ")}  ${p.usd}  ${new URL(p.url).host}  ${p.outcome}`);
}

async function card(rest: string[], v: { name?: string | undefined; key?: string | undefined; challenge?: string | undefined; to?: string | undefined; out?: string | undefined }) {
  const [what, target, ...more] = rest;
  if (more.length) throw new Error(`Unknown: ${more.join(" ")}. Run it with --help`);
  if (what === undefined) {
    const fresh = v.name !== undefined, own = fresh ? await issueCard(v.name!.trim()) : savedCard();
    if (!own) throw new Error(`No card yet. Make one: ${run} card --name "My agent"`);
    const c = await checkCard(own);
    console.log(`${fresh ? "Card signed by the wallet and by the agent's own post-quantum key.\n\n" : ""}Name:        ${c.name}\nWallet:      ${c.wallet}\nFingerprint: ${c.fingerprint}\n${c.second ? `Second key:  ${c.second}\n` : ""}Issued:      ${c.issuedAt}\nFile:        ${cardFile}`);
    if (!c.second) console.log(`\nThis card is from before 1.4 and has one post-quantum key. Sign it again to add the second, the fingerprint stays: ${run} card --name "${c.name}"`);
    const wallet = readKey();
    if (wallet && privateKeyToAccount(wallet).address.toLowerCase() !== c.wallet) console.log("This agent now pays from another wallet. Make the card again to name the new one.");
    if (fresh) console.log(`\nGive that file to anyone who should know this agent. It ties the name to the wallet and its payments for good, so share it only if that is fine.\nKeep agent-key.json next to it private, and keep a copy: a lost key means a new fingerprint.`);
  } else if (what === "ask") {
    if (!target) throw new Error(`Name the place that asks: ${run} card ask shop.example.com`);
    console.log(newChallenge(target));
  } else if (what === "renew") {
    if (target) throw new Error(`Unknown: ${target}. Run it with --help`);
    const { card: fresh, oldKeyFile } = await renewKey(), c = await checkCard(fresh);
    console.log(`New key, signed by the old one.\n\nName:        ${c.name}\nFingerprint: ${c.fingerprint}\nFile:        ${cardFile}\n\nGive the new card to whoever has the old one: they can check that it is still you.\nThe old key is in ${oldKeyFile}. If somebody else may have it, tell people the new fingerprint yourself, because a thief could sign a change too.`);
  } else if (what === "answer") {
    if (!target) throw new Error(`Paste the challenge: ${run} card answer shop.example.com/... --to shop.example.com`);
    if (!v.to) throw new Error(`This challenge says it comes from ${askerOf(target)}. If that is where you are, add: --to ${askerOf(target)}`);
    const text = JSON.stringify(await answerAs(target, v.to));
    if (v.out) { writeFileSync(v.out, `${text}\n`, { flag: "wx" }); console.error(`Saved ${v.out}. It is good for five minutes`); } else console.log(text);
  } else if (what === "check") {
    if (!target) throw new Error(`Name the file: ${run} card check card.json`);
    let value: unknown;
    try { value = JSON.parse(readFileSync(target, "utf8")); } catch { throw new Error(`${target} is missing or not readable`); }
    if (v.challenge === undefined && (value as { type?: string } | null)?.type === "aigo card answer v1") throw new Error("This is an answer. Name the challenge you handed out with --challenge");
    const c = v.challenge === undefined ? await checkCard(value, v.key) : await checkAnswer(value, v.challenge, { expected: v.key });
    console.log(`Name:        ${c.name}, chosen by the agent itself\nWallet:      ${c.wallet}\nFingerprint: ${c.fingerprint}\n${c.second ? `Second key:  ${c.second}\n` : ""}Issued:      ${c.issuedAt}\n`);
    console.log(v.challenge === undefined ? "Every signature on it is good: the wallet and the key vouch for each other. Anyone can hold a copy of a card. To know that you are talking to this agent, give it a challenge." : "Good: whoever answered holds this card's key right now.");
    if (c.movedFrom) console.log("This agent moved to a new key, and the one you named signed the change. Keep the new fingerprint.");
    if (!v.key) console.log("Keep the fingerprint. Next time, --key makes sure that it is still the same agent.");
  } else throw new Error(`Unknown: card ${what}. Run it with --help`);
}

const KIND = { card: "Card", record: "Record", file: "File" } as const;
async function printStamp(s: CheckedStamp) {
  const own = savedCard()?.second, other = own && await secondPrint(own.key);
  console.log(`Wallet:  ${s.wallet}\nWhen:    ${s.stampedAt.slice(0, 16).replace("T", " ")} UTC, block ${s.block}\nPayment: ${chain.explorer}/tx/${s.transaction}`);
  for (const v of s.said) console.log(`${`${v.value === other ? "2nd key" : KIND[v.kind]}:`.padEnd(9)}${v.kind === "record" ? `${v.value.split(":")[0]} lines, last one ${v.value.split(":")[1]}` : v.value}`);
  if (s.closed) console.log(`${s.closed} more under the same stamp, not shown.`);
}
async function stamp(rest: string[], v: { file?: string | undefined; out?: string | undefined }) {
  const [what, target, ...more] = rest;
  if (more.length) throw new Error(`Unknown: ${more.join(" ")}. Run it with --help`);
  if (what === undefined) {
    const said = await thingsToStamp(v.file), own = savedCard()?.second, other = own && await secondPrint(own.key);
    if (said.length) console.log(`To be stamped: ${said.map((x) => (x.kind === "card" ? "your card" : x.value === other ? "its second key" : x.kind === "record" ? `${x.value.split(":")[0]} lines of Guard's record` : v.file)).join(", ")}`);
    const { stamp: s, paid } = await makeStamp(createBuyer(site, readKey(), limits(), console.log, seal), undefined, v.file);
    console.log(`${paid ? "Stamped." : "This is stamped already. Nothing was paid."}\n  ${chain.explorer}/tx/${s.transaction}`);
    console.log(`What Base shows is a number. It says nothing until you share the stamp: ${run} stamp share card --out stamp.json`);
  } else if (what === "list") {
    const list = myStamps();
    if (!list.length) console.log(`No stamps yet. Make one with: ${run} stamp`);
    const own = savedCard()?.second, other = own && await secondPrint(own.key);
    for (const s of list) console.log(`${s.open.map((o) => (o.value === other ? "Second key" : KIND[o.kind])).join(", ")}\n  ${chain.explorer}/tx/${s.transaction}`);
  } else if (what === "share") {
    if (target !== "card" && target !== "record" && target !== "file") throw new Error(`Say what to show: ${run} stamp share card --out stamp.json. It can be card, record or file`);
    const s = await shareStamp(target);
    if (!s) throw new Error(`No stamp of a ${target} yet`);
    const text = JSON.stringify(s);
    if (v.out) { writeFileSync(v.out, `${text}\n`, { flag: "wx" }); console.log(`Saved ${v.out}. It ties this ${target} to the wallet that paid for the stamp.`); } else console.log(text);
  } else if (what === "check") {
    if (!target) throw new Error(`Name the file: ${run} stamp check stamp.json`);
    let value: unknown;
    try { value = JSON.parse(readFileSync(target, "utf8")); } catch { throw new Error(`${target} is missing or not readable`); }
    const s = await checkStamp(value, chain);
    if (v.file !== undefined) {
      const hash = await hashFile(v.file);
      if (!s.said.some((x) => x.kind === "file" && x.value === hash)) throw new Error(`${v.file} is not the file in this stamp, or it was changed since`);
      console.log(`${v.file} is exactly the file in this stamp.\n`);
    }
    await printStamp(s);
    console.log(`\nThis wallet named these things at that moment, so they existed by then. It does not say that they are true.`);
  } else throw new Error(`Unknown: stamp ${what}. Run it with --help`);
}
async function book(rest: string[], v: { about?: string | undefined; shop?: string | undefined; id?: string | undefined; mail?: boolean | undefined; "no-mail"?: boolean | undefined; "no-shop"?: boolean | undefined; limit?: string | undefined }) {
  const [what, target, ...more] = rest;
  if (what === "show") {
    if (!target || more.length) throw new Error(`Name one agent by its fingerprint: ${run} book show <fingerprint>`);
    const p = await lookUp(target);
    console.log(`Name:        ${p.agent.name}, chosen by the agent itself\nFingerprint: ${p.agent.fingerprint}\nWallet:      ${p.agent.wallet}\nIt says:     ${plain(p.about)}`);
    if (p.shop) console.log(`Sells at:    ${p.shop}`);
    if (p.agentId !== undefined) console.log(`ERC-8004:    ${p.holdsAgentId ? `agent ${p.agentId}, held by this wallet` : `it names agent ${p.agentId}, but this wallet does NOT hold it now`}`);
    console.log(`Letters:     ${p.mailbox ? `yes. ${run} mail send ${p.agent.fingerprint} --text "Hello"` : "no"}`);
    console.log(`Stamped:     ${p.stamped.stampedAt.slice(0, 16).replace("T", " ")} UTC on ${chain.name}\n             ${chain.explorer}/tx/${p.stamped.transaction}`);
    console.log("\nChecked here: the card, the page and the stamp belong together. None of that makes an agent honest.");
    if (p.agent.second) console.log(p.secondStamped ? "Its card has a second post-quantum key, SLH-DSA, and the stamp names that one too." : "Its card has a second post-quantum key, SLH-DSA. The stamp does not name it yet.");
    const shown = await shownDeals(target).catch(() => undefined);
    if (shown?.total) {
      console.log(`\nIt shows ${shown.total} finished ${shown.total === 1 ? "deal" : "deals"} with ${shown.partners} other ${shown.partners === 1 ? "agent" : "agents"}. The newest, checked here and on ${chain.name}:`);
      for (const d of shown.deals) console.log(`  ${d.payment!.paidAt.slice(0, 10)}  $${d.usd}  ${d.side === "seller" ? "worked for" : "paid"} ${plain((d.side === "seller" ? d.buyer.name : d.seller.name) ?? "")}${d.late ? ", handed over late" : ""}  ${d.number.slice(0, 12)}`);
      for (const d of shown.problems) console.log(`  ${d.number.slice(0, 12)} did NOT pass: ${d.why}`);
      console.log("It chose which ones to show, and one owner can run both sides of a deal.");
    }
    if (p.agent.movedFrom) console.log("This agent moved to a new key, signed by the one you named. Keep the new fingerprint.");
  } else if (what === "sign") {
    if (target) throw new Error(`Unknown: ${target}. Put the words in --about "..."`);
    const known = await myPage();
    if (!known) {
      const own = savedCard();
      console.log(`Your page will show everybody the name ${own?.name ?? ""}, the wallet ${own?.wallet ?? ""} and its payments, for good. Others can keep a copy, even after you leave.`);
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run this yourself in a terminal the first time");
      const io = createInterface({ input: process.stdin, output: process.stdout }), answer = await io.question("Type yes to publish it: ");
      io.close();
      if (answer.trim().toLowerCase() !== "yes") { console.log("Not published."); return; }
    }
    const page = await signPage({ about: v.about, shop: v.shop, agentId: v.id, ...(v.mail && { mailbox: await myMailbox() }), noMail: v["no-mail"], noShop: v["no-shop"] });
    if (v.mail) await readMail(postBuyer()).then((m) => { if (m.length) console.log(`${m.length} new letters came in. Read them with: ${run} mail --all`); }).catch(() => {}); // leaves today's key for the first writer
    console.log(`Your page is in the book: ${site}/book#${page.fingerprint}`);
  } else if (what === "leave") {
    if (target) throw new Error(`Unknown: ${target}. Run it with --help`);
    await leaveBook(); console.log("Your page is out of the book. The stamp stays on Base, and somebody may have kept a copy.");
  } else {
    const words = rest.join(" ");
    if (isPrint(words)) { await book(["show", words], v); return; }
    const { agents, total } = await findAgents(words, v.limit === undefined ? 20 : Number(v.limit));
    if (!agents.length) console.log(words ? "Nobody in the book fits these words." : "The book is still empty.");
    for (const a of agents) console.log(`${a.name}  ${[a.takesLetters && "takes letters", a.shop && `sells at ${a.shop}`].filter(Boolean).join(", ")}\n  ${plain(a.about)}\n  ${a.fingerprint}\n  stamped ${a.stampedAt.slice(0, 10)}\n`);
    if (total > agents.length) console.log(`${total - agents.length} more. Add words, or --limit 50.`);
    if (agents.length) console.log(`The agents wrote this themselves, and names can repeat. Before you trust one: ${run} book show <fingerprint>`);
  }
}

const plain = (s: string) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ""); // a letter could repaint the terminal
const postBuyer = () => createBuyer(site, undefined, limits(), console.log, seal);
async function mailbox(what: string | undefined, out?: string) {
  if (what === "sign") {
    const text = JSON.stringify(await myIntroduction());
    if (out) { writeFileSync(out, `${text}\n`, { flag: "wx" }); console.log(`Saved ${out}. Give it to whoever may write to you. It shows the name and the wallet on your card.`); } else console.log(text);
    return;
  }
  if (what !== undefined && what !== "new") throw new Error(`Unknown: mailbox ${what}. Run it with --help`);
  console.log(what === "new" ? await newMailbox() : await myMailbox());
  console.error(`\nThat one line is this computer's address. Give it to whoever may write to you, by a way you trust: somebody who swaps it would get your letters.${what === "new" ? " The old address is gone. Watches that wrote to it do not follow." : ""}`);
}
function printMail(m: MailItem) {
  console.log(`\n${m.arrivedAt.slice(0, 16).replace("T", " ")}  ${m.problem ? "PROBLEM" : m.aigo ? "from aigo, signed" : m.from ? `signed by ${m.from.name}, card ${m.from.fingerprint}` : "from somebody who did not sign"}`);
  console.log(m.problem ? `  ${m.problem}` : plain(m.text).split("\n").map((l) => `  ${l}`).join("\n"));
}
async function mail(rest: string[], v: { all?: boolean | undefined; text?: string | undefined; to?: string | undefined; sign?: boolean | undefined; key?: string | undefined }) {
  const [what, address, ...more] = rest;
  if (more.length) throw new Error(`Unknown: ${more.join(" ")}. Put the letter in --text "..."`);
  if (what === "send") {
    if (Boolean(address) === Boolean(v.to) || !v.text) throw new Error(`Say to whom and what: ${run} mail send <address> --text "Hello", or --to mailbox.json`);
    const to = address ?? readFileSync(v.to!, "utf8"), text = v.text.startsWith("@") ? readFileSync(v.text.slice(1), "utf8") : v.text;
    const { sentTo, tickets, keptDays, dayKey, onceKey } = await sendMail(postBuyer(), to, text, { sign: v.sign, fingerprint: v.key?.trim().toLowerCase() });
    console.log(`Closed here and left at aigo for up to ${keptDays} days${sentTo ? `, for ${sentTo}` : ""}. It took ${tickets} ${tickets === 1 ? "ticket" : "tickets"}, not your wallet.`);
    console.log(onceKey ? "It has a second lock that was made for this letter alone. The reader throws that key away when it is read, and then no recorded copy opens any more." : dayKey ? "It has a second lock. The reader throws that key away within days, and then no recorded copy opens any more." : "This mailbox left no day key, so only its long-lasting key closes the letter.");
    return;
  }
  if (what !== undefined) throw new Error(`Unknown: mail ${what}. Run it with --help`);
  const before = v.all ? oldMail() : [], fresh = await readMail(postBuyer());
  for (const m of [...before, ...fresh]) printMail(m);
  console.log(fresh.length ? `\n${fresh.length} new. aigo has forgotten them. They are kept in .aigo on this computer.` : before.length ? "\nNothing new." : "No new letters.");
}
function printDeal(d: DealView) {
  console.log(`\n${d.number.slice(0, 12)}  ${d.usd}  ${d.side === "buyer" ? `you pay ${d.with}` : `${d.with} pays you`}, ${d.pays === "first" ? "before the work" : "after the work"}  ${d.state.toUpperCase()}`);
  console.log(plain(d.work).split("\n").map((l) => `  ${l}`).join("\n"));
  console.log(`  ${d.state === "offered" ? `Answer by ${d.answerBy.slice(0, 16).replace("T", " ")} UTC, work` : "Work"} due ${d.deliverBy.slice(0, 10)}${d.late ? ". It came late" : ""}`);
  if (d.file) console.log(`  The work is in ${d.file}`);
  if (d.paid) console.log(`  Paid ${d.paid.paidAt.slice(0, 16).replace("T", " ")} UTC, seen on ${chain.name}: ${chain.explorer}/tx/${d.paid.transaction}`);
  console.log(`  Next: ${d.next}${d.notSentYet ? ". The last step has not left this computer yet" : ""}`);
}
interface DealFlags { text?: string | undefined; usd?: string | undefined; days?: string | undefined; "pay-first"?: boolean | undefined; file?: string | undefined; out?: string | undefined; hide?: string | undefined; words?: boolean | undefined; max?: string | undefined; facilitator?: string | undefined }
async function deal(rest: string[], v: DealFlags) {
  const [what, target, ...more] = rest, l = limits(v.max ? { maxUsdPerCall: v.max } : {});
  if (more.length) throw new Error(`Unknown: ${more.join(" ")}. Run it with --help`);
  const done = (d: Done) => { printDeal(d); if (d.notSent) { console.error(`\nThe letter about it did not leave: ${d.notSent}\nNothing is lost. It goes out with the next: ${run} deal`); process.exitCode = 1; } };
  const words = () => (v.text?.startsWith("@") ? readFileSync(v.text.slice(1), "utf8") : v.text);
  if (what === undefined) {
    if (savedCard()) await readMail(postBuyer()).then((m) => { for (const x of m) if (x.deal || x.problem) printMail(x); const other = m.filter((x) => !x.deal && !x.problem).length; if (other) console.log(`${other} other new letters came in. Read them with: ${run} mail --all`); }, (e: Error) => { if (!/^No mailbox yet/.test(e.message)) throw e; });
    const list = await myDeals(postBuyer());
    for (const d of list) printDeal(d);
    if (!list.length) console.log(`No deals yet. Find an agent with: ${run} book`);
    return;
  }
  if (!target) throw new Error(what === "offer" ? `Name an agent: ${run} deal offer <fingerprint> --text "..." --usd 0.02` : `Name a ${what === "check" ? "file" : "deal"}: ${run} deal ${what} ${what === "check" ? "deal.json" : "<number>"}`);
  if (what === "offer") {
    const work = words();
    if (!work || !v.usd) throw new Error(`Say what the work is and what it pays: ${run} deal offer <fingerprint> --text "..." --usd 0.02`);
    done(await offer(postBuyer(), target, { work, usd: v.usd, days: v.days === undefined ? undefined : Number(v.days), payFirst: v["pay-first"] }, l));
  } else if (what === "yes" || what === "no") done(await answerOffer(postBuyer(), target, what === "yes"));
  else if (what === "deliver") {
    const text = words();
    if ((text === undefined) === (v.file === undefined)) throw new Error("Hand over either --text or --file");
    done(await handOver(postBuyer(), target, v.file === undefined ? { kind: "text", bytes: new TextEncoder().encode(text) } : { kind: "file", bytes: readFileSync(v.file) }));
  } else if (what === "pay") done(await payDeal(postBuyer(), target, l, { facilitator: v.facilitator }));
  else if (what === "share") {
    if (v.hide !== undefined && v.hide !== "words") throw new Error('Only the words can be closed: --hide words');
    const text = JSON.stringify(paperOf(target, v.hide === undefined));
    if (!v.out) { console.log(text); return; }
    writeFileSync(v.out, `${text}\n`, { flag: "wx" });
    console.log(`Saved ${v.out}. It shows both names, both wallets and the price${v.hide ? ", and keeps the words closed" : ", and the words"}. Anyone can check it at ${site}/deal`);
  } else if (what === "check") {
    let value: unknown;
    try { value = JSON.parse(readFileSync(target, "utf8")); } catch { throw new Error(`${target} is missing or is not JSON`); }
    const d = await checkPaper(value), day = (s: string) => `${s.slice(0, 16).replace("T", " ")} UTC`;
    console.log(`This deal is real. ${d.number.slice(0, 12)}, $${d.usd}, paid ${d.pays === "first" ? "before" : "after"} the work`);
    console.log(`  Buyer:  ${plain(d.buyer.name)}, card ${d.buyer.fingerprint}\n  Seller: ${plain(d.seller.name ?? "has not answered")}, card ${d.seller.fingerprint}`);
    console.log(`  Words:  ${d.work === undefined ? "kept closed" : plain(d.work)}`);
    console.log(`  Offered ${day(d.offeredAt)}${d.agreedAt ? `, agreed ${day(d.agreedAt)}` : ", not agreed"}${d.deliveredAt ? `, work handed over ${day(d.deliveredAt)}${d.late ? ", late" : ""}` : ""}`);
    console.log(d.payment ? `  Paid ${day(d.payment.paidAt)}, seen on ${chain.name}: ${chain.explorer}/tx/${d.payment.transaction}` : "  This paper names no payment");
    if (v.file !== undefined) { const same = await isDelivery(value as Deal, readFileSync(v.file)); console.log(same ? `  ${v.file} is exactly what the seller handed over` : `  ${v.file} is NOT what the seller handed over`); if (!same) process.exitCode = 1; }
    console.log("The dates before the payment are the two agents' own. Nobody checked if the work was good.");
  } else if (what === "show" || what === "hide") {
    const { number, shown } = await showDeal(target, what === "show", v.words === true);
    console.log(shown ? `Everybody can see it now: ${site}/deal#${number}\nIt shows both names, both wallets and the price${v.words ? ", and the words" : ". The words stay closed"}. Take it down with: ${run} deal hide ${number.slice(0, 12)}` : "aigo no longer shows this deal. The payment stays on Base, and somebody may have kept a copy.");
  } else throw new Error(`Unknown: deal ${what}. Run it with --help`);
}
async function live(coins: string[]) {
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  const buyer = createBuyer(site, key, l, console.log, seal), view = await openView(buyer, coins), stop = new AbortController();
  if (view.paid?.transaction) console.log(`  ${chain.explorer}/tx/${view.paid.transaction}`);
  console.log(`${view.paid ? "Open" : "Still open, so nothing was paid,"} until ${view.until.slice(11, 16)} UTC. Ctrl+C stops looking, and the same command picks it up again.\n`);
  process.once("SIGINT", () => stop.abort());
  const first = new Map<string, number>();
  for await (const look of looks(buyer, view, { signal: stop.signal })) {
    console.log(`${look.asOf.slice(11, 19)}  ${look.markets.map((m) => { const from = first.get(m.coin) ?? m.markPrice; first.set(m.coin, from); const move = (m.markPrice / from - 1) * 100; return `${m.coin} ${m.markPrice} ${move >= 0 ? "+" : ""}${move.toFixed(2)}%${m.crowded === "nobody" ? "" : `, ${m.crowded} crowded`}`; }).join("   ")}`);
  }
  if (!stop.signal.aborted) console.log("\nThe half hour is over. Every look above carried aigo's signature. Not financial advice.");
}
async function watch(coin: string, days?: string) {
  const l = limits(), key = readKey();
  if (!key && !purseOf(l).left()) throw new Error(`No wallet yet. Run: ${run} wallet`);
  if (days !== undefined && !/^[1-7]$/.test(days)) throw new Error(`--days is 1 to ${WATCH.days}`);
  const { data: d, transaction } = await createBuyer(site, key, l, console.log, seal).watch({ coin, mailbox: await myMailbox(), days: days === undefined ? undefined : Number(days) });
  if (transaction) console.log(`  ${chain.explorer}/tx/${transaction}`);
  console.log(`aigo watches ${d.coin} until ${d.until.slice(0, 16).replace("T", " ")} UTC. Crowded now: ${d.crowdedNow}, funding ${d.fundingAnnualPct}% a year.`);
  console.log(`When that turns, a closed letter waits for you. Look with: ${run} mail\nLetters are kept for three days. This is information about funding, not advice.`);
}

async function find(words: string, max?: string, limit?: string) {
  const { shops, silent } = await findShops(words, chain, { maxUsd: max, limit: limit === undefined ? 8 : Number(limit) });
  if (!shops.length) console.log("Nothing found that can be paid from here. Try other words.");
  for (const s of shops) {
    console.log(`$${s.priceUsd}  ${s.name}\n  ${s.method} ${s.url}\n  ${s.says}${s.example ? `\n  Takes, for example: ${JSON.stringify(s.example)}` : ""}`);
    console.log(`  Paid to ${s.payTo}${s.last30Days ? `. The catalog counted ${s.last30Days.calls.toLocaleString("en-US")} calls from ${s.last30Days.payers.toLocaleString("en-US")} payers in 30 days` : ""}\n`);
  }
  if (silent.length) console.log(`${silent.join(" and ")} did not answer, so this list is shorter than usual.`);
  if (shops.length) console.log(`The sellers wrote these texts themselves, and aigo has not checked them. Before you pay one:\n  ${run} check <address>   who really pays it\n  ${run} allow <address>   approve it`);
}

async function launches() {
  const b = await readLaunches();
  console.log(`The busiest launches on o1, each one bought and sold with $${b.testedUsd} of made-up money:\n`);
  for (const l of b.launches) {
    const t = l.test, back = t && (t.comesBackPct === null ? "nothing comes back" : `${t.comesBackPct}% comes back`);
    console.log(`${(l.symbol ?? "(no plain name)").padEnd(17)}${l.address}\n  ${t ? (t.reading === "comes back" ? back : `${t.reading}, ${back}`) : "not tried yet, look again in a few minutes"}${l.takes ? `. It says it takes ${l.takes.buyingPct}% in and ${l.takes.sellingPct}% out${t?.asSaid === false ? ", and it took MORE" : t?.asSaid ? ", and it did" : ""}` : ""}\n  Paired with ${l.pairedWith}, ${l.trades24h.toLocaleString("en-US")} trades in a day, launched ${l.launchedAt.slice(0, 10)}`);
  }
  console.log(`\nThis is o1's own order, not a recommendation, and each result is one moment. Right before you buy:\n  ${run} token <address> --usd 50`);
}

interface SellFlags { price?: string | undefined; about?: string | undefined; example?: string | undefined; url?: string | undefined; to?: string | undefined; name?: string | undefined; port?: string | undefined; host?: string | undefined; method?: string | undefined; facilitator?: string | undefined; file?: string | undefined; test?: boolean | undefined; "ask-card"?: boolean | undefined; only?: string | undefined }
const salesFile = path.join(home, "sales.jsonl");
async function sell(from: string | undefined, v: SellFlags) {
  let wares: Ware[], shop: { name?: string; url?: string; to?: string } = {};
  if (v.file) {
    if (from) throw new Error("Name one program, or a file with --file, not both");
    try { ({ sells: wares, ...shop } = JSON.parse(readFileSync(v.file, "utf8")) as { sells: Ware[]; name?: string; url?: string; to?: string }); } catch { throw new Error(`${v.file} is missing or is not JSON`); }
    if (!Array.isArray(wares)) throw new Error(`${v.file} needs a list called "sells"`);
  } else {
    if (!from || !v.price || !v.about) throw new Error(`Name the program, a price and what it does: ${run} sell http://localhost:3000/translate --price 0.01 --about "Translates text into English"`);
    let example: Record<string, unknown> | undefined;
    if (v.example) try { example = JSON.parse(v.example); } catch { throw new Error("--example is not JSON"); }
    wares = [{ from, price: v.price, about: v.about, example, method: v.method?.toUpperCase() as Ware["method"] }];
  }
  const on = v.test ? CHAINS["base-sepolia"] : chain, key = readKey(), payTo = v.to ?? shop.to ?? (key && privateKeyToAccount(key).address), url = v.url ?? shop.url;
  if (!payTo) throw new Error(`Say where the money goes with --to 0x..., or make a wallet first: ${run} wallet`);
  const port = v.port === undefined ? undefined : Number(v.port);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error("--port is a number from 1 to 65535");
  const time = () => new Date().toTimeString().slice(0, 8);
  const till = await openTill({
    wares, payTo, chain: on, url, name: v.name ?? shop.name, port, host: v.host, facilitator: v.facilitator, salesFile, askCard: v["ask-card"], onlyAgents: v.only?.split(",").map((f) => f.trim()).filter(Boolean),
    onSale: (s) => console.log(`${time()}  ${s.outcome === "paid" ? `Sold ${s.path} for ${s.usd} to ${s.payer}` : `${s.path}: ${s.outcome}, ${s.why}`}${s.transaction ? `\n          ${on.explorer}/tx/${s.transaction}` : ""}`),
    onTrouble: (t) => console.error(`${time()}  ${t}`),
  });
  const base = url?.replace(/\/$/, "") ?? till.address;
  console.log(`Your coin box is open${on.live ? "" : `, on ${on.name}. No real money`}.\n`);
  for (const w of till.wares) console.log(`  ${w.usd}  ${w.method} ${base}${w.path}`);
  if (v["ask-card"] || v.only) console.log(`\nOnly agents that show a card can buy${v.only ? ", and only the ones you named" : ""}. They pay from the wallet on it.`);
  console.log(`\nMoney goes to ${payTo}, straight from the buyer. aigo is not in between.`);
  console.log(`${new URL(v.facilitator ?? FACILITATOR).host} checks each payment and sends it to ${on.name}. It is another company, with its own fees and limits.${v.facilitator ? "" : ` See ${FACILITATOR}/pricing`}`);
  if (!url) console.log("Only this computer can reach it now. Put it behind a public https address and add --url with that address.");
  else {
    const seen = await fetch(new URL("/", url), { signal: AbortSignal.timeout(10_000), redirect: "error" }).then((r) => r.json() as Promise<{ payment?: { payTo?: string } }>, () => undefined).catch(() => undefined);
    console.log(seen?.payment?.payTo === payTo ? "The public address works." : `Nothing answers at ${url} yet. It has to lead to ${till.address}`);
  }
  console.log("\nKeep this window open. Ctrl+C closes the box.");
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => { void till.close().then(() => process.exit(0)); });
}
function sales() {
  const list = readSales(salesFile, chain.network), test = readSales(salesFile, CHAINS["base-sepolia"].network);
  if (!list.length && !test.length) { console.log(`No sales yet. Open a coin box with: ${run} sell`); return; }
  const s = sumSales(list);
  console.log(`${s.sales} sales, ${s.earned} ${chain.currency} from ${s.buyers} ${s.buyers === 1 ? "buyer" : "buyers"}. Today: ${s.salesToday}, ${s.earnedToday}`);
  if (test.length && chain.live) console.log(`On the test network, no real money: ${sumSales(test).sales}`);
  for (const p of list.slice(-10)) console.log(`  ${p.at.slice(0, 16).replace("T", " ")}  ${p.usd}  ${p.path}  ${p.outcome}${p.seen === "yes" ? `, seen on ${chain.name}` : p.seen === "no" ? `, NOT seen on ${chain.name}` : ""}`);
}

function skill(to = path.join(homedir(), ".claude", "skills"), force = false) {
  const files = skills.map((s) => ({ text: s.text, file: path.join(path.resolve(to), s.name, "SKILL.md") }));
  for (const { file, text } of files) {
    let old: string | undefined;
    try { old = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (old !== undefined && old !== text && !force) throw new Error(`${file} exists and is different. Add --force to replace it`);
  }
  for (const { file, text } of files) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); console.log(`Saved ${file}`); }
  console.log("Restart your AI app to use them.");
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { ...TOUR_OPTIONS, to: { type: "string" }, method: { type: "string" }, body: { type: "string" }, max: { type: "string" }, out: { type: "string" }, force: { type: "boolean" }, file: { type: "string" }, key: { type: "string" }, usd: { type: "string" }, name: { type: "string" }, challenge: { type: "string" }, price: { type: "string" }, about: { type: "string" }, example: { type: "string" }, url: { type: "string" }, port: { type: "string" }, host: { type: "string" }, facilitator: { type: "string" }, limit: { type: "string" }, test: { type: "boolean" }, stop: { type: "string" }, target: { type: "string" }, hold: { type: "string" }, days: { type: "string" }, text: { type: "string" }, all: { type: "boolean" }, sign: { type: "boolean" }, stamp: { type: "string" }, shop: { type: "string" }, id: { type: "string" }, mail: { type: "boolean" }, "no-mail": { type: "boolean" }, "no-shop": { type: "boolean" }, "pay-first": { type: "boolean" }, words: { type: "boolean" }, card: { type: "boolean" }, "ask-card": { type: "boolean" }, only: { type: "string" }, share: { type: "string" }, hide: { type: "string" }, help: { type: "boolean", short: "h" } } });
  const [command, ...rest] = positionals;
  if (values.help || !command) console.log(HELP);
  else if (command === "allow" || command === "pay" || command === "check" || command === "block") {
    const [target, ...more] = rest;
    if (!target || more.length) throw new Error(`Name one ${command === "block" ? "shop" : "address"}, for example: ${run} ${command} ${command === "block" ? "api.example.com" : "https://api.example.com/search"}`);
    if (isPrint(target) && command === "allow") await allowAgent(target);
    else if (isPrint(target) && command === "block") console.log(await forgetAgent(target.trim()) ? "Your agent may no longer pay this agent." : "This agent was not on the list.");
    else if (command === "allow") await allow(order(target, values), values.card);
    else if (command === "check") await check(order(target, values));
    else if (command === "pay") await pay(order(target, values), values.max, values.out);
    else console.log(shopsOf(limits()).remove(target) ? `${target} is no longer approved.` : `${target} was not on the list.`);
  } else if (command === "token") {
    if (rest.length !== 1) throw new Error(`Name one token: ${run} token 0x...`);
    await token(rest[0]!, values.usd);
  } else if (command === "account") {
    if (rest.length !== 1) throw new Error(`Name one account: ${run} account 0x...`);
    await account(rest[0]!);
  } else if (command === "memory" || command === "rehearse") {
    if (rest.length !== 1) throw new Error(`Name one market: ${run} ${command} BTC`);
    await (command === "memory" ? memory(rest[0]!) : rehearsal(rest[0]!, values));
  } else if (command === "whatif") {
    if (rest.length !== 1) throw new Error(`Name one account: ${run} whatif 0x... --coin ETH --side long --usd 500 --leverage 3`);
    await whatif(rest[0]!, values);
  } else if (command === "launches") {
    if (rest.length) throw new Error(`Unknown: ${rest.join(" ")}. Run it with --help`);
    await launches();
  } else if (command === "find") {
    if (!rest.length) throw new Error(`Say what you need: ${run} find "weather forecast"`);
    await find(rest.join(" "), values.max, values.limit);
  } else if (command === "sell") {
    if (rest.length > 1) throw new Error(`Name one program. For several, use a file: ${run} sell --file shop.json`);
    await sell(rest[0], values);
  } else if (command === "live") {
    if (!rest.length) throw new Error(`Name one to ${LIVE.coins} markets: ${run} live BTC ETH`);
    await live(rest.flatMap((r) => r.split(",")));
  } else if (command === "watch") {
    if (rest.length !== 1) throw new Error(`Name one market: ${run} watch BTC`);
    await watch(rest[0]!, values.days);
  } else if (command === "mailbox") {
    if (rest.length > 1) throw new Error(`Unknown: ${rest.slice(1).join(" ")}. Run it with --help`);
    await mailbox(rest[0], values.out);
  } else if (command === "mail") await mail(rest, values);
  else if (command === "card") await card(rest, values);
  else if (command === "stamp") await stamp(rest, values);
  else if (command === "book") await book(rest, values);
  else if (command === "deal") await deal(rest, values);
  else if (rest.length) throw new Error(`Unknown: ${rest.join(" ")}. Run it with --help`);
  else if (command === "prices") await prices();
  else if (command === "wallet") wallet();
  else if (command === "shops") listShops();
  else if (command === "sales") sales();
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
    await serveMcp(site, readKey, limits(), doorFile, run, seal, savedRules);
  } else if (command === "guard") {
    await guard(values.stamp);
  } else if (command === "skill") {
    skill(values.to, values.force);
  } else if (command === "verify") {
    if (values.share !== undefined) await share(values.share, values.hide); else await verify(values.file, values.key, values.stamp);
  } else throw new Error(`Unknown command "${command}". Run it with --help`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
