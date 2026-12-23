import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Chain } from "./network.ts";

export interface Limits {
  chain: Chain;
  maxPerCall: bigint; // USDC base units, 6 decimals
  maxPerDay: bigint;
  allowedPayTo: string[];
  stopped: boolean;
  ledgerFile: string;
}
export interface Quote { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number; extra?: Record<string, unknown> | undefined }

export function usdToUnits(value: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value.trim());
  if (!m) throw new Error(`Not a USD amount: "${value}"`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}
export const unitsToUsd = (u: bigint) => `$${u / 1_000_000n}.${String(u % 1_000_000n).padStart(6, "0").replace(/0{1,4}$/, "")}`;

const today = () => new Date().toISOString().slice(0, 10);

export function spentToday(file: string): bigint {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0n; throw e; }
  // A damaged ledger throws, which blocks payment. Guessing zero would reset the limit.
  const { day, spent } = JSON.parse(text) as { day: string; spent: string };
  return day === today() ? BigInt(spent) : 0n;
}

/** Why this kind of payment is never made, whoever asks for it. */
export function refusal(quote: Quote, chain: Chain): string | undefined {
  if (quote.scheme !== "exact") return `payment scheme "${quote.scheme}" is not allowed`;
  if (quote.network !== chain.network) return `network ${quote.network} is not ${chain.name}`;
  if (quote.asset.toLowerCase() !== chain.usdc.toLowerCase()) return `token ${quote.asset} is not ${chain.currency}`;
  // The other way, Permit2, can come with a permission over the whole balance. This one signs a single transfer of the exact price.
  if ((quote.extra?.assetTransferMethod ?? "eip3009") !== "eip3009") return `payment method "${quote.extra?.assetTransferMethod}" is not allowed`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(quote.payTo)) return "the receiver is not an address";
  if (!(quote.maxTimeoutSeconds <= 300)) return "the payment would stay valid for too long";
  if (!/^\d{1,30}$/.test(quote.amount) || BigInt(quote.amount) === 0n) return "the price is not a valid amount";
}

/** Returns a refusal reason, or undefined after booking the amount against today's limit. */
export function reserve(quote: Quote, limits: Limits): string | undefined {
  if (limits.stopped) return "the stop switch is on";
  const never = refusal(quote, limits.chain);
  if (never) return never;
  if (!limits.allowedPayTo.some((a) => a.toLowerCase() === quote.payTo.toLowerCase())) return `receiver ${quote.payTo} is not on the allowlist`;
  const amount = BigInt(quote.amount);
  if (amount > limits.maxPerCall) return `${unitsToUsd(amount)} is over the ${unitsToUsd(limits.maxPerCall)} limit per call`;

  mkdirSync(path.dirname(limits.ledgerFile), { recursive: true });
  const lock = `${limits.ledgerFile}.lock`;
  let fd: number;
  try { fd = openSync(lock, "wx"); }
  catch { return `the spending ledger is locked by another run (delete ${lock} if none is running)`; }
  try {
    const total = spentToday(limits.ledgerFile) + amount;
    if (total > limits.maxPerDay) return `it would bring today to ${unitsToUsd(total)}, over the ${unitsToUsd(limits.maxPerDay)} daily limit`;
    // Booked before signing and never refunded, so a failed call can only make the agent spend less.
    writeFileSync(`${limits.ledgerFile}.tmp`, JSON.stringify({ day: today(), spent: String(total) }));
    renameSync(`${limits.ledgerFile}.tmp`, limits.ledgerFile);
  } finally {
    closeSync(fd);
    rmSync(lock);
  }
}
