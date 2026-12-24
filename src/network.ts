/** One number for the web, the package and the MCP servers. */
export const VERSION = "1.0.0";
export interface Chain {
  live: boolean; // true means real money
  network: `eip155:${number}`;
  name: string;
  usdc: `0x${string}`; // 6 decimals on both chains
  currency: string;
  explorer: string;
  rpc: string; // the official public node, for single transactions, also asked by browsers
  logsRpc: string; // a public node that searches many blocks at once
  pastRpcs: readonly string[]; // public nodes that remember every block, asked in this order until one answers
  simRpcs: readonly string[]; // public nodes that can try transactions without sending them, empty where aigo has no use for it
  nearLogs: readonly string[]; // public nodes that give old events for a hundred blocks at a time
  agents: `0x${string}`; // the ERC-8004 identity registry
}

export const CHAINS = {
  "base-sepolia": {
    live: false, network: "eip155:84532", name: "Base Sepolia", currency: "test USDC",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", explorer: "https://sepolia.basescan.org", rpc: "https://sepolia.base.org", logsRpc: "https://base-sepolia-rpc.publicnode.com", pastRpcs: ["https://sepolia.base.org", "https://base-sepolia.drpc.org"], simRpcs: [], nearLogs: [], agents: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  },
  base: {
    live: true, network: "eip155:8453", name: "Base", currency: "USDC",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", explorer: "https://basescan.org", rpc: "https://mainnet.base.org", logsRpc: "https://base-rpc.publicnode.com", pastRpcs: ["https://base-mainnet.public.blastapi.io", "https://mainnet.base.org", "https://base.drpc.org"], simRpcs: ["https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://base.drpc.org"], nearLogs: ["https://base.drpc.org"], agents: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  },
} as const satisfies Record<string, Chain>;

/** Testnet unless AIGO_NETWORK says "base" exactly. A typo stops the program instead of picking a chain. */
export function chooseChain(value: string | undefined): Chain {
  const key = value?.trim() || "base-sepolia";
  if (!Object.hasOwn(CHAINS, key)) throw new Error(`AIGO_NETWORK must be base-sepolia or base, not "${key}"`);
  return CHAINS[key as keyof typeof CHAINS];
}

/** For searching a token's transfers in the logs: the event, and an address as the logs write it. */
export const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
