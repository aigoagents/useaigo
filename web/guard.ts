import type { IRequestTransport } from "@nktkas/hyperliquid";
import { getAddress, isAddress, recoverTypedDataAddress, type LocalAccount, type TypedDataDefinition } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { z } from "zod";
import { feeUsd, TRADE_FEE, type TradeFee } from "../src/perp.ts";
import { accountExists, approveKey, cancel, feeIsApproved, fillsSince, listCrypto, listStocks, readAccount, send, snapshot, type Account, type Address, type Outcome } from "./desk.ts";
import { connection, publicView } from "./footprint.ts";
import type { BaseLink } from "../src/origin.ts";
import { countDay, judge, Proposal, Rules, type Day } from "./guard-rules.ts";
import { PlanError, planClose, planExits, type Perp, type Plan } from "./orders.ts";
import type { Recorder } from "./record.ts";

type Transport = IRequestTransport<"info" | "exchange">;
interface Session { owner: Address; key: LocalAccount; validUntil: number; rules: Rules; paused: boolean }
interface Pending { id: string; at: number; kind: "open" | "close"; perp: Perp; reason: string; why: string; mark: number; proposal?: Proposal; riskUsd?: number; marginUsd?: number; feeUsd?: number; liquidation?: number | null }
export interface Result { id: string; at: number; state: "refused" | "waiting for the owner" | "declined" | "expired" | "done" | "failed" | "check"; what: string; text: string }
export interface GuardOptions {
  transport: Transport;
  record: Recorder;
  invited(owner: Address): Promise<boolean>;
  fee?: TradeFee | null;
  /** Looks for something that already ties the owner's account to this computer's other wallets. Returns a sentence for the owner. */
  leak?(owner: Address): Promise<string | undefined>;
  /** What ties two wallets together on Base. Without it only Hyperliquid is checked. */
  base?(owner: string, other: string): Promise<BaseLink>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/** Something the caller can fix, in words for them. */
export class GuardError extends Error {}

const PENDING_MS = 10 * 60_000;
const SIGNING_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const isStop = (o: Account["orders"][number], coin: string) => o.coin === coin && o.reduceOnly && o.orderType.startsWith("Stop");

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new GuardError(r.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
}

/**
 * Stands between an AI agent and a Hyperliquid account. The agent can only propose. The rules decide, or the owner does.
 * The trading key is made here, lives in memory and is gone when the program ends.
 */
export class Guard {
  #o: Required<GuardOptions>;
  #session: Session | undefined;
  #perps: Perp[] = [];
  #pending = new Map<string, Pending>();
  #results: Result[] = [];
  #opened = new Set<string>(); // markets this session opened itself, which the agent may close again
  #signing: { typedData: TypedDataDefinition; owner: Address; give(signature: Address): void; stop(why: Error): void; done: Promise<void> } | undefined;
  #turn: Promise<unknown> = Promise.resolve();
  #asked: number[] = [];
  #seen: { at: number; view: Promise<{ positions: Account["positions"]; day: Day }> } | undefined;
  #nextId = 1;
  #warning: string | undefined;

  constructor(o: GuardOptions) {
    this.#o = { fee: TRADE_FEE, leak: async () => undefined, base: async () => { throw new Error("Base is not set up"); }, now: Date.now, wait: (ms) => new Promise((r) => setTimeout(r, ms)), ...o };
  }

