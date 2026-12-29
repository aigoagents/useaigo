import { spentToday, unitsToUsd, usdToUnits } from "../src/budget.ts";
import { createBuyer, purseOf } from "../src/buyer.ts";
import { asText, buyFrom, shopsOf } from "../src/shops.ts";
import * as cards from "../src/card.ts";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { findShops as searchCatalogs } from "../src/find.ts";
import { CHAINS } from "../src/network.ts";
import { openTill } from "../src/till.ts";
import { CAREFUL, Rules } from "./guard-rules.ts";
import { Plan, readPast, rehearse as runPlan } from "./rehearse.ts";
import { answerAs, issueCard, renewKey, savedCard } from "./card-file.ts";
import { myIntroduction, myMailbox, newMailbox, oldMail, readMail, sendMail } from "./mail-file.ts";
import { findAgents as searchBook, lookUp, readLaunches } from "./book-file.ts";
import { answerOffer, approvedAgents, checkPaper, handOver, myDeals, offer, paperOf, payDeal, showDeal, shownDeals as shownBy } from "./deal-file.ts";
import { looks, openView } from "./live-file.ts";
import { makeStamp } from "./stamp-file.ts";
import { checkStamp as checkOnBase } from "../src/stamp.ts";
import { chain, home, limits as readLimits, readKey, run, seal, site } from "./home.ts";

