// Where a wallet's first money on Base came from, and which other wallets that points to. Runs in the browser and in Guard.
import { TRANSFER, word, type Chain } from "./network.ts";

export type Kind = "wallet" | "busy" | "contract";
/** One step back: this money arrived first, and this is who sent it. */
export interface Step { to: string; block: number; at: number; coin: "USDC" | "ETH"; amount: number; /** Missing when it came out of a contract and no single sender can be named. */ from?: string; kind?: Kind }
export interface Dealing { address: string; inUsd: number; outUsd: number; times: number }
export interface Origin {
  address: string;
  kind: Kind;
  /** From the wallet back towards the source. Empty when it never held any. */
  steps: Step[];
  /** Everybody it moved USDC with in the days that were read, most money first. */
  dealings: Dealing[];
  days: number;
  cut: boolean; // busier than one check reads
}

const SPAN = 50_000, ENOUGH = 5_000, AT_ONCE = 8, SETTLED = 50;
const PROBES = 8; // how many moments are looked at in one round of the search
const GAP_MS = 150; // between two rounds, to stay welcome at public nodes
/** An address with this many transactions of its own is an exchange, a bridge or a service, and strangers share it. */
const BUSY = 5_000;
/** Less than this is dust that anybody can send to anybody. */
const DUST_USDC = 10_000n, DUST_ETH = 5_000_000_000_000n;
const ZERO = `0x${"0".repeat(40)}`;