  /** One thing at a time, so two proposals can never both pass the same limit. */
  #alone<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(run);
    this.#turn = next.catch(() => {});
    return next;
  }
  #active(): Session {
    const s = this.#session;
    if (s && this.#o.now() < s.validUntil - 60_000) return s;
    this.#session = undefined; this.#pending.clear();
    throw new GuardError(s ? "The trading key ran out after 24 hours. The owner has to turn Guard on again." : "Guard is not turned on. The owner does that on the Guard page.");
  }
  #find(name: string): Perp {
    const same = (a: string) => a.toLowerCase() === name.trim().toLowerCase();
    const perp = this.#perps.find((p) => p.name === name) ?? this.#perps.find((p) => same(p.name)) ?? this.#perps.find((p) => same(p.label));
    if (!perp) throw new GuardError(`There is no market called "${name}".`);
    return perp;
  }
  async #rules(value: unknown): Promise<Rules> {
    const r = check(Rules, value);
    this.#perps = (await Promise.all([listCrypto(this.#o.transport), listStocks(this.#o.transport)])).flat();
    return { ...r, markets: [...new Set(r.markets.map((m) => this.#find(m).name))] };
  }
  #tell(id: string, state: Result["state"], what: string, text: string): Result {
    const r = { id, at: this.#o.now(), state, what, text };
    this.#results = [r, ...this.#results.filter((x) => x.id !== id)].slice(0, 40);
    this.#seen = undefined;
    return r;
  }

  /* ---------- for the owner ---------- */

  /** Checks everything, then returns the approval for the owner's wallet to sign. Nothing is on until it is signed. */
  async begin(owner: unknown, chainId: unknown, rules: unknown): Promise<TypedDataDefinition> {
    if (this.#session) throw new GuardError("Guard is already on.");
    if (typeof owner !== "string" || !isAddress(owner, { strict: false })) throw new GuardError("The wallet address is not valid.");
    if (!Number.isSafeInteger(chainId) || (chainId as number) < 1) throw new GuardError("The wallet did not say which network it is on.");
    const user = getAddress(owner);
    const allowed = await this.#rules(rules);
    if (!(await this.#o.invited(user))) throw new GuardError("This wallet is not invited yet. Guard is open to invited wallets while it is new.");
    if (!(await accountExists(this.#o.transport, user))) throw new GuardError("Hyperliquid does not know this wallet yet. Deposit USDC there first.");
    if (this.#o.fee && !(await feeIsApproved(this.#o.transport, user, this.#o.fee))) throw new GuardError("This wallet has not agreed to aigo's fee yet. Turn on trading once at useaigo.com/trade, then come back.");

    this.#signing?.stop(new GuardError("A newer request replaced this one."));
    const key = privateKeyToAccount(generatePrivateKey());
    const validUntil = this.#o.now() + DAY_MS;
    let approval: { typedData: TypedDataDefinition; signature: Address } | undefined;
    return new Promise<TypedDataDefinition>((show, fail) => {
      const done = approveKey(this.#o.transport, {
        getAddresses: async () => [user],
        getChainId: async () => chainId as number,
        signTypedData: (params: unknown) => new Promise<Address>((resolve, reject) => {
          const typedData = params as TypedDataDefinition;
          const timer = setTimeout(() => reject(new GuardError("The wallet took too long. Try again.")), SIGNING_MS);
          this.#signing = {
            typedData, owner: user, done,
            give: (signature) => { clearTimeout(timer); approval = { typedData, signature }; resolve(signature); },
            stop: (why) => { clearTimeout(timer); reject(why); },
          };
          show(typedData);
        }),
      }, key.address, validUntil, "aigo guard").then(async () => {
        await this.#o.record.add(key, "start", { owner: user, validUntil, rules: allowed, approval });
        this.#session = { owner: user, key, validUntil, rules: allowed, paused: false };
        this.#pending.clear(); this.#opened.clear(); this.#seen = undefined; this.#warning = undefined;
        // Only a warning, so it never holds up turning on.
        void this.#o.leak(user).then((text) => { if (this.#session?.key === key) this.#warning = text; }, () => {});
      });
      done.catch(fail);
    });
  }
  async finish(signature: unknown): Promise<void> {
    const s = this.#signing;
    if (!s) throw new GuardError("There is nothing to sign. Start again.");
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new GuardError("The wallet sent a signature aigo cannot read.");
    // Some wallets end a signature with 0 or 1 where the exchange wants 27 or 28.
    const v = parseInt(signature.slice(-2), 16);
    const fixed = `${signature.slice(0, -2)}${(v < 27 ? v + 27 : v).toString(16)}` as Address;
    if (getAddress(await recoverTypedDataAddress({ ...s.typedData, signature: fixed })) !== s.owner) throw new GuardError("A different account signed. Pick the same account in your wallet and start again.");
    this.#signing = undefined;
    s.give(fixed);
    await s.done;
  }
  setRules(value: unknown): Promise<Rules> {
    return this.#alone(async () => {
      const s = this.#active();
      const rules = await this.#rules(value);
      await this.#o.record.add(s.key, "rules", { rules });
      return (s.rules = rules);
    });
  }
  /** Works at once, even while an order is on its way. */
  async pause(paused: boolean): Promise<void> {
    const s = this.#active();
    s.paused = paused;
    await this.#o.record.add(s.key, paused ? "pause" : "resume", {});
  }
  /** Forgets the key. Open positions and their stop losses stay on the exchange. */
  async off(): Promise<void> {
    const s = this.#session;
    if (!s) return;
    this.#session = undefined; this.#pending.clear();
    await this.#o.record.add(s.key, "stop", {});
  }
  decide(id: unknown, yes: unknown): Promise<Result> {
    return this.#alone(async () => {
      const s = this.#active();
      const p = typeof id === "string" ? this.#pending.get(id) : undefined;
      if (!p) throw new GuardError("That request is no longer waiting.");
      this.#pending.delete(p.id);
      const what = this.#what(p);
      if (yes !== true) {
        await this.#o.record.add(s.key, "declined", { id: p.id });
        return this.#tell(p.id, "declined", what, "The owner said no.");
      }
      if (this.#o.now() - p.at > PENDING_MS) return this.#tell(p.id, "expired", what, "It waited longer than 10 minutes, so nothing was sent.");
      if (p.kind === "close") return this.#close(s, p.perp, p.id, "The owner approved it.");
      const { now, day } = await this.#read(s, p.perp);
      const moved = Math.abs(now.mark / p.mark - 1);
      const v = judge(p.perp, p.proposal!, now, day, s.rules);
      const why = s.paused ? "Guard is paused." : moved > 0.01 ? `The price moved ${(moved * 100).toFixed(1)}% since the agent asked.` : v.say === "refuse" ? v.why : undefined;
      if (why || v.say === "refuse") {
        await this.#o.record.add(s.key, "refused", { id: p.id, why, mark: now.mark, day });
        return this.#tell(p.id, "refused", what, `${why} Nothing was sent.`);
      }
      return this.#open(s, p.perp, p.proposal!, v.plan, p.id, "The owner approved it.");
    });
  }
  closeNow(coin: unknown): Promise<Result> {
    return this.#alone(() => this.#close(this.#active(), this.#find(String(coin)), this.#id(), "The owner asked for it."));
  }

  /* ---------- for the agent ---------- */

  #id() { return `g${this.#nextId++}`; }
  #what(p: { kind: "open" | "close"; perp: Perp; proposal?: Proposal | undefined }): string {
    return p.kind === "close" ? `Close ${p.perp.label}` : `${p.proposal!.side === "long" ? "Long" : "Short"} ${p.perp.label}, $${p.proposal!.usd} at ${p.proposal!.leverage}x`;
  }
  #notTooFast() {
    const now = this.#o.now();
    this.#asked = this.#asked.filter((t) => now - t < 60_000);
    if (this.#asked.length >= 20) throw new GuardError("Too many requests. Wait a minute.");
    this.#asked.push(now);
  }
  async #read(s: Session, perp: Perp) {
    const { transport, now } = this.#o;
    const midnight = Math.floor(now() / DAY_MS) * DAY_MS;
    const [market, account, fills] = await Promise.all([snapshot(transport, s.owner, perp), readAccount(transport, s.owner), fillsSince(transport, s.owner, midnight)]);
    const waiting = account.orders.filter((o) => !o.reduceOnly).reduce((sum, o) => sum + Number(o.sz) * Number(o.limitPx), 0);
    return { now: market, account, day: countDay(fills, account.positions, waiting), skew: account.time - now() };
  }
  async propose(input: unknown): Promise<Result> {
    const proposal = check(Proposal, input);
    this.#notTooFast();
    return this.#alone(async () => {
      const s = this.#active();
      const perp = this.#find(proposal.coin);
      const id = this.#id();
      const what = this.#what({ kind: "open", perp, proposal });
      const { now, day } = await this.#read(s, perp);
      const v = s.paused ? { say: "refuse" as const, why: "The owner paused new trades." }
        : [...this.#pending.values()].some((p) => p.perp.name === perp.name) ? { say: "refuse" as const, why: `Another ${perp.label} request is already waiting for the owner.` }
        : judge(perp, proposal, now, day, s.rules);
      await this.#o.record.add(s.key, "proposal", { id, proposal: { ...proposal, coin: perp.name }, verdict: v.say, why: v.why, mark: now.mark, day, ...(v.say === "refuse" ? {} : { riskUsd: v.riskUsd }) });
      if (v.say === "refuse") return this.#tell(id, "refused", what, v.why);
      if (v.say === "send") return this.#open(s, perp, proposal, v.plan, id, v.why);
      this.#pending.set(id, { id, at: this.#o.now(), kind: "open", perp, proposal, reason: proposal.reason, why: v.why, mark: now.mark, riskUsd: v.riskUsd, marginUsd: v.plan.margin, feeUsd: feeUsd(this.#o.fee, v.plan.usd), liquidation: v.plan.liquidation });
      return this.#tell(id, "waiting for the owner", what, `${v.why} It waits 10 minutes.`);
    });
  }
  /** Closing lowers risk, so the agent may always close what it opened. Anything else needs the owner. */
  async proposeClose(coin: unknown, reason: unknown): Promise<Result> {
    this.#notTooFast();
    return this.#alone(async () => {
      const s = this.#active();
      const perp = this.#find(String(coin));
      const id = this.#id();
      const why = String(reason ?? "").slice(0, 300);
      const own = this.#opened.has(perp.name);
      await this.#o.record.add(s.key, "close asked", { id, coin: perp.name, reason: why, verdict: own ? "send" : "ask" });
      if (own) return this.#close(s, perp, id, "Closing its own position.");
      if ([...this.#pending.values()].some((p) => p.perp.name === perp.name)) return this.#tell(id, "refused", `Close ${perp.label}`, `Another ${perp.label} request is already waiting for the owner.`);
      const { mark } = await snapshot(this.#o.transport, s.owner, perp);
      this.#pending.set(id, { id, at: this.#o.now(), kind: "close", perp, reason: why, why: "This position was not opened by the agent in this session.", mark });
      return this.#tell(id, "waiting for the owner", `Close ${perp.label}`, "The agent did not open this position in this session, so the owner decides. It waits 10 minutes.");
    });
  }

  /** What a transfer between the owner's account and another address would show the public. Moves nothing. */
  async ties(other: unknown): Promise<{ state: "tied" | "clues" | "new"; text: string }> {
    const s = this.#active();
    if (typeof other !== "string" || !isAddress(other, { strict: false })) throw new GuardError("That is not an address. It starts with 0x and has 42 characters.");
    if (other.toLowerCase() === s.owner.toLowerCase()) throw new GuardError("That is the trading account itself.");
    this.#notTooFast();
    const ask = <T>(body: object) => this.#o.transport.request<T>("info", body);
    const [mine, theirs, base] = await Promise.all([publicView(ask, s.owner), publicView(ask, other), this.#o.base(s.owner, other).catch(() => undefined)]);
    const c = connection(s.owner, mine, other, theirs);
    const direct = [...c.direct, ...base?.direct ?? []];
    if (direct.length) return { state: "tied", text: `Anyone can already tie these two together: ${direct.map((w) => w.charAt(0).toLowerCase() + w.slice(1)).join(", ")}. Another transfer does not change that.` };
    const clues = new Set([...c.shared, ...base?.shared ?? []]).size + c.echoes.length;
    return clues
      ? { state: "clues", text: `There ${clues === 1 ? "is one clue" : `are ${clues} clues`} that these two belong together, but no direct link. A transfer between them would remove the doubt, for good.` }
      : { state: "new", text: `Nothing we found on Hyperliquid${base ? " or in USDC and first money on Base" : ""} ties these two together${mine.ledger.length >= 2000 || theirs.ledger.length >= 2000 ? " in the part of their history that was read" : ""}. A transfer between them would, in public and for good. ${base ? "Older transfers on Base and other chains were not checked." : "Base did not answer, so only Hyperliquid was checked."}` };
  }

  /* ---------- sending ---------- */

  /** The decision is on disk first, and the order carries its hash as the exchange's own order label. */
  async #send(s: Session, perp: Perp, plan: Plan, id: string, why: string, skew = 0): Promise<Outcome> {
    const { c: _, ...first } = plan.orders[0];
    const entry = await this.#o.record.add(s.key, "send", { id, coin: perp.name, why, leverage: plan.setLeverage, orders: [first, ...plan.orders.slice(1)] });
    const cloid = `0x${entry.hash.slice(0, 32)}` as Address;
    const out = await send(this.#o.transport, s.key, s.owner, { ...plan, cloid, orders: [{ ...first, c: cloid }, ...plan.orders.slice(1)] }, skew, this.#o.wait, this.#o.fee);
    // The order is out. A full disk must not stop the stop loss check that follows, only new orders.
    await this.#o.record.add(s.key, "result", { id, order: cloid, ...out }).catch(() => { s.paused = true; });
    if (out.state === "unknown") s.paused = true;
    return out;
  }
  async #open(s: Session, perp: Perp, p: Proposal, plan: Plan, id: string, why: string): Promise<Result> {
    const what = this.#what({ kind: "open", perp, proposal: p });
    if (s.paused || this.#session !== s) return this.#tell(id, "refused", what, "Guard was paused or turned off. Nothing was sent.");
    this.#opened.add(perp.name);
    const out = await this.#send(s, perp, plan, id, why);
    if (out.state === "refused") { this.#opened.delete(perp.name); return this.#tell(id, "failed", what, out.text); }
    // Whatever the exchange answered, a position may be open now, so prove that it has a stop loss.
    const safe = await this.#protect(s, perp, p.stop, id);
    return this.#tell(id, out.state === "unknown" || !safe.ok ? "check" : "done", what, `${out.text} ${safe.text}`);
  }
  async #protect(s: Session, perp: Perp, stop: number, id: string): Promise<{ ok: boolean; text: string }> {
    const { transport, wait } = this.#o;
    const look = async () => {
      for (let i = 0; ; i++) {
        await wait(1_000);
        try {
          const a = await readAccount(transport, s.owner);
          const position = a.positions.find((x) => x.coin === perp.name && Number(x.szi) !== 0);
          const guarded = a.orders.some((o) => isStop(o, perp.name));
          if (!position || guarded || i >= 2) return { position, guarded };
        } catch (e) { if (i >= 4) throw e; }
      }
    };
    try {
      let { position, guarded } = await look();
      if (!position) return { ok: true, text: "No position is open." };
      if (guarded) return { ok: true, text: "Its stop loss is on the exchange." };
      const { mark } = await snapshot(transport, s.owner, perp);
      try {
        await this.#send(s, perp, planExits(perp, position.szi, mark, position.liquidationPx ? Number(position.liquidationPx) : null, stop), id, "The stop loss was missing.");
        ({ position, guarded } = await look());
        if (guarded || !position) return { ok: true, text: "Its stop loss was missing and has been set again." };
      } catch (e) { if (!(e instanceof PlanError)) throw e; } // the price is already past the stop, so close
      const closed = await this.#close(s, perp, id, "It had no stop loss.");
      return { ok: closed.state === "done", text: `The stop loss could not be set, so Guard closed the position. ${closed.text}` };
    } catch {
      s.paused = true;
      return { ok: false, text: "Guard could not confirm the stop loss and paused itself. Look at this position on Hyperliquid now." };
    }
  }
  async #close(s: Session, perp: Perp, id: string, why: string): Promise<Result> {
    const what = `Close ${perp.label}`;
    const now = await snapshot(this.#o.transport, s.owner, perp);
    const account = await readAccount(this.#o.transport, s.owner);
    const position = account.positions.find((x) => x.coin === perp.name && Number(x.szi) !== 0);
    if (!position) { this.#opened.delete(perp.name); return this.#tell(id, "done", what, "There is no open position."); }
    const out = await this.#send(s, perp, planClose(perp, position.szi, now.mark), id, why, account.time - this.#o.now());
    if (out.state !== "filled") return this.#tell(id, out.state === "unknown" ? "check" : "failed", what, out.text);
    let text = out.text;
    try {
      await this.#o.wait(1_000);
      const after = await readAccount(this.#o.transport, s.owner);
      if (after.positions.some((x) => x.coin === perp.name && Number(x.szi) !== 0)) return this.#tell(id, "check", what, `${out.text} Part of the position is still open.`);
      this.#opened.delete(perp.name);
      // A stop left behind could cut into the next position on this market.
      for (const o of after.orders) if (o.coin === perp.name && o.reduceOnly) await cancel(this.#o.transport, s.key, perp.index, o.oid);
    } catch { text += " Check on Hyperliquid that no old stop loss is left on this market."; }
    return this.#tell(id, "done", what, text);
  }

  /* ---------- looking ---------- */

  #expire() {
    for (const p of this.#pending.values()) if (this.#o.now() - p.at > PENDING_MS) {
      this.#pending.delete(p.id);
      this.#tell(p.id, "expired", this.#what(p), "The owner did not answer within 10 minutes. Nothing was sent.");
    }
  }
  async #account(s: Session) {
    if (!this.#seen || this.#o.now() - this.#seen.at > 8_000) {
      const midnight = Math.floor(this.#o.now() / DAY_MS) * DAY_MS;
      this.#seen = { at: this.#o.now(), view: (async () => {
        const [a, fills] = await Promise.all([readAccount(this.#o.transport, s.owner), fillsSince(this.#o.transport, s.owner, midnight)]);
        const waiting = a.orders.filter((o) => !o.reduceOnly).reduce((sum, o) => sum + Number(o.sz) * Number(o.limitPx), 0);
        return { positions: a.positions, orders: a.orders, day: countDay(fills, a.positions, waiting) };
      })() };
    }
    return this.#seen.view as Promise<{ positions: Account["positions"]; orders: Account["orders"]; day: Day }>;
  }
  async status() {
    this.#expire();
    let s: Session;
    try { s = this.#active(); } catch (e) { return { on: false as const, why: (e as Error).message, results: this.#results }; }
    const seen = await this.#account(s).catch(() => undefined);
    return {
      on: true as const, paused: s.paused, owner: s.owner, validUntil: s.validUntil, rules: s.rules, warning: this.#warning ?? null,
      today: seen?.day ?? null, // null: Hyperliquid did not answer, which is not the same as zero
      positions: seen?.positions.filter((p) => Number(p.szi) !== 0).map((p) => ({
        coin: p.coin, side: Number(p.szi) > 0 ? "long" : "short", valueUsd: Number(p.positionValue), entry: Number(p.entryPx), leverage: p.leverage.value, profitUsd: Number(p.unrealizedPnl),
        stop: Number(seen.orders.find((o) => isStop(o, p.coin))?.triggerPx) || null, openedByAgent: this.#opened.has(p.coin),
      })) ?? null,
      waiting: [...this.#pending.values()].map(({ perp, proposal, ...p }) => ({ ...p, coin: perp.name, what: this.#what({ kind: p.kind, perp, proposal }), stop: proposal?.stop ?? null, target: proposal?.target ?? null, expiresAt: p.at + PENDING_MS })),
      results: this.#results,
    };
  }
}