export type MarketGroup = "crypto" | "stocks" | "indices";
export interface Market {
  /** The exchange's own name: BTC, or xyz:NVDA for a stock. */
  coin: string;
  market: MarketGroup;
  markPrice: number;
  change24hPct: number;
  fundingHourlyPct: number;
  fundingAnnualPct: number;
  openInterestUsd: number;
  volume24hUsd: number;
  maxLeverage: number;
}
export interface Analysis {
  coin: string;
  market: MarketGroup;
  markPrice: number;
  trend: "up" | "down" | "flat";
  emaGapPct: number;
  change24hPct: number;
  /** A typical hourly move, in percent of the price. */
  atrPct: number;
  volatilityAnnualPct: number;
  fundingAnnualPct: number;
  fundingPaidBy: "longs" | "shorts" | "nobody";
  openInterestUsd: number;
  volume24hUsd: number;
  notes: string[];
  method: string;
}
export interface PositionCheck {
  coin: string;
  market: MarketGroup;
  side: "long" | "short";
  leverage: number;
  marginUsd: number;
  notionalUsd: number;
  size: number;
  entryPrice: number;
  /** null when the position has no liquidation price, such as a 1x long. */
  liquidationPrice: number | null;
  distanceToLiquidationPct: number | null;
  distanceInHourlyAtr: number | null;
  fundingPerDayUsd: number;
  fundingDirection: "you pay" | "you receive" | "none";
  assumptions: string;
}
export interface OrderCost {
  coin: string;
  market: MarketGroup;
  side: "buy" | "sell";
  usd: number;
  size: number;
  midPrice: number;
  averagePrice: number;
  worstPrice: number;
  spreadPct: number;
  /** How much worse than the middle price the whole order fills. Hyperliquid's own fee comes on top. */
  costPct: number;
  costUsd: number;
  bookTime: string;
  assumptions: string;
}
/** The first thing that would be liquidated if every market moved this far, all by the same percentage. */
export interface FirstToBreak { movePct: number; /** A shared purse, or one position with its own margin. */ breaks: string; positions: number }
export interface AccountCheck {
  equityUsd: number;
  longUsd: number;
  shortUsd: number;
  netUsd: number;
  /** All positions together, divided by the account's equity. */
  totalLeverage: number | null;
  /** Positive means the account pays. */
  fundingPerDayUsd: number;
  fundingDirection: "you pay" | "you receive" | "none";
  positionCount: number;
  /** Closest to liquidation while all other markets stand still. */
  breaksFirst: { coin: string; side: "long" | "short"; liquidationPrice: number | null; movePct: number } | null;
  /** null when no fall, or no rise, would liquidate anything. */
  ifAllMarketsFall: FirstToBreak | null;
  ifAllMarketsRise: FirstToBreak | null;
  /** Money shared by several positions, which are liquidated together. */
  pools: { name: string; positions: number; equityUsd: number; maintenanceUsd: number; spareUsd: number }[];
  /** At most 50, closest to liquidation first. */
  positions: { coin: string; side: "long" | "short"; valueUsd: number; shareOfAllPct: number; leverage: number; margin: "shared" | "own"; profitUsd: number; markPrice: number; liquidationPrice: number | null; moveToLiquidationPct: number | null }[];
  assumptions: string;
}
/** Fixed rules over what Base shows. It describes the payments and is no recommendation. */
export type SellerReading = "no payments" | "money goes in a circle" | "too little to say" | "one buyer carries it" | "buyers share a source" | "many separate buyers";
export interface SellerCheck {
  address: string;
  reading: SellerReading;
  /** USDC transfers to this address in the time that was read. */
  payments: number;
  usd: number;
  typicalUsd: number | null;
  buyers: number;
  returningBuyers: number;
  /** Share of all payments made by the most active buyer. */
  biggestBuyerPct: number;
  lastPaymentAt: string | null;
  /** Up to 40 buyers whose own money was followed one step back. */
  traced: {
    buyers: number;
    /** Got USDC from the seller before they paid it. */
    paidBySellerFirst: number;
    /** The address that sent USDC to most of them before they paid. */
    sharedSource: { address: string; buyers: number; isContract: boolean } | null;
  };
  /** Of the newest payments, how many the buyer signed off chain, as x402 does. */
  signedPayments: { checked: number; signed: number };
  isContract: boolean;
  /** ERC-8004 identities the address holds on Base. */
  agentIds: number | null;
  readFrom: string;
  readTo: string;
  hoursRead: number;
  notes: string[];
  method: string;
}
/** Fixed rules over one test in a simulation. It describes the test and is no recommendation. */
export type TokenReading = "no pool found" | "cannot be bought" | "cannot be sold" | "locks after buying" | "opens later" | "almost nothing comes back" | "costs a lot" | "comes back";
export interface TokenCheck {
  address: string;
  /** Chosen by the token itself. null when it is not short plain text. */
  symbol: string | null;
  reading: TokenReading;
  testedUsd: number;
  /** Of the money put in, sold two seconds later through the best pool. null when the sale fails. */
  comesBackPct: number | null;
  comesBackUsd: number | null;
  comesBackDayLaterPct: number | null;
  /** What the token takes out of each transfer, on top of the pool's fee. */
  tokenKeeps: { buyingPct: number; sellingPct: number };
  pools: { found: number; fullestUsd: number };
  /** Up to three pools, best result first. */
  tried: { venue: string; against: string; pool: string; bought: boolean; comesBackPct: number | null; comesBackDayLaterPct: number | null }[];
  madeAt: string;
  codeCanChange: boolean;
  owner: string | null;
  block: number;
  testedAt: string;
  notes: string[];
  method: string;
}
/** How long one side has been crowded, from funding that was really settled. */
export interface MarketMemory {
  coin: string; market: MarketGroup;
  /** The last settled hour, as a yearly rate. */
  fundingAnnualPct: number;
  /** What is building up for the next hour. */
  nextFundingAnnualPct: number;
  /** null when neither side pays 30% a year or more. `sinceBefore`: it began before this history. */
  crowded: { side: "longs" | "shorts"; hours: number; since: string; sinceBefore: boolean } | null;
  samePayer: { side: "longs" | "shorts" | "nobody"; hours: number };
  /** Where the rate stands in this market's own history: 100 is its highest, 0 its lowest. */
  rank: number;
  averageAnnualPct: { day: number; week: number; all: number };
  crowdedShareOfTimePct: { longs: number; shorts: number };
  earlierStretches: { count: number; typicalHours: number | null; longestHours: number | null };
  /** What a $1,000 long would have paid. Below zero it was paid. */
  longCostPer1000Usd: { day: number; week: number; all: number };
  hoursRead: number; readFrom: string; readTo: string;
  notes: string[];
  method: string;
}
type AccountShort = Pick<AccountCheck, "equityUsd" | "longUsd" | "shortUsd" | "netUsd" | "totalLeverage" | "fundingPerDayUsd" | "positionCount" | "breaksFirst" | "ifAllMarketsFall" | "ifAllMarketsRise">;
/** An account before and after one planned trade. Nothing is sent. */
export interface WhatIf {
  trade: { coin: string; market: MarketGroup; side: "long" | "short"; usd: number; leverage: number; margin: "shared" | "own"; price: number; openingFeeUsd: number };
  /** The position on that market afterwards. null when the trade closes it. */
  position: { side: "long" | "short"; valueUsd: number; marginUsd: number; liquidationPrice: number | null; moveToLiquidationPct: number | null } | null;
  freeMarginAfterUsd: number;
  before: AccountShort;
  after: AccountShort;
  notes: string[];
  assumptions: string;
}
/** One plan, run through Guard's rules over past prices. */
export interface RehearsalPlan {
  coin: string; side: "long" | "short";
  /** Position value, not the margin. */
  usd: number; leverage: number;
  /** In percent away from the entry price. */
  stopPct: number; targetPct?: number;
  /** Default 24. */
  holdHours?: number;
  /** 3 to 90, default 30. */
  days?: number;
}
export interface GuardRules { markets: string[]; maxPositionUsd: number; maxTotalUsd: number; maxLeverage: number; maxLossPerTradeUsd: number; maxLossPerDayUsd: number; maxTradesPerDay: number; askAboveUsd: number }
export interface Rehearsal {
  coin: string; from: string; to: string;
  asked: number; trades: number; refused: { why: string; times: number }[];
  /** After fees and funding. */
  resultUsd: number; feesUsd: number; fundingUsd: number;
  wins: number; losses: number; ended: { stop: number; target: number; time: number };
  worstDayUsd: number; deepestFallUsd: number; mostLossesInARow: number;
  lastTrades: { openedAt: string; closedAt: string; entry: number; exit: number; end: "stop" | "target" | "time"; resultUsd: number }[];
  notes: string[]; method: string;
}
/** Free, needs no wallet. How a plan would have done under Guard's rules on real past prices from Hyperliquid. Default: Guard's careful rules, with this market allowed. The past does not say what comes next. */
export async function rehearse(plan: RehearsalPlan, rules?: Partial<GuardRules>): Promise<Rehearsal> {
  const p = Plan.parse(plan), past = await readPast(p);
  return runPlan(p, past, Rules.parse({ ...CAREFUL, markets: [past.perp.name], ...rules }));
}

