/** What Hyperliquid's public API says about one account. Only the fields used here. */
export interface PublicView {
  role: { role: string; data?: { user?: string; master?: string } };
  ledger: { time: number; delta: { type: string; usdc?: string; usdcValue?: string; user?: string; destination?: string; vault?: string } }[];
  referral: { referredBy?: { referrer: string; code: string } | null };
  keys: { name: string }[];
  subAccounts: { subAccountUser: string }[] | null;
  positions: { szi: string; positionValue: string; liquidationPx: string | null }[];
  orders: { isTrigger: boolean }[];
}
/** Collects the public view of one account. `ask` sends one request to Hyperliquid's info endpoint. */
export async function publicView(ask: <T>(body: object) => Promise<T>, user: string): Promise<PublicView> {
  type State = { assetPositions: { position: PublicView["positions"][number] }[] };
  const [role, ledger, referral, keys, subAccounts, a, b, c, d] = await Promise.all([
    ask<PublicView["role"]>({ type: "userRole", user }), ask<PublicView["ledger"]>({ type: "userNonFundingLedgerUpdates", user, startTime: 0 }),
    ask<PublicView["referral"]>({ type: "referral", user }), ask<PublicView["keys"]>({ type: "extraAgents", user }), ask<PublicView["subAccounts"]>({ type: "subAccounts", user }),
    ask<State>({ type: "clearinghouseState", user }), ask<State>({ type: "clearinghouseState", user, dex: "xyz" }),
    ask<PublicView["orders"]>({ type: "frontendOpenOrders", user }), ask<PublicView["orders"]>({ type: "frontendOpenOrders", user, dex: "xyz" }),
  ]);
  return { role, ledger, referral, keys, subAccounts, positions: [...a.assetPositions, ...b.assetPositions].map((p) => p.position), orders: [...c, ...d] };
}
export interface Tie { address: string; why: string[]; times: number; usd: number }
export interface Footprint {
  known: boolean;
  ties: Tie[];
  crossings: { count: number; usd: number; first: number; last: number } | undefined; // deposits and withdrawals over a bridge
  now: { positions: number; usd: number; liquidations: number; orders: number; triggers: number };
  keys: string[];
  cut: boolean; // the exchange returns 2,000 movements at a time, so a busy account has more than was read
}

/** Addresses the network itself uses to move tokens to and from HyperEVM. They are not anybody's wallet. */
const system = (a: string) => /^0x20{31}[0-9a-f]{8}$/.test(a) || /^0x2{40}$/.test(a) || /^0x0{40}$/.test(a);

export function footprint(address: string, v: PublicView): Footprint {
  const me = address.toLowerCase();
  const ties = new Map<string, Tie>();
  const tie = (other: string | undefined, why: string, usd = 0) => {
    const a = other?.toLowerCase();
    if (!a || a === me || system(a)) return;
    const t = ties.get(a) ?? { address: a, why: [], times: 0, usd: 0 };
    if (!t.why.includes(why)) t.why.push(why);
    t.times++; t.usd += usd;
    ties.set(a, t);
  };
  if (v.role.role === "agent") tie(v.role.data?.user, "This is one of its trading keys");
  if (v.role.role === "subAccount") tie(v.role.data?.master, "This is its sub-account");
  for (const s of v.subAccounts ?? []) tie(s.subAccountUser, "Sub-account of this one");
  if (v.referral.referredBy) tie(v.referral.referredBy.referrer, `Referred this account with the code ${v.referral.referredBy.code}`);

  let crossings: Footprint["crossings"];
  for (const { time, delta: d } of v.ledger) {
    const usd = Number(d.usdcValue ?? d.usdc ?? 0) || 0;
    if (d.type === "deposit" || d.type === "withdraw") {
      crossings ??= { count: 0, usd: 0, first: time, last: time };
      crossings.count++; crossings.usd += usd;
      crossings.first = Math.min(crossings.first, time); crossings.last = Math.max(crossings.last, time);
    } else if (["internalTransfer", "spotTransfer", "send", "subAccountTransfer"].includes(d.type)) {
      if (d.user?.toLowerCase() === me) tie(d.destination, "Got money from this account", usd);
      else tie(d.user, "Sent money to this account", usd);
    } else if (d.type.startsWith("vault")) tie(d.vault, "Vault it used", usd);
  }
  const open = v.positions.filter((p) => Number(p.szi) !== 0);
  return {
    known: v.role.role !== "missing" || v.ledger.length > 0,
    ties: [...ties.values()].sort((a, b) => b.usd - a.usd || b.times - a.times),
    crossings,
    now: { positions: open.length, usd: open.reduce((s, p) => s + Math.abs(Number(p.positionValue)), 0), liquidations: open.filter((p) => p.liquidationPx).length, orders: v.orders.length, triggers: v.orders.filter((o) => o.isTrigger).length },
    keys: v.keys.map((k) => k.name),
    cut: v.ledger.length >= 2000,
  };
}

export interface Echo { usd: number; hours: number; from: string; to: string }
export interface Connection { direct: string[]; shared: string[]; echoes: Echo[] }

/** What publicly ties two accounts together: a direct link, somebody both dealt with, or money that left one and soon entered the other. */
export function connection(a: string, va: PublicView, b: string, vb: PublicView): Connection {
  const [A, B] = [a.toLowerCase(), b.toLowerCase()];
  const ties = (address: string, v: PublicView) => footprint(address, v).ties;
  const [ta, tb] = [ties(A, va), ties(B, vb)];
  const direct = [...new Set([...ta.filter((t) => t.address === B), ...tb.filter((t) => t.address === A)].flatMap((t) => t.why))];
  // Thousands of strangers share a vault or a referrer, so those say nothing about two accounts.
  const personal = (t: Tie) => t.why.some((w) => w !== "Vault it used" && !w.startsWith("Referred this account"));
  const theirs = new Set(tb.filter(personal).map((t) => t.address));
  const shared = ta.filter((t) => personal(t) && t.address !== B && theirs.has(t.address)).map((t) => t.address);

  const moves = (v: PublicView, type: string) => v.ledger.filter((l) => l.delta.type === type).map((l) => ({ time: l.time, usd: Number(l.delta.usdc ?? 0) || 0 }));
  const echoes: Echo[] = [];
  for (const [from, to, outs, ins] of [[A, B, moves(va, "withdraw"), moves(vb, "deposit")], [B, A, moves(vb, "withdraw"), moves(va, "deposit")]] as const) {
    for (const o of outs) for (const i of ins) {
      const hours = (i.time - o.time) / 3_600_000;
      if (o.usd >= 1 && hours >= 0 && hours <= 24 && Math.abs(i.usd - o.usd) <= Math.max(2, o.usd * 0.01)) echoes.push({ usd: o.usd, hours, from, to });
    }
  }
  return { direct, shared, echoes: echoes.sort((x, y) => x.hours - y.hours) };
}
