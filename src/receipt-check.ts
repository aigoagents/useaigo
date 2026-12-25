import { recoverTypedDataAddress } from "viem";

/** A receipt as x402's "offer-receipt" extension writes it: aigo's signature under what was delivered, to whom and when. */
export interface Receipt {
  format: string;
  payload: { version: number; network: string; resourceUrl: string; payer: string; issuedAt: number; transaction: string };
  signature: `0x${string}`;
  /** aigo's ML-DSA-65 signature under the same words. Receipts from before version 1.2 have none. */
  second?: string;
}
const string = (name: string) => ({ name, type: "string" }), number = (name: string) => ({ name, type: "uint256" });
const Receipt = [number("version"), string("network"), string("resourceUrl"), string("payer"), number("issuedAt"), string("transaction")];

/** Who signed it. Any change to the receipt gives a different address. */
export function receiptSigner(r: Receipt): Promise<`0x${string}`> {
  const p = r.payload;
  return recoverTypedDataAddress({
    domain: { name: "x402 receipt", version: "1", chainId: 1 }, types: { Receipt }, primaryType: "Receipt",
    message: { ...p, version: BigInt(p.version), issuedAt: BigInt(p.issuedAt) }, signature: r.signature,
  });
}