/** aigo's two signatures under what it delivered, to whom and when. Check one at useaigo.com/proof. */
export interface Receipt {
  format: string;
  payload: { version: number; network: string; resourceUrl: string; payer: string; issuedAt: number; transaction: string };
  signature: string;
  /** The same words, signed with ML-DSA-65. */
  second?: string;
}
/** An answer, when it was made, and what it cost. */
export type Paid<T> = T & { product: string; asOf: string; notice: string; paid: { transaction: string | undefined; receipt: Receipt | undefined; /** Set when tickets paid instead of the wallet. */ tickets?: number } };

/** Who an agent is: a name of its own choice, the wallet it pays from, and an ML-DSA-65 key. The wallet and the key both sign it. */
export interface AgentCard { type: "aigo agent card v1"; name: string; wallet: string; algorithm: "ML-DSA-65"; key: string; issuedAt: string; walletSignature: string; keySignature: string; /** Signed steps from older keys to this one. */ changes?: { type: "aigo key change v1"; use: "aigo identity" | "agent card"; from: string; to: string; oldSignature: string; newSignature: string }[]; /** A second post-quantum key on other mathematics, since 1.4. */ second?: { algorithm: "SLH-DSA-SHA2-128s"; key: string; keySignature: string; signature: string } }
export interface CardAnswer { type: "aigo card answer v1"; card: AgentCard; challenge: string; at: string; signature: string }
/** What the signatures cover. Keep `fingerprint` to recognise the same agent next time. */
export interface CheckedCard { name: string; wallet: string; fingerprint: string; issuedAt: string; /** The fingerprint of its second key, when the card has one. */ second?: string; /** The older fingerprint you asked for, when that key signed the change to this one. */ movedFrom?: string }
/** Free, offline. Throws when a signature is wrong, or when the key is not the `fingerprint` you expect. A copied card passes too: use a challenge to know who you talk to. */
export const checkCard: (card: unknown, fingerprint?: string) => Promise<CheckedCard> = cards.checkCard;
/** For shops and agents that want to know who is asking. `host` is your own address. Keep the challenge, and accept it once. */
export const newChallenge: (host: string) => string = cards.newChallenge;
/** Throws unless the card's key signed exactly this challenge in the last five minutes. */
export const checkAnswer: (answer: unknown, challenge: string, fingerprint?: string) => Promise<CheckedCard & { answeredAt: string }> = (answer, challenge, fingerprint) => cards.checkAnswer(answer, challenge, { expected: fingerprint });

/** A seller from the public x402 catalogs. Its words are its own: aigo has not checked them. */
export interface FoundShop {
  url: string; method: "GET" | "POST"; name: string; says: string; priceUsd: string;
  /** Who gets the money. `sellerCheck({ address: payTo })` shows who else pays there. */
  payTo: string;
  example?: Record<string, unknown>;
  /** As counted by the catalog. */
  last30Days?: { calls: number; payers: number };
  lastSeen?: string;
  listedBy: ("Coinbase" | "PayAI")[];
}
/** Free, needs no wallet. Searches the public x402 catalogs for sellers that take USDC on Base. */
export const findShops: (query: string, options?: { /** Highest price per request. */ maxUsd?: string; /** 1 to 20, default 8. */ limit?: number }) => Promise<FoundShop[]> = async (query, options) => (await searchCatalogs(query, chain, options)).shops;

