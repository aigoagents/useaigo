import { appendFileSync } from "node:fs";
import path from "node:path";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { reserve, unitsToUsd, type Limits } from "./budget.ts";

export const receiptsFile = (limits: Pick<Limits, "ledgerFile">) => path.join(path.dirname(limits.ledgerFile), "receipts.jsonl");

/** A fetch that can pay, but only inside the limits. The limits live in code, not in a prompt. */
export function createBuyer(baseUrl: string, privateKey: `0x${string}`, limits: Limits, log: (line: string) => void = () => {}) {
  const client = new x402Client()
    .register(limits.chain.network, new ExactEvmScheme(privateKeyToAccount(privateKey)))
    .onBeforePaymentCreation(async ({ selectedRequirements: q }) => {
      const refusal = reserve(q, limits);
      if (refusal) return { abort: true, reason: `Payment refused: ${refusal}` };
      log(`Paying ${unitsToUsd(BigInt(q.amount))} ${limits.chain.currency}`);
    });
  const payingFetch = wrapFetchWithPayment(fetch, client);

  return async function buy(path: string): Promise<{ data: any; transaction: string | undefined; receipt: any }> {
    const url = new URL(path, baseUrl);
    if (url.origin !== new URL(baseUrl).origin) throw new Error("The agent only buys from its configured server");
    const res = await payingFetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    const receipt = res.headers.get("PAYMENT-RESPONSE");
    const settled = receipt ? decodePaymentResponseHeader(receipt) : undefined;
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      const required = res.headers.get("PAYMENT-REQUIRED");
      const detail = settled?.errorReason ?? body.error ?? (required ? JSON.parse(atob(required)).error : undefined);
      throw new Error(`${url.pathname} answered ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    const proof = (settled?.extensions?.["offer-receipt"] as { info?: { receipt?: unknown } } | undefined)?.info?.receipt;
    // Kept beside the spending record. The answer is already paid for, so a full disk must not lose it.
    if (proof) try { appendFileSync(receiptsFile(limits), `${JSON.stringify(proof)}\n`, { mode: 0o600 }); } catch { log("The receipt could not be saved"); }
    return { data: await res.json(), transaction: settled?.transaction, receipt: proof };
  };
}