interface Log { topics: string[]; data: string; blockNumber: string }
type Question = [method: string, params: unknown[]];
const hex = (n: number) => `0x${n.toString(16)}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const big = (v: unknown) => (typeof v === "string" && v.length > 2 ? BigInt(v) : 0n);

export interface OriginOptions { chain: Chain; days?: number; hops?: number; fetch?: typeof fetch; /** Waits between questions. Only tests change it. */ wait?: (ms: number) => Promise<unknown>; onStep?: (text: string) => void }

/** One reader for one visitor. Its questions about the past go out one batch at a time. */
export class Origins {
  #o: OriginOptions; #line: Promise<unknown> = Promise.resolve(); #top: Promise<number> | undefined;
  constructor(o: OriginOptions) { this.#o = o; }

  /** Asks the nodes in turn until one has every answer. */
  async #post(urls: readonly string[], questions: Question[]): Promise<unknown[]> {
    for (let go = 1; ; go++) {
      try {
        const res = await (this.#o.fetch ?? fetch)(urls[(go - 1) % urls.length]!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(questions.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }))), signal: AbortSignal.timeout(12_000) });
        const body = await res.json() as { id: number; result?: unknown; error?: { message: string } }[];
        if (!Array.isArray(body)) throw new Error(`${this.#o.chain.name} asked for a pause`);
        const answers = questions.map((_, id) => body.find((b) => b.id === id));
        const bad = answers.find((a) => !a || a.error || a.result == null);
        if (bad || answers.some((a) => !a)) throw new Error(`${this.#o.chain.name} node: ${bad?.error?.message ?? "no answer"}`);
        return answers.map((a) => a!.result);
      } catch (e) { if (go === 6) throw e; await (this.#o.wait ?? pause)(300 * go); }
    }
  }
  /** Questions about any moment in the past, one batch at a time. */
  #past(questions: Question[]): Promise<unknown[]> {
    const turn = this.#line.then(async () => { const got = await this.#post(this.#o.chain.pastRpcs, questions); await (this.#o.wait ?? pause)(GAP_MS); return got; });
    this.#line = turn.catch(() => {});
    return turn;
  }

  /** What an address is, told from its code and how many transactions it has sent. */
  async #kind(address: string): Promise<Kind> {
    const [code, sent] = await this.#past([["eth_getCode", [address, "latest"]], ["eth_getTransactionCount", [address, "latest"]]]) as [string, string];
    if (code.length > 2 && !code.startsWith("0xef0100")) return "contract"; // 0xef0100 only points to code, it is still somebody's wallet
    return Number(sent) >= BUSY ? "busy" : "wallet";
  }

  /**
   * The first money an address still shows, up to `end`. ETH cannot leave a wallet without a transaction that is counted for good,
   * so one search finds the exact block. USDC can: a signed x402 payment moves it for free. A wallet that was emptied that way and
   * filled again may show the later filling. read() corrects this for the days it reads.
   */
  async #first(address: string, end: number): Promise<Step | undefined> {
    const { usdc } = this.#o.chain, call = { to: usdc, data: `0x70a08231${word(address).slice(2)}` };
    const look = async (blocks: number[]) => {
      const got = await this.#past(blocks.flatMap((b): Question[] => [["eth_getTransactionCount", [address, hex(b)]], ["eth_getBalance", [address, hex(b)]], ["eth_call", [call, hex(b)]]]));
      return blocks.map((_, i) => ({ sent: big(got[i * 3]), eth: big(got[i * 3 + 1]), usdc: big(got[i * 3 + 2]) }));
    };
    const touched = (s: { sent: bigint; eth: bigint; usdc: bigint }) => s.sent > 0n || s.eth >= DUST_ETH || s.usdc >= DUST_USDC;
    let low = 0, high = end, there = (await look([end]))[0]!;
    if (!touched(there)) return undefined;
    while (high - low > 1) {
      const gap = (high - low) / (PROBES + 1), blocks = [...new Set(Array.from({ length: PROBES }, (_, i) => Math.floor(low + gap * (i + 1))))].filter((b) => b > low && b < high);
      const seen = await look(blocks), hit = seen.findIndex(touched);
      if (hit >= 0) { high = blocks[hit]!; there = seen[hit]!; }
      if (hit !== 0) low = blocks[hit < 0 ? blocks.length - 1 : hit - 1]!;
    }
    const coin = there.usdc >= DUST_USDC ? "USDC" : "ETH";
    const [block] = await this.#past([["eth_getBlockByNumber", [hex(high), coin === "ETH"]]]) as [{ timestamp: string; transactions: { from: string; to: string | null; value: string }[] }];
    const [logs] = (coin === "USDC" ? await this.#past([["eth_getLogs", [{ address: usdc, fromBlock: hex(high), toBlock: hex(high), topics: [TRANSFER, null, word(address)] }]]]) : [[]]) as [Log[]];
    const step: Step = { to: address, block: high, at: Number(block.timestamp) * 1000, coin, amount: coin === "USDC" ? Number(there.usdc) / 1e6 : Number(there.eth) / 1e18 };
    const from = coin === "USDC" ? logs.map((l) => ({ from: `0x${l.topics[1]!.slice(26)}`, value: big(l.data) })).sort((a, b) => (a.value < b.value ? 1 : -1))[0]?.from
      : block.transactions.find((t) => t.to?.toLowerCase() === address && big(t.value) > 0n)?.from.toLowerCase();
    if (from && from !== ZERO && from !== address) step.from = from;
    return step;
  }

  async #dealings(address: string, top: number, days: number): Promise<{ list: Dealing[]; days: number; cut: boolean; firstIn: number }> {
    const { usdc, logsRpc } = this.#o.chain, clock = async (b: number) => Number(((await this.#post([logsRpc], [["eth_getBlockByNumber", [hex(b), false]]]))[0] as { timestamp: string }).timestamp) * 1000;
    const [now, before] = await Promise.all([clock(top), clock(top - SPAN)]), spans = Math.max(1, Math.min(64, Math.ceil((days * 86_400_000) / (now - before))));
    const found = new Map<string, Dealing>(), me = word(address); let next = 0, count = 0, firstIn = Infinity;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (next < spans && count < ENOUGH) {
        const i = next++, range = { address: usdc, fromBlock: hex(top - (i + 1) * SPAN + 1), toBlock: hex(top - i * SPAN) };
        const [ins, outs] = await this.#post([logsRpc], [["eth_getLogs", [{ ...range, topics: [TRANSFER, null, me] }]], ["eth_getLogs", [{ ...range, topics: [TRANSFER, me] }]]]) as [Log[], Log[]];
        count += ins.length + outs.length;
        for (const [logs, side, at] of [[ins, "inUsd", 1], [outs, "outUsd", 2]] as const) for (const l of logs) {
          const other = `0x${l.topics[at]!.slice(26)}`, value = big(l.data);
          if (value < DUST_USDC / 10n || other === ZERO || other === address) continue;
          if (at === 1 && value >= DUST_USDC) firstIn = Math.min(firstIn, Number(l.blockNumber));
          const d = found.get(other) ?? { address: other, inUsd: 0, outUsd: 0, times: 0 };
          d[side] += Number(value) / 1e6; d.times++; found.set(other, d);
        }
      }
    }));
    const read = Math.min(next, spans);
    return { list: [...found.values()].sort((a, b) => b.inUsd + b.outUsd - a.inUsd - a.outUsd || b.times - a.times), days: (read * (now - before)) / 86_400_000, cut: read < spans, firstIn };
  }

  /** Throws when a part is missing, because half an answer would look like a clean one. */
  async read(who: string): Promise<Origin> {
    const address = who.toLowerCase(), { days = 7, hops = 3, onStep } = this.#o;
    const top = await (this.#top ??= this.#past([["eth_blockNumber", []]]).then(([n]) => Number(n) - SETTLED));
    const dealings = this.#dealings(address, top, days); dealings.catch(() => {});
    onStep?.("Looking for its first money");
    const kind = await this.#kind(address), steps: Step[] = [];
    for (let at = address, end = top; steps.length < hops;) {
      let step = await this.#first(at, end);
      if (!steps.length) { const { firstIn } = await dealings; if (firstIn < (step?.block ?? Infinity)) step = await this.#first(at, firstIn); }
      if (!step) break;
      steps.push(step);
      if (!step.from || steps.some((s) => s.to === step.from)) break;
      step.kind = await this.#kind(step.from);
      if (step.kind !== "wallet") break;
      if (steps.length < hops) onStep?.(`Found who filled it. Now following ${step.from.slice(0, 8)}`);
      at = step.from; end = step.block;
    }
    const d = await dealings;
    return { address, kind, steps, dealings: d.list, days: d.days, cut: d.cut };
  }
  kind(address: string): Promise<Kind> { return this.#kind(address.toLowerCase()); }
}

export interface BaseLink { direct: string[]; shared: string[] }
/** Reads two wallets side by side and says what ties them together on Base. */
export async function compareOnBase(o: OriginOptions, a: string, b: string): Promise<BaseLink> {
  const reader = new Origins(o), [x, y] = await Promise.all([reader.read(a), new Origins(o).read(b)]);
  return linkOnBase(x, y, (address) => reader.kind(address));
}
/** What ties two wallets together on Base: money between them, or somebody who is in the past of both. Places that strangers share do not count. */
export async function linkOnBase(a: Origin, b: Origin, kindOf: (address: string) => Promise<Kind>): Promise<BaseLink> {
  const direct = new Set<string>(), past = (o: Origin) => o.steps.flatMap((s) => (s.from ? [s.from] : []));
  for (const [x, y] of [[a, b], [b, a]] as const) {
    if (x.steps[0]?.from === y.address) direct.add("One gave the other the first money it shows on Base");
    else if (past(x).includes(y.address)) direct.add("One is further back in the money trail of the other");
    if (x.dealings.some((d) => d.address === y.address)) direct.add("USDC moved between them on Base in the days that were read");
  }
  const around = (o: Origin) => new Set([...past(o), ...o.dealings.map((d) => d.address)]), theirs = around(b);
  const shared: string[] = [];
  // The people in the money trail come first, because those say the most.
  for (const s of [...around(a)].filter((x) => theirs.has(x) && x !== a.address && x !== b.address).slice(0, 12)) if (await kindOf(s) === "wallet") shared.push(s);
  return { direct: [...direct], shared };
}