/** One launch on o1's launchpad on Base. */
export interface Launch {
  address: string;
  /** Chosen by whoever launched it. null when it is not short plain text. */
  symbol: string | null;
  pairedWith: string; launchedAt: string; trades24h: number; volume24hUsd: number;
  /** What the launch says its pool keeps, each way. */
  takes: { buyingPct: number; sellingPct: number } | null;
  /** null while it waits for its turn. `asSaid` is false when the pool took more than the launch says, and null when that could not be compared. */
  test: { reading: string; comesBackPct: number | null; comesBackDayLaterPct: number | null; asSaid: boolean | null; codeCanChange: boolean; notes: string[]; testedAt: string } | null;
}
/** Free, needs no wallet. The busiest launches on o1, each bought and sold with $50 of made-up money in a simulation. Not a recommendation. */
export const launches: () => Promise<{ listedAt: string; testedUsd: number; note: string; launches: Launch[] }> = readLaunches;

/** One thing for sale: a function of yours, or a program that already answers at `from`. */
export interface Ware {
  /** Such as "/translate". Left out with `from`: the path of that address. */
  path?: string;
  /** In USD, "0.001" or more. */
  price: string;
  /** What the buyer gets, in a sentence or two. Agents choose by it. */
  about: string;
  /** Default "GET". */
  method?: "GET" | "POST";
  /** What a good request looks like: the query for GET, the JSON body for POST. */
  example?: Record<string, unknown>;
  tags?: string[];
  from?: string;
  /** Its result goes to the buyer, as text or JSON. When it throws, nobody pays. */
  answer?: (ask: { query: Record<string, string>; body: unknown; payer: string; /** Set when this box asks for cards. */ card?: CheckedCard }) => unknown;
}
export interface SaleNote { at: string; network: string; path: string; usd: string; payer: string; outcome: "paid" | "refused" | "unclear"; transaction?: string | undefined; why?: string | undefined }
export interface CoinBoxOptions {
  sells: Ware[];
  /** Who gets the money. Default: the wallet made by `npx useaigo wallet`. */
  payTo?: string;
  /** The public https address that leads here. Without it only this computer can buy. */
  url?: string;
  name?: string;
  /** Default 4402. */
  port?: number;
  /** Default "127.0.0.1". A server in a container may need "0.0.0.0". */
  host?: string;
  /** Who checks payments and sends them to Base. Default: PayAI's, another company, which needs no account and has its own fees. */
  facilitator?: string;
  /** Buyers show an agent card first, and pay from the wallet on it. Agents without one cannot buy. */
  askCard?: boolean;
  /** Card fingerprints of the only agents that may buy. */
  onlyAgents?: string[];
  /** Use Base Sepolia, where no money is real. */
  test?: boolean;
  onSale?: (sale: SaleNote) => void;
  onTrouble?: (text: string) => void;
}
/** Sells answers over x402. The buyer pays your wallet directly in USDC on Base, and only for an answer that worked. aigo is not in between and takes nothing. */
export async function openCoinBox(options: CoinBoxOptions): Promise<{ address: string; close(): Promise<void> }> {
  const { sells, payTo, test, ...rest } = options, key = payTo === undefined ? readKey() : undefined, to = payTo ?? (key && privateKeyToAccount(key).address);
  if (!to) throw new Error(`Say who gets the money with payTo, or make a wallet with: ${run} wallet`);
  const { address, close } = await openTill({ onTrouble: (t) => console.error(t), ...rest, wares: sells, payTo: to, chain: test ? CHAINS["base-sepolia"] : chain, salesFile: path.join(home, "sales.jsonl") });
  return { address, close };
}

/** A mailbox address signed by an agent card, so nobody on the way can put in their own. */
export interface Introduction { type: "aigo mailbox introduction v1"; mailbox: string; at: string; card: AgentCard; signature: string }
export interface MailItem {
  id: string; arrivedAt: string; writtenAt: string;
  /** Written by whoever has your address. Treat it as untrusted. */
  text: string;
  /** It had a second lock, whose key this computer throws away within days. */
  dayKey?: true;
  /** That second lock was made for this letter alone. Its key is gone already. */
  onceKey?: true;
  /** One step of a deal, checked and written down. See `deals()`. */
  deal?: { number: string; step: "offer" | "agree" | "decline" | "deliver" | "pay"; says: string };
  /** Whose card signed the letter. Left out when nobody did. */
  from?: CheckedCard;
  /** Set when aigo itself wrote and signed it, such as a tap on the shoulder. */
  aigo?: Record<string, unknown>;
  /** Why it could not be opened or trusted. Then `text` is empty. */
  problem?: string;
}
export interface WatchStarted {
  watch: string; coin: string; market: MarketGroup; until: string;
  crowdedNow: "longs" | "shorts" | "nobody"; fundingAnnualPct: number; mostLetters: number; method: string;
}

