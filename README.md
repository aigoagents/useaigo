# aigo

**Your agents see the market. You set the limits.**

aigo sells perp market answers to AI agents, a cent or less each, paid per request in USDC on Base with [x402](https://www.x402.org). No account and no API key. It covers crypto and stocks on Hyperliquid.

This repository holds everything that runs on **your** computer: the buyer agent, the SDK, the MCP server, the Claude skill and aigo Guard. It touches your wallet, so you should be able to read it. The code of the website and its server is not here.

[Website](https://useaigo.com) · [Docs](https://useaigo.com/docs) · [npm](https://www.npmjs.com/package/useaigo) · [Roadmap](https://useaigo.com/roadmap)

## Start

```sh
npx useaigo prices   # free, needs no wallet
npx useaigo wallet   # makes a wallet and prints its address
```

Send that wallet a dollar or two of USDC on Base, no more. **Answers cost real money.** Then give it to Claude Code:

```sh
claude mcp add aigo -- npx -y useaigo mcp
```

On Windows, write `cmd /c npx` in place of `npx`. For other apps, the SDK and all settings, see [npm/README.md](npm/README.md).

| Answer | Price |
|---|---|
| Market data: price, funding, open interest, volume | $0.005 |
| Market analysis: trend, volatility, who pays funding | $0.01 |
| Position check: liquidation price, daily funding | $0.002 |
| Order cost: what an order of your size costs to fill | $0.003 |

## What to read first

| Question | File |
|---|---|
| What can it spend, and who can it pay? | `src/budget.ts`, `src/buyer.ts`, `src/shops.ts`, `scripts/build-npm.ts` |
| Where is the wallet's key? | `web/home.ts`, `web/agent.ts` |
| How are questions sealed and answers signed? | `src/seal.ts` |
| How do private tickets work? | `src/tickets.ts`, `src/purse.ts` |
| Which tools does an AI get? | `web/mcp.ts` |
| Who decides about a trade in Guard? | `web/guard-rules.ts`, `web/guard.ts` |
| How are orders sent to Hyperliquid? | `web/orders.ts`, `web/desk.ts` |
| How are the signed record and receipts checked? | `web/record-check.ts`, `web/receipt-check.ts` |
| How does Guard see that two accounts are tied? | `web/footprint.ts`, `src/funding.ts` |

## Build and test

Needs Node 24 or newer. The tests need no wallet and never touch the real exchange.

```sh
npm ci
npm test
npm run typecheck
npm run build   # builds the npm package into npm/
```

## Good to know

- aigo Guard trades real money, is new, has had no outside audit and is open to invited wallets only. No real order has gone through it yet.
- The wallet file in `~/.aigo` is not encrypted. Keep only small amounts in it, and never post it, or its key, in an issue.
- The post-quantum code comes from [noble](https://github.com/paulmillr/noble-post-quantum), which has had no outside audit yet. Neither has our use of it.
- News: [@useaigo on X](https://x.com/useaigo).
- Market information only, not financial advice. Not affiliated with Hyperliquid, Coinbase or Anthropic.

MIT license
