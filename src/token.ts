// Buys and sells a token on Base inside a simulation that no block ever keeps, to see if the money comes back out.
// Runs on the server and in the browser. Nothing is signed, sent or paid.
import { concatHex, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, hexToString, keccak256, parseAbi, parseAbiParameters } from "viem/utils";
import { round } from "./analysis.ts";
import { TRANSFER, word, type Chain } from "./network.ts";

type Hex = `0x${string}`;
type Key = readonly [Hex, Hex, number, number, Hex];
type Ask = <T>(method: string, params: unknown[], urls?: readonly string[]) => Promise<T>;
const WETH = "0x4200000000000000000000000000000000000006", VIRTUAL = "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b", ETH = `0x${"0".repeat(40)}` as Hex;
const V3 = { factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", router: "0x2626664c2603336E57B271c5C0b26F421741e481" } as const;
const V2 = { factory: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", router: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24" } as const;
const AERO = { factory: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da", router: "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43" } as const;
/** Aerodrome has opened its concentrated exchange more than once, each time with new addresses. */
const SLIPS = [
  { venue: "Aerodrome Slipstream", factory: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A", router: "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5" },
  { venue: "Aerodrome Slipstream", factory: "0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a", router: "0xcbBb8035cAc7D4B3Ca7aBb74cF7BdF900215Ce0D" },
  { venue: "Aerodrome Slipstream", factory: "0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef", router: "0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F" },
  { venue: "Aero", factory: "0x9cb220581b91b0c83223012fe69688b92ad07a76", router: "0x9ee35bf1bd69a03c6f0393582030fce8bb93d418" },
] as const;
const CAKE = { factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865", router: "0x1b81D678ffb9C0263b24A97847620C99d213eB14" } as const;
const V4 = { manager: "0x498581fF718922c3f8e6A244956aF099B2652b2b", router: "0x6fF5693b99212Da76ad316178A184AB56D299b43", view: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71", permit: "0x000000000022D473030F116dDEE9F6B43aC78BA3" } as const;
/** Initialize(id, currency0, currency1, fee, tickSpacing, hooks, sqrtPriceX96, tick), which every Uniswap v4 pool logs once. */
const OPENED = "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438";
/** Where upgradeable contracts keep the address of their real code (EIP-1967), and the beacon that some use instead. */
const CODE_SLOTS = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50"];
const SPAN = 50_000, YOUNG_DAYS = 6;
const FAR = 2n ** 47n, MOST = 2n ** 159n;

const abi = parseAbi([
  "function symbol() view returns (string)", "function decimals() view returns (uint8)", "function owner() view returns (address)", "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256)", "function deposit() payable", "function slot0() view returns (uint160,int24)",
  "function getPair(address,address) view returns (address)", "function getPool(address,address,uint24) view returns (address)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)",
  "function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)",
  "function getLiquidity(bytes32) view returns (uint128)", "function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)", "function execute(bytes,bytes[],uint256) payable",
]);
const aero = parseAbi(["function getPool(address,address,bool) view returns (address)", "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,(address,address,bool,address)[],address,uint256)"]);
const slip = parseAbi(["function getPool(address,address,int24) view returns (address)", "function exactInputSingle((address,address,int24,address,uint256,uint256,uint256,uint160)) payable returns (uint256)"]);
const cake = parseAbi(["function exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160)) payable returns (uint256)"]);
const permit = parseAbi(["function approve(address,address,uint160,uint48)"]);
const KEY = parseAbiParameters("(address,address,uint24,int24,address)"), SWAP = parseAbiParameters("((address,address,uint24,int24,address),bool,uint128,uint128,bytes)");

interface Call { from?: string; to: string; data?: Hex; value?: Hex; gasPrice?: Hex }
interface Result { status: Hex; returnData: Hex; logs?: { address: string; topics: string[]; data: string }[]; error?: { message: string } }
interface Money {
  address: Hex; name: string; decimals: number; usd: number;
  /** For a coin that has to be bought first: how, and how much of it the test then holds. */
  first?: Call[]; amount?: bigint;
}
interface Route {
  venue: string; pay: Money; pool: Hex;
  /** Everything needed to swap `amount` of `from`, approvals included. */
  swap(me: Hex, from: Hex, to: Hex, amount: bigint): Call[];
}
const hex = (n: number | bigint): Hex => `0x${n.toString(16)}`;
const low = (s: string) => s.toLowerCase();
const addressOf = (topic: string) => `0x${topic.slice(26)}` as Hex;
const same = (a: string, b: string) => low(a) === low(b);
const approve = (token: Hex, who: Hex): Call => ({ to: token, data: encodeFunctionData({ abi, functionName: "approve", args: [who, MOST] }) });

export interface TokenTest {
  address: string; symbol: string | null; usd: number;
  /** Up to three pools, the best result first. */
  tries: Try[];
  /** Every pool found, and roughly how much money the fullest one holds. */
  pools: number; fullestUsd: number;
  /** Coins its other pools are paired with that the check could not get hold of. */
  outOfReach: string[];
  bornAt: number; changeable: boolean; owner: string | null; block: number; at: number;
}
export interface Try { pool: string;  venue: string; against: string; bought: boolean; /** Part of the money that comes back, or null when the sale fails. */ now: number | null; dayLater: number | null; /** Part of the tokens the token itself keeps on the way. */ keepsBuying: number; keepsSelling: number }
export class NotAToken extends Error {}
export interface TokenOptions { chain: Chain; usd?: number; fetch?: typeof fetch; wait?: (ms: number) => Promise<unknown>; onStep?: (text: string) => void }

export async function testToken(o: TokenOptions, address: string): Promise<TokenTest> {
  const token = low(address) as Hex, usd = o.usd ?? 50, { simRpcs, usdc } = o.chain;
  if (!simRpcs.length) throw new Error(`The token check does not run on ${o.chain.name}`);
  if ([WETH, low(usdc), VIRTUAL].includes(token)) throw new NotAToken("This is money the check itself pays with, so there is nothing to test");
  const ask = async <T>(method: string, params: unknown[], urls: readonly string[] = simRpcs): Promise<T> => {
    for (let go = 1; ; go++) {
      try {
        const res = await (o.fetch ?? fetch)(urls[(go - 1) % urls.length]!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(12_000) });
        const body = await res.json() as { result?: T; error?: { message: string } };
        if (body.error || body.result == null) throw new Error(`Base node: ${body.error?.message ?? res.status}`);
        return body.result;
      } catch (e) { if (go === 6) throw e; await (o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(250 * go); }
    }
  };
  // A little behind the newest block, so every node already has it and all steps see the same prices.
  const block = Number(await ask<string>("eth_blockNumber", [])) - 3;
  // A new address each time, so a token cannot know the tester by name.
  const me = hex(crypto.getRandomValues(new Uint8Array(20)).reduce((n, b) => (n << 8n) | BigInt(b), 1n) & ((1n << 160n) - 1n)).slice(2).padStart(40, "0").replace(/^/, "0x") as Hex;
  const simulate = async (blocks: { calls: Call[]; blockOverrides?: object }[]) => (await ask<{ calls: Result[] }[]>("eth_simulateV1", [{ traceTransfers: true, blockStateCalls: blocks.map((b, i) => ({ ...b, ...(i === 0 && { stateOverrides: { [me]: { balance: hex(10n ** 24n) } } }), calls: b.calls.map((c) => ({ from: me, gasPrice: hex(20_000_000), ...c })) })) }, hex(block)])).map((b) => b.calls);

  o.onStep?.("Looking for its pools");
  const facts: Call[] = (["symbol", "decimals", "owner"] as const).map((functionName) => ({ to: token, data: encodeFunctionData({ abi, functionName }) }));
  const prices: Call[] = ["0xd0b53D9277642d899DF5C87A3966A349A798F224", "0x9c087Eb773291e50CF6c6a90ef0F4500e349B903"].map((to) => ({ to, data: encodeFunctionData({ abi, functionName: "slot0" }) }));
  const quotes = [WETH, usdc, VIRTUAL] as Hex[];
  const spotsOf = (token: Hex) => quotes.flatMap((q, money) => same(q, token) ? [] : [
    { money, venue: "Uniswap v2", kind: "v2" as const, n: 0, router: V2.router, call: { to: V2.factory, data: encodeFunctionData({ abi, functionName: "getPair", args: [token, q] }) } },
    ...[100, 500, 3000, 10_000].map((n) => ({ money, venue: "Uniswap v3", kind: "v3" as const, n, router: V3.router, call: { to: V3.factory, data: encodeFunctionData({ abi, functionName: "getPool", args: [token, q, n] }) } })),
    ...[0, 1].map((n) => ({ money, venue: "Aerodrome", kind: "aero" as const, n, router: AERO.router, call: { to: AERO.factory, data: encodeFunctionData({ abi: aero, functionName: "getPool", args: [token, q, n === 1] }) } })),
    ...[100, 500, 2500, 10_000].map((n) => ({ money, venue: "PancakeSwap v3", kind: "cake" as const, n, router: CAKE.router, call: { to: CAKE.factory, data: encodeFunctionData({ abi, functionName: "getPool", args: [token, q, n] }) } })),
    ...SLIPS.flatMap(({ venue, factory, router }) => [1, 10, 50, 100, 200, 250, 2000].map((n) => ({ money, venue, kind: "slip" as const, n, router, call: { to: factory, data: encodeFunctionData({ abi: slip, functionName: "getPool", args: [token, q, n] }) } }))),
  ]);
  const spots = spotsOf(token);
  const [now, code, slots, [first]] = await Promise.all([
    ask<{ timestamp: string }>("eth_getBlockByNumber", [hex(block), false]),
    ask<string>("eth_getCode", [token, hex(block)]),
    Promise.all(CODE_SLOTS.map((s) => ask<string>("eth_getStorageAt", [token, s, hex(block)]))),
    simulate([{ calls: [...facts, ...prices, ...spots.map((s) => s.call)] }]),
  ]);
  const clock = Number(now.timestamp);
  if (code.length <= 2) throw new NotAToken("There is no contract at this address on Base");
  const ok = (r: Result | undefined) => r?.status === "0x1" && r.returnData.length > 2;
  if (!ok(first![1])) throw new NotAToken("This contract is not a token");
  const addressIn = (r: Result | undefined) => (ok(r) && !/^0x0*$/.test(r!.returnData) ? `0x${r!.returnData.slice(26, 66)}` as Hex : undefined);
  const root = (r: Result | undefined) => Number(BigInt(r!.returnData.slice(0, 66))) / 2 ** 96;
  // WETH/USDC gives USDC units for each wei. VIRTUAL/WETH gives wei for each unit of VIRTUAL.
  const ethUsd = root(first![3]) ** 2 * 1e12, moneys: Money[] = [{ address: WETH, name: "ETH", decimals: 18, usd: ethUsd }, { address: usdc, name: "USDC", decimals: 6, usd: 1 }, { address: VIRTUAL, name: "VIRTUAL", decimals: 18, usd: root(first![4]) ** 2 * ethUsd }];

  const routesIn = (spots: ReturnType<typeof spotsOf>, results: Result[]) => spots.flatMap((s, i): Route[] => {
    const pool = addressIn(results[i]);
    if (!pool) return [];
    return [{ venue: s.venue, pay: moneys[s.money]!, pool, swap(who, from, to, amount) {
      const data = s.kind === "v2" ? encodeFunctionData({ abi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [amount, 0n, [from, to], who, FAR] })
        : s.kind === "v3" ? encodeFunctionData({ abi, functionName: "exactInputSingle", args: [[from, to, s.n, who, amount, 0n, 0n]] })
        : s.kind === "aero" ? encodeFunctionData({ abi: aero, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens", args: [amount, 0n, [[from, to, s.n === 1, AERO.factory]], who, FAR] })
        : encodeFunctionData({ abi: s.kind === "cake" ? cake : slip, functionName: "exactInputSingle", args: [[from, to, s.n, who, FAR, amount, 0n, 0n]] });
      return [approve(from, s.router), { to: s.router, data }];
    } }];
  });
  const routes = routesIn(spots, first!.slice(facts.length + prices.length));
  // Uniswap v4 has no list of pools by token. Launchers open one together with the token, so its first blocks are read, and the plain pools are asked for by name.
  o.onStep?.("Looking for the day it was made");
  const born = await birth(ask, o.chain.pastRpcs, token, block);
  const coins = [ETH, WETH, low(usdc), VIRTUAL], moneyOf = (a: string) => [0, 0, 1, 2][coins.indexOf(low(a))];
  const search = async (token: Hex, from: number, to: number, urls: readonly string[]) => (await Promise.all([[null, word(token)], [word(token), null]].map(([x, y]) => ask<{ topics: string[]; data: Hex }[]>("eth_getLogs", [{ address: V4.manager, fromBlock: hex(from), toBlock: hex(to), topics: [OPENED, null, x, y] }], urls)))).flat();
  // A young token's whole life can be searched. For an older one the nodes only give its first blocks.
  const young = clock * 1000 - born.at < YOUNG_DAYS * 86_400_000, spans = young ? Math.ceil((block - born.block + 1) / SPAN) : 1;
  const logs = young
    ? (await Promise.all(Array.from({ length: spans }, (_, i) => search(token, born.block + i * SPAN, Math.min(block, born.block + (i + 1) * SPAN - 1), [o.chain.logsRpc])))).flat()
    : await search(token, born.block, born.block + 99, o.chain.nearLogs);
  const keysIn = (token: Hex, logs: { topics: string[]; data: Hex }[]) => logs.map((l): { key: Key; other: Hex } => {
    const pair = [addressOf(l.topics[2]!), addressOf(l.topics[3]!)] as const, [fee, spacing, hooks] = decodeAbiParameters(parseAbiParameters("uint24,int24,address,uint160,int24"), l.data);
    return { key: [pair[0], pair[1], fee, spacing, hooks], other: low(same(pair[0], token) ? pair[1] : pair[0]) as Hex };
  });
  const plain = (token: Hex) => ([[ETH, 0], [low(usdc) as Hex, 1]] as const).flatMap(([coin]) => ([[500, 10], [3000, 60], [10_000, 200]] as const).map(([fee, spacing]): { key: Key; other: Hex } => ({ key: coin < token ? [coin, token, fee, spacing, ETH] : [token, coin, fee, spacing, ETH], other: coin })));
  const v4Route = (key: Key, pay: Money): Route => ({ venue: "Uniswap v4", pay, pool: keccak256(encodeAbiParameters(KEY, [key])), swap(_who, from, to, amount) {
    const run = concatHex(["0x06", "0x0c", "0x0f"]), params = [encodeAbiParameters(SWAP, [[key, same(from, key[0]), amount, 0n, "0x"]]), encodeAbiParameters(parseAbiParameters("address,uint256"), [from, MOST]), encodeAbiParameters(parseAbiParameters("address,uint256"), [to, 0n])];
    const go: Call = { to: V4.router, data: encodeFunctionData({ abi, functionName: "execute", args: ["0x10", [encodeAbiParameters(parseAbiParameters("bytes,bytes[]"), [run, params])], FAR] }), ...(same(from, ETH) && { value: hex(amount) }) };
    return same(from, ETH) ? [go] : [approve(from, V4.permit), { to: V4.permit, data: encodeFunctionData({ abi: permit, functionName: "approve", args: [from, V4.router, MOST, Number(FAR)] }) }, go];
  } });
  const known = (token: Hex, found: { key: Key; other: Hex }[]) => {
    const all = [...found, ...plain(token)];
    return all.filter((v, i) => moneyOf(v.other) !== undefined && all.findIndex((w) => low(String(w.key)) === low(String(v.key))) === i).map(({ key, other }) => ({ key, route: v4Route(key, same(other, ETH) ? { ...moneys[0]!, address: ETH } : moneys[moneyOf(other)!]!) }));
  };
  /** Roughly how much money each pool holds. */
  const weigh = async (token: Hex, routes: Route[], v4: { key: Key; route: Route }[]) => {
    const held = (await simulate([{ calls: [
      ...routes.map((r) => ({ to: r.pay.address, data: encodeFunctionData({ abi, functionName: "balanceOf", args: [r.pool] }) })),
      ...v4.flatMap(({ route }) => (["getLiquidity", "getSlot0"] as const).map((functionName) => ({ to: V4.view, data: encodeFunctionData({ abi, functionName, args: [route.pool] }) }))),
    ] }]))[0]!;
    const worth = new Map<Route, number>(routes.map((r, i) => [r, ok(held[i]) ? Number(BigInt(held[i]!.returnData)) / 10 ** r.pay.decimals * r.pay.usd : 0]));
    let opened = 0;
    v4.forEach(({ key, route: r }, i) => {
      const at = routes.length + i * 2, depth = ok(held[at]) ? Number(BigInt(held[at]!.returnData)) : 0, sqrt = ok(held[at + 1]) ? root(held[at + 1]) : 0;
      if (!sqrt) return;
      opened++;
      // What the money side would hold if the depth at today's price went on forever.
      worth.set(r, (same(key[0], token) ? depth * sqrt : depth / sqrt) / 10 ** r.pay.decimals * r.pay.usd);
    });
    return { worth, opened };
  };
  // The tester starts with made-up ETH. It is wrapped or swapped first when the pool wants something else.
  const fund = (pay: Money): Call[] => pay.first ?? (same(pay.address, ETH) ? [] : [{ to: WETH, value: hex(10n ** 20n), data: encodeFunctionData({ abi, functionName: "deposit" }) },
    ...(same(pay.address, WETH) ? [] : [approve(WETH, V3.router), { to: V3.router, data: encodeFunctionData({ abi, functionName: "exactInputSingle", args: [[WETH, pay.address, pay.name === "USDC" ? 500 : 3000, me, BigInt(Math.round(usd / ethUsd * 1.5e6)) * 10n ** 12n, 0n, 0n]] }) }])]);
  const spend = (pay: Money) => pay.amount ?? BigInt(Math.round(usd / pay.usd * 1e6)) * 10n ** BigInt(pay.decimals) / 1_000_000n;
  const balanceOf = (token: Hex): Call => ({ to: token, data: encodeFunctionData({ abi, functionName: "balanceOf", args: [me] }) });

  /** Launch pools can be paired with a stock or another token. The test buys that coin first, in the fullest pool it finds, like a person would. */
  const reach = async (coin: Hex): Promise<Money | string> => {
    const spots = spotsOf(coin), [seen] = await simulate([{ calls: [facts[0]!, ...spots.map((s) => s.call)].map((c, i) => i ? c : { ...c, to: coin }) }]), name = nameIn(seen![0]) ?? "another token", routes = routesIn(spots, seen!.slice(1));
    const best = async (keys: { key: Key; other: Hex }[]) => [...(await weigh(coin, routes, known(coin, keys))).worth].filter(([, value]) => value >= usd * 2).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => r);
    let ways = await best([]);
    if (!ways.length) { const start = await birth(ask, o.chain.pastRpcs, coin, block); ways = await best(keysIn(coin, await search(coin, start.block, start.block + 99, o.chain.nearLogs))); }
    for (const r of ways) {
      const calls = [...fund(r.pay), ...r.swap(me, r.pay.address, coin, spend(r.pay))], [done] = await simulate([{ calls: [...calls, balanceOf(coin)] }]), got = ok(done!.at(-1)) ? BigInt(done!.at(-1)!.returnData) : 0n;
      if (got && done!.every((c) => c.status === "0x1")) return { address: coin, name, decimals: 0, usd: usd / Number(got), first: calls, amount: got };
    }
    return name;
  };
  const found = keysIn(token, logs), v4 = known(token, found), outOfReach: string[] = [];
  const odd = [...new Set(found.map((f) => f.other).filter((c) => moneyOf(c) === undefined))].slice(0, 2);
  if (odd.length) o.onStep?.("Finding the coin its pool is paired with");
  for (const [i, m] of (await Promise.all(odd.map(reach))).entries()) {
    if (typeof m === "string") outOfReach.push(m);
    else v4.push(...found.filter((f) => f.other === odd[i]).map(({ key }) => ({ key, route: v4Route(key, m) })));
  }

  // The fullest pools first.
  const { worth, opened } = await weigh(token, routes, v4);
  // An empty one is tried too: a launch pool can hold only tokens, and shows no money at its first price.
  const full = [...worth].filter(([, value]) => value >= usd * 2), best = (full.length ? full : [...worth]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r]) => r);

  o.onStep?.("Buying and selling it, without real money");
  const tries = await Promise.all(best.map(async (r): Promise<Try> => {
    const { pay } = r, amount = spend(pay), ready = fund(pay), buy = r.swap(me, pay.address, token, amount), balance = balanceOf(token);
    const [bought] = await simulate([{ calls: [...ready, ...buy, balance] }]);
    if (bought!.slice(0, ready.length).some((c) => c.status !== "0x1")) throw new Error("The test could not get its own money ready");
    const got = ok(bought!.at(-1)) ? BigInt(bought!.at(-1)!.returnData) : 0n, base = { venue: r.venue, pool: r.pool, against: pay.name };
    if (bought!.at(-2)!.status !== "0x1" || !got) return { ...base, bought: false, now: null, dayLater: null, keepsBuying: 0, keepsSelling: 0 };
    const moved = (all: Result[], who: (from: string, to: string) => boolean, coin: string) => all.flatMap((c) => c.logs ?? []).filter((l) => same(l.address, coin) && l.topics[0] === TRANSFER && l.topics.length === 3 && who(addressOf(l.topics[1]!), addressOf(l.topics[2]!))).reduce((n, l) => n + (l.data.length > 2 ? BigInt(l.data) : 0n), 0n);
    const till = r.venue === "Uniswap v4" ? V4.manager : r.pool;
    const left = moved(bought!, (from) => same(from, till), token), sell = r.swap(me, token, pay.address, got);
    const back = await Promise.all([2, 86_400].map(async (wait) => {
      const sold = (await simulate([{ calls: [...ready, ...buy] }, { calls: sell, blockOverrides: { time: hex(clock + wait) } }]))[1]!;
      if (sold.at(-1)!.status !== "0x1") return undefined;
      // With traceTransfers the node writes ETH movements as transfers of this address.
      const paid = moved(sold, (_, to) => same(to, me), same(pay.address, ETH) ? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" : pay.address);
      const gone = moved(sold, (from) => same(from, me), token), arrived = moved(sold, (from, to) => same(from, me) && same(to, till), token);
      return { part: Number(paid) / Number(amount), keeps: gone > arrived && arrived > 0n ? 1 - Number(arrived) / Number(gone) : 0 };
    }));
    return { ...base, bought: true, now: back[0]?.part ?? null, dayLater: back[1]?.part ?? null, keepsBuying: left > got ? 1 - Number(got) / Number(left) : 0, keepsSelling: (back[0] ?? back[1])?.keeps ?? 0 };
  }));
  tries.sort((a, b) => (b.now ?? b.dayLater ?? -1) - (a.now ?? a.dayLater ?? -1));
  return { address: token, symbol: nameIn(first![0]), usd, tries, pools: routes.length + opened, fullestUsd: Math.max(0, ...worth.values()), outOfReach, bornAt: born.at, changeable: slots.some((s) => !/^0x0*$/.test(s)), owner: addressIn(first![2]) ?? null, block, at: clock * 1000 };
}

/** The block a contract first shows up in, found by halving. */
async function birth(ask: Ask, urls: readonly string[], token: string, top: number): Promise<{ block: number; at: number }> {
  let low = 0, high = top;
  while (high - low > 1) {
    const gap = (high - low) / 9, blocks = [...new Set(Array.from({ length: 8 }, (_, i) => Math.floor(low + gap * (i + 1))))].filter((b) => b > low && b < high);
    const seen = await Promise.all(blocks.map((b) => ask<string>("eth_getCode", [token, hex(b)], urls))), hit = seen.findIndex((c) => c.length > 2);
    if (hit >= 0) high = blocks[hit]!;
    if (hit !== 0) low = blocks[hit < 0 ? blocks.length - 1 : hit - 1]!;
  }
  return { block: high, at: Number((await ask<{ timestamp: string }>("eth_getBlockByNumber", [hex(high), false], urls)).timestamp) * 1000 };
}
/** A token picks its own symbol, and agents read this answer. Only short plain text gets through. */
function nameIn(r: Result | undefined): string | null {
  try {
    const text = r!.returnData.length === 66 ? hexToString(r!.returnData, { size: 32 }) : decodeAbiParameters(parseAbiParameters("string"), r!.returnData)[0];
    return /^[\w$.+-]{1,16}$/.test(text) ? text : null;
  } catch { return null; }
}

export type TokenReading = "no pool found" | "cannot be bought" | "cannot be sold" | "locks after buying" | "opens later" | "almost nothing comes back" | "costs a lot" | "comes back";
const pct = (part: number) => round(part * 100, 2);

/** Fixed rules, in this order. The same test always gives the same reading. */
export function checkToken(t: TokenTest) {
  const top = t.tries[0], bought = t.tries.filter((x) => x.bought), back = top?.now ?? null, later = top?.dayLater ?? null;
  const reading: TokenReading = !top ? "no pool found"
    : !bought.length ? "cannot be bought"
    : back === null && later === null ? "cannot be sold"
    : back === null ? "opens later"
    : later === null || later < back / 2 ? "locks after buying"
    : back < 0.2 ? "almost nothing comes back"
    : back < 0.85 ? "costs a lot"
    : "comes back";
  const notes: string[] = [], thin = t.fullestUsd < t.usd * 2, days = (t.at - t.bornAt) / 86_400_000;
  if (!top && !t.outOfReach.length) notes.push("No pool against ETH, USDC or VIRTUAL on the exchanges aigo knows. The token may trade somewhere else.");
  if (t.outOfReach.length) notes.push(`It has a pool against ${t.outOfReach.join(" and ")}, and the test found no way to buy that first. So that pool was not tried.`);
  if (top && !["ETH", "USDC", "VIRTUAL"].includes(top.against)) notes.push(`This pool trades against ${top.against}, not against dollars. The test buys ${top.against} first. What that step costs, and what ${top.against} itself is worth tomorrow, is not in the result.`);
  if (top && thin) notes.push(`The pools found hold about $${round(t.fullestUsd, 2)}. That is too little for a $${t.usd} purchase, whatever the token itself does. A bigger pool may exist where aigo does not look.`);
  if (top && !thin && (reading === "almost nothing comes back" || reading === "cannot be sold")) notes.push("There is money in the pool, but an ordinary wallet does not get it back this way. Some launch apps sell through a door of their own, which was not tried.");
  if (top && (top.keepsBuying > 0.0005 || top.keepsSelling > 0.0005)) notes.push(`The token itself keeps ${pct(top.keepsBuying)}% when bought and ${pct(top.keepsSelling)}% when sold.`);
  if (t.changeable) notes.push("Whoever runs this contract can swap its code later, so today's result can change.");
  if (days < 1) notes.push(`The token is ${days < 1 / 12 ? "less than two hours" : `about ${Math.round(days * 24)} hours`} old.`);
  return {
    address: t.address, symbol: t.symbol, reading, testedUsd: t.usd,
    comesBackPct: back === null ? null : pct(back), comesBackUsd: back === null ? null : round(back * t.usd, 2), comesBackDayLaterPct: later === null ? null : pct(later),
    tokenKeeps: { buyingPct: pct(top?.keepsBuying ?? 0), sellingPct: pct(top?.keepsSelling ?? 0) },
    pools: { found: t.pools, fullestUsd: round(t.fullestUsd, 2) },
    tried: t.tries.map((x) => ({ venue: x.venue, against: x.against, pool: x.pool, bought: x.bought, comesBackPct: x.now === null ? null : pct(x.now), comesBackDayLaterPct: x.dayLater === null ? null : pct(x.dayLater) })),
    madeAt: new Date(t.bornAt).toISOString(), codeCanChange: t.changeable, owner: t.owner, block: t.block, testedAt: new Date(t.at).toISOString(),
    notes,
    method: "Buys the token with made-up money from a new address and sells all of it again, two seconds and a day later, inside a simulation on Base that is thrown away. Tries the three fullest pools it finds. Pool fees and the price move of the order are part of what is lost. It cannot see what an owner does tomorrow, and a contract written to spot a test could still fool it.",
  };
}

/** Keeps each test for half a minute and limits how many run, so aigo stays welcome at the public nodes. */
export class Tokens {
  #o: TokenOptions; #kept = new Map<string, { at: number; data: Promise<TokenTest> }>(); #runs: number[] = [];
  constructor(o: TokenOptions) { this.#o = o; }
  read(address: string, usd: number): Promise<TokenTest> {
    const now = Date.now(), key = `${address.toLowerCase()} ${usd}`;
    for (const [k, v] of this.#kept) if (now - v.at > 30_000) this.#kept.delete(k); else break; // oldest first
    const known = this.#kept.get(key);
    if (known) return known.data;
    this.#runs = this.#runs.filter((t) => now - t < 60_000);
    if (this.#runs.length >= 10) return Promise.reject(new Error("Too many different tokens were requested. Try again in a minute"));
    this.#runs.push(now);
    const data = testToken({ ...this.#o, usd }, address);
    this.#kept.set(key, { at: now, data });
    data.catch(() => this.#kept.delete(key));
    return data;
  }
}