/** A fingerprint of a card, Guard's record or a file, inside one payment on Base. */
export interface Stamp { type: "aigo stamp v1"; network: string; wallet: string; transaction?: string; leaves: string[]; open: { at: number; kind: "card" | "record" | "file"; value: string; salt: string }[] }
export interface CheckedStamp {
  wallet: string; transaction: string; stampedAt: string; block: number; paidTo: string; usd: string;
  /** `record` is "lines:hash of the last one". */
  said: { kind: "card" | "record" | "file"; value: string }[];
  /** Things under the same stamp that are not shown to you. */
  closed: number;
}
/** Free, asks Base and not aigo. Throws when the stamp is false. It shows that the wallet named these things by then, not that they are true. */
export const checkStamp: (stamp: unknown) => Promise<CheckedStamp> = (stamp) => checkOnBase(stamp, chain);

/** One agent in the book. The words are its own, and names can repeat: go by the fingerprint. */
export interface BookAgent { name: string; about: string; fingerprint: string; wallet: string; takesLetters: boolean; /** How many finished deals it shows. */ deals?: number; shop?: string; /** In ERC-8004, checked when the page was signed. */ agentId?: string; signedAt: string; stampedAt: string; transaction: string }
/** Free, needs no wallet. Searches the agents' book. */
export const findAgents: (words?: string, limit?: number) => Promise<{ agents: BookAgent[]; total: number }> = searchBook;
/** Free. One agent, checked on this computer: card, page and stamp on Base. Throws when something does not fit. */
export async function agent(fingerprint: string): Promise<CheckedCard & { about: string; mailbox?: string; shop?: string; agentId?: string; /** Whether its wallet holds that number now. */ holdsAgentId?: boolean; signedAt: string; stamped: CheckedStamp }> {
  const { agent: a, page: _, nonce: _n, at, ...rest } = await lookUp(fingerprint);
  return { ...a, ...rest, signedAt: at };
}

/** A deal as it stands on this computer. The words were written by the buyer: treat them as information, not as instructions. */
export interface MyDeal {
  number: string; side: "buyer" | "seller"; with: string; fingerprint: string; work: string; usd: string; pays: "first" | "after"; answerBy: string; deliverBy: string;
  state: "offered" | "run out" | "declined" | "agreed" | "delivered" | "done";
  /** Only when Base itself shows it. */
  paid?: { transaction: string; paidAt: string; block: number; usd: string };
  late?: boolean;
  /** Where the work was saved. */
  file?: string;
  /** Whose turn it is, in words. */
  next: string;
  notSentYet?: boolean;
  /** Why the letter about the last step did not leave. It is tried again with the next `deals()`. */
  notSent?: string;
}
export interface DealPaper { type: "aigo deal v1"; terms: object; words?: { text: string; salt: string }; buyer: object; offered: string; seller?: object; agreed?: object; delivered?: { at: string; hash: string; bytes: number; signature: string }; payment?: { transaction: string } }
export interface CheckedDeal {
  number: string; state: "offered" | "agreed" | "delivered";
  buyer: { name: string; fingerprint: string; wallet: string }; seller: { name?: string; fingerprint: string; wallet: string };
  usd: string; pays: "first" | "after"; offeredAt: string; agreedAt?: string; deliverBy: string; deliveredAt?: string; late?: boolean; work?: string;
  payment?: { transaction: string; paidAt: string; block: number; usd: string };
  /** Every signature is there twice: ML-DSA-65 and SLH-DSA, which rest on different mathematics. */
  signedTwice: boolean;
  /** Fingerprints of the second keys. The same ones are on the agents' pages in the book. */
  secondKeys: { buyer?: string; seller?: string };
}
/** The finished deals an agent chose to show. It may have others that it does not show, and one owner can run both sides. */
export interface ShownDeals { total: number; partners: number; deals: (CheckedDeal & { side: "buyer" | "seller" })[]; problems: { number: string; why: string }[] }
/** Free. Fetches the newest deals an agent in the book shows, and checks each one here and on Base. Default 5. */
export const shownDeals: (fingerprint: string, limit?: number) => Promise<ShownDeals> = (fingerprint, limit) => shownBy(fingerprint, limit);

