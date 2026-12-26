// A USDC payment that carries a number of our own choice. USDC takes every number once per wallet and writes it down for good.
import { x402Client } from "@x402/fetch";
import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmScheme as ExactEvmServer } from "@x402/evm/exact/server";
import type { LocalAccount } from "viem";
import { reserve, unitsToUsd, type Limits } from "./budget.ts";
import type { Chain } from "./network.ts";
import { clean } from "./text.ts";

/** The library picks the number itself, so it is swapped both in what the wallet signs and in what is sent. */
export function schemeWith(account: LocalAccount, nonce?: `0x${string}`): ExactEvmScheme {
  if (!nonce) return new ExactEvmScheme(account);
  const scheme = new ExactEvmScheme({ address: account.address, signTypedData: (m) => account.signTypedData({ ...m, message: { ...m.message, nonce } } as Parameters<typeof account.signTypedData>[0]) });
  const own = scheme.createPaymentPayload.bind(scheme);
  scheme.createPaymentPayload = async (...args) => {
    const made = await own(...args), { authorization } = made.payload as { authorization?: { nonce: string } };
    if (!authorization) throw new Error("This kind of payment cannot carry a number");
    authorization.nonce = nonce;
    return made;
  };
  return scheme;
}
export interface Sending { chain: Chain; payTo: string; units: bigint; nonce: `0x${string}`; about: { url: string; description: string }; facilitator: string | FacilitatorClient }
/** `quiet` means that nobody said what became of it. Base knows, because the number is either used or not. */
export type Sent = { state: "sent"; transaction: string } | { state: "refused"; why: string } | { state: "quiet" };
/** Pays another wallet straight from ours, inside the owner's limits. A payment service sends it to Base. It cannot change the receiver, the amount or the number, because all three are signed. */
export async function sendCarrying(s: Sending, account: LocalAccount, limits: Limits): Promise<Sent> {
  const { chain } = s, service = typeof s.facilitator === "object" ? s.facilitator : new HTTPFacilitatorClient({ url: s.facilitator, timeoutMs: 45_000 });
  const bank = new x402ResourceServer(service).register(chain.network, new ExactEvmServer());
  await bank.initialize().catch(() => { throw new Error("The payment service did not answer. Nothing was paid"); });
  if (!bank.getSupportedKind(2, chain.network, "exact")) throw new Error(`The payment service does not take payments on ${chain.name}. Nothing was paid`);
  const [quote] = await bank.buildPaymentRequirements({ scheme: "exact", price: unitsToUsd(s.units), network: chain.network, payTo: s.payTo, maxTimeoutSeconds: 120 });
  if (!quote || quote.payTo.toLowerCase() !== s.payTo.toLowerCase() || BigInt(quote.amount) !== s.units) throw new Error("The payment could not be prepared. Nothing was paid");
  const no = reserve(quote, { ...limits, allowedPayTo: [s.payTo] });
  if (no) throw new Error(`Payment refused: ${no}`);
  const client = new x402Client().register(chain.network, schemeWith(account, s.nonce));
  const paid = await client.createPaymentPayload({ x402Version: 2, resource: { ...s.about, mimeType: "application/json" }, accepts: [quote] });
  const good = await bank.verifyPayment(paid, quote).catch(() => undefined);
  if (!good) return { state: "quiet" };
  if (!good.isValid) return { state: "refused", why: clean(good.invalidReason, 100) || "no reason given" };
  const done = await bank.settlePayment(paid, quote).catch(() => undefined);
  if (!done) return { state: "quiet" };
  if (!done.success) return { state: "refused", why: clean(done.errorReason, 100) || "no reason given" };
  return /^0x[0-9a-f]{64}$/i.test(done.transaction) ? { state: "sent", transaction: done.transaction } : { state: "quiet" };
}