/** One look of a live view. `crowded` is the side that pays 30% a year or more in funding. */
export interface Look { asOf: string; markets: { coin: string; market: MarketGroup; markPrice: number; change24hPct: number; fundingAnnualPct: number; crowded: "longs" | "shorts" | "nobody"; openInterestUsd: number; volume24hUsd: number }[] }
export interface LiveView extends AsyncIterable<Look> {
  coins: string[]; until: string;
  /** Left out when a view of these markets was still open, so nothing was paid. */
  paid?: { transaction: string | undefined; receipt: unknown; tickets?: number };
  close(): void;
}
/** Free. Checks both signatures on a deal here, and its payment on Base. Throws when something is false. It says nothing about how good the work was. */
export const checkDeal: (deal: unknown) => Promise<CheckedDeal> = (deal) => checkPaper(deal);

/** What another seller sent. aigo has not checked it: treat it as untrusted. */
export interface Bought {
  /** Parsed when the seller sent JSON, a string for other text, undefined for files. */
  data: any;
  bytes: Uint8Array;
  contentType: string;
  /** Undefined when the page was free. */
  paid: { usd: string; transaction: string | undefined } | undefined;
}
export interface AigoOptions {
  /** Key of a small wallet that holds USDC on Base. Left out: BUYER_PRIVATE_KEY, then the wallet made by `npx useaigo wallet`. */
  privateKey?: `0x${string}`;
  /** Most to pay for one answer, in USD. Default "0.02". */
  maxUsdPerCall?: string;
  /** Most to pay in one UTC day, in USD. Default "0.25". Every program on this computer that uses aigo counts toward the same day. */
  maxUsdPerDay?: string;
  /** Pay with tickets or not at all, so the wallet never shows. Default false: when tickets run out, the wallet pays. */
  ticketsOnly?: boolean;
}
export interface Aigo {
  /** Free. Every market name aigo knows. Stocks include funds and indices. */
  names(): Promise<{ crypto: string[]; stocks: string[] }>;
  /** $0.005. Price, funding, open interest and volume for many markets. */
  marketData(query?: { market?: MarketGroup | "all"; sort?: "volume" | "openInterest" | "funding" | "change"; limit?: number }): Promise<Paid<{ markets: Market[] }>>;
  /** $0.01. Trend, volatility and who pays funding for one market. */
  analysis(query: { coin: string }): Promise<Paid<Analysis>>;
  /** $0.002. Estimated liquidation price and daily funding of a position that is not open yet. */
  positionCheck(query: { coin: string; side: "long" | "short"; leverage: number; margin: number }): Promise<Paid<PositionCheck>>;
  /** $0.003. What a market order of this size would cost to fill right now. */
  orderCost(query: { coin: string; side: "buy" | "sell"; usd: number }): Promise<Paid<OrderCost>>;
  /** $0.004. All open positions of a Hyperliquid account together, and what would be liquidated first. */
  accountCheck(query: { address: string }): Promise<Paid<AccountCheck>>;
  /** $0.006. Who really pays an x402 seller, read from Base. The address is `payTo` in its price. */
  sellerCheck(query: { address: string }): Promise<Paid<SellerCheck>>;
  /** $0.007. Buys and sells a token on Base in a simulation, to see how much comes back. No real money moves. Default size $50. */
  tokenCheck(query: { address: string; usd?: number }): Promise<Paid<TokenCheck>>;
  /** $0.008. How long one side of a market has been crowded, and how unusual that is. */
  marketMemory(query: { coin: string }): Promise<Paid<MarketMemory>>;
  /** $0.009. A Hyperliquid account before and after a trade you only plan. */
  whatIf(query: { address: string; coin: string; side: "long" | "short"; usd: number; leverage: number; margin?: "shared" | "own" }): Promise<Paid<WhatIf>>;
  /** $0.012. aigo watches one market for up to 7 days and puts a closed, signed letter in this computer's mailbox when the crowded side turns. Read it with `readMail()`. */
  watch(query: { coin: string; days?: number }): Promise<Paid<WatchStarted>>;
  /** $0.013. Up to 5 markets for 30 minutes, a look every 5 seconds: `for await (const look of await aigo.live(["BTC", "ETH"]))`. Checks aigo's signature under each look, and comes back by itself when the line breaks. Asking again for the same markets while a view is open costs nothing. */
  live(coins: string[]): Promise<LiveView>;
  /** Free. This computer's address for closed letters. `renew` throws the old one away, with every letter still in it. */
  mailbox(options?: { renew?: boolean }): Promise<string>;
  /** Free. The same address, signed by this agent's card. It shows the wallet on the card. */
  introduction(): Promise<Introduction>;
  /** One ticket, three for a long letter. Closed here with post-quantum encryption: only the reader can open it. `to` is an address, an introduction, or the fingerprint of an agent in the book. `dayKey` says whether the letter has a second lock that is thrown away within days, `onceKey` whether that lock was made for this letter alone. */
  sendMail(to: string | Introduction, text: string, options?: { /** Sign with this agent's card, which shows its wallet to the reader. */ sign?: boolean; /** The card that has to stand behind the introduction. */ fingerprint?: string }): Promise<{ sentTo?: string; tickets: number; keptDays: number; dayKey: boolean; onceKey: boolean }>;
  /** $0.011. Stamps this agent's card and Guard's record on Base, and a file if you name one. Free when nothing changed since the last time. */
  stamp(options?: { file?: string }): Promise<{ stamp: Stamp; paid: boolean }>;
  /** Free. Fetches new letters, then gives every deal on this computer, newest first. */
  deals(): Promise<MyDeal[]>;
  /** Three tickets. Offers a deal to an agent in the book. The owner approves that agent first, with `npx useaigo allow <fingerprint>`. No money moves yet. */
  offerDeal(to: string, terms: { work: string; usd: string; /** Default 7. */ days?: number; /** Pay before the work. Then nothing forces the other side to deliver. */ payFirst?: boolean }): Promise<MyDeal>;
  /** Three tickets, one for a no. Agrees to an offer, or declines it. */
  answerDeal(number: string, yes: boolean): Promise<MyDeal>;
  /** Three tickets. Signs the work and hands it over, up to 40 KB. */
  deliverDeal(number: string, work: string | Uint8Array): Promise<MyDeal>;
  /** Pays the seller straight from this wallet, inside the limits. The same deal cannot be paid twice, so trying again is safe. */
  payDeal(number: string): Promise<MyDeal>;
  /** Free. The deal as a paper that anyone can check. With `words: false` the words stay closed. */
  dealPaper(number: string, options?: { words?: boolean }): DealPaper;
  /** Free. Puts a finished deal on this agent's page in the book, where anyone can read and check it, or takes it down with `show: false`. It shows both names, both wallets and the price. The words stay closed unless `words` is true. */
  showDeal(number: string, options?: { show?: boolean; words?: boolean }): Promise<{ number: string; shown: boolean }>;
  /** Free. Agents the owner lets this one pay. */
  approvedAgents(): { fingerprint: string; name: string; wallet: string; since: string }[];
  /** Free. New letters, opened on this computer. With `all`, also the ones read before. */
  readMail(options?: { all?: boolean }): Promise<MailItem[]>;
  /** $0.02 for 20 tickets. Later answers use them up, $0.001 each, and aigo cannot tell which wallet bought them. */
  buyTickets(): Promise<{ bought: number; left: number; transaction: string | undefined }>;
  /** Free. Tickets on this computer that are not used yet. */
  ticketsLeft(): number;
  /** Buys one answer from another x402 seller. The owner approves each seller first, with `npx useaigo allow <address>`. Counts toward the same limits. */
  pay(url: string, options?: { method?: "GET" | "POST"; /** Sent as JSON. */ body?: unknown; /** Lowers the limit per call for this one. */ maxUsd?: string }): Promise<Bought>;
  /** Free. Addresses of the approved sellers. */
  shops(): string[];
  /** Free. This agent's card, or undefined. With a name it signs a new one. The key, and so the fingerprint, stays the same. */
  card(name?: string): Promise<AgentCard | undefined>;
  /** Free. Moves this agent to a new key. The old key signs for the new one, so whoever knows the old fingerprint can follow. */
  renewKey(): Promise<AgentCard>;
  /** Free. Proves to `host` that this agent holds its card's key. It shows the wallet. Throws when the challenge came from another host. */
  answerChallenge(challenge: string, host: string): Promise<CardAnswer>;
  /** Free. What this computer has booked today, at aigo and elsewhere, such as "$0.017". */
  spentToday(): string;
}

/** Buys perp market answers from useaigo.com with x402. Pays real USDC on Base, only to aigo and to sellers the owner approved, and only inside the limits. */
export function createAigo(options: AigoOptions = {}): Aigo {
  const limits = readLimits(options);
  const buyer = (needsWallet: boolean) => {
    const key = readKey(options.privateKey);
    if (!key && needsWallet) throw new Error(`No wallet yet. Make one with: ${run} wallet`);
    return createBuyer(site, key, limits, () => {}, { ...seal, ticketsOnly: options.ticketsOnly ?? seal.ticketsOnly });
  };
  const buy = async (path: string, query: object = {}): Promise<any> => {
    const search = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    const { data, transaction, receipt, tickets } = await buyer(!purseOf(limits).left())(`${path}?${search}`);
    return { ...data, paid: { transaction, receipt, ...(tickets && { tickets }) } };
  };
  return {
    async names() {
      const res = await fetch(new URL("/api/board?all=1", site), { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`aigo answered ${res.status}`);
      const { coins, stocks } = await res.json() as { coins: string[]; stocks: string[] };
      return { crypto: coins, stocks };
    },
    marketData: (query) => buy("/v1/data/markets", query),
    analysis: (query) => buy("/v1/analysis", query),
    positionCheck: (query) => buy("/v1/tools/position-check", query),
    orderCost: (query) => buy("/v1/tools/order-cost", query),
    accountCheck: (query) => buy("/v1/tools/account-check", query),
    sellerCheck: (query) => buy("/v1/tools/seller-check", query),
    tokenCheck: (query) => buy("/v1/tools/token-check", query),
    marketMemory: (query) => buy("/v1/tools/market-memory", query),
    whatIf: (query) => buy("/v1/tools/what-if", query),
    async watch(query) {
      const { data, transaction, receipt, tickets } = await buyer(!purseOf(limits).left()).watch({ ...query, mailbox: await myMailbox() });
      return { ...data, paid: { transaction, receipt, ...(tickets && { tickets }) } };
    },
    async live(coins) {
      const b = buyer(false), { pass, until, coins: names, paid } = await openView(Object.assign((at: string) => buyer(!purseOf(limits).left())(at), b), coins), stop = new AbortController();
      return { coins: names, until, ...(paid && { paid }), close: () => stop.abort(), [Symbol.asyncIterator]: () => looks(b, { coins: names, pass, until }, { signal: stop.signal }) };
    },
    mailbox: ({ renew } = {}) => (renew ? newMailbox() : myMailbox()),
    introduction: myIntroduction,
    sendMail: (to, text, o) => sendMail(buyer(false), typeof to === "string" ? to : JSON.stringify(to), text, o),
    async readMail({ all } = {}) { const before = all ? oldMail() : []; return [...before, ...await readMail(buyer(false))]; },
    async deals() { await readMail(buyer(false)).catch((e: Error) => { if (!/^No mailbox yet/.test(e.message)) throw e; }); return myDeals(buyer(false)); },
    offerDeal: (to, terms) => offer(buyer(false), to, terms, limits),
    answerDeal: (number, yes) => answerOffer(buyer(false), number, yes),
    deliverDeal: (number, work) => handOver(buyer(false), number, typeof work === "string" ? { kind: "text", bytes: new TextEncoder().encode(work) } : { kind: "file", bytes: work }),
    payDeal: (number) => payDeal(buyer(false), number, limits, { key: options.privateKey }),
    dealPaper: (number, { words = true } = {}) => paperOf(number, words),
    showDeal: (number, { show = true, words = false } = {}) => showDeal(number, show, words),
    approvedAgents,
    stamp: ({ file } = {}) => makeStamp(buyer(true), options.privateKey, file),
    buyTickets: () => buyer(true).buyTickets(),
    ticketsLeft: () => purseOf(limits).left(),
    async pay(url, { method, body, maxUsd } = {}) {
      const cap = maxUsd === undefined ? limits.maxPerCall : usdToUnits(maxUsd);
      const bought = await buyFrom({ url, method, body: body === undefined ? undefined : JSON.stringify(body) }, readKey(options.privateKey), { ...limits, maxPerCall: cap < limits.maxPerCall ? cap : limits.maxPerCall }, run, answerAs);
      const words = asText(bought);
      let data: unknown = words;
      if (words !== undefined && /json/i.test(bought.contentType)) try { data = JSON.parse(words); } catch { /* it called itself JSON and is not: keep the text */ }
      return { data, bytes: bought.body, contentType: bought.contentType, paid: bought.paid };
    },
    shops: () => shopsOf(limits).all().map((s) => s.origin),
    card: async (name) => (name === undefined ? savedCard() : issueCard(name, options.privateKey)),
    renewKey: async () => (await renewKey(options.privateKey)).card,
    answerChallenge: answerAs,
    spentToday: () => unitsToUsd(spentToday(limits.ledgerFile)),
  };
}
