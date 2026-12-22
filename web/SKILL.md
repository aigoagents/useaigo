---
name: aigo
description: Live perp market data, trend analysis and position checks for crypto and stocks on Hyperliquid, bought per answer from useaigo.com in USDC on Base. Use when the user asks about perp prices, funding, open interest, trend or volatility of a market, or wants the liquidation price, funding cost or fill cost (slippage) of a position or order before sending it. Also covers aigo Guard, which lets an AI ask for trades inside the owner's rules.
---

# aigo

Answers cost real money, a cent or less each, paid from a small wallet on the user's computer.

| Need | MCP tool | Price |
|---|---|---|
| Many markets at once: price, funding, open interest, volume | `aigo_market_data` | $0.005 |
| One market: trend, volatility, who pays funding | `aigo_market_analysis` | $0.01 |
| A planned position: liquidation price, daily funding | `aigo_position_check` | $0.002 |
| A planned order: what it really costs to fill, from the order book | `aigo_order_cost` | $0.003 |
| 20 private tickets that pay for later answers | `aigo_buy_tickets` | $0.02 |
| Wallet address, tickets left, spent today, limits | `aigo_budget` | free |

## If the tools are missing

Ask the user before setting anything up. It needs Node 24 or newer.

1. The user runs `npx useaigo wallet`, which makes a wallet and prints its address. They send it a dollar or two of USDC on Base.
2. Claude Code: `claude mcp add aigo -- npx -y useaigo mcp`. On Windows: `claude mcp add aigo -- cmd /c npx -y useaigo mcp`. Other apps: command `npx`, arguments `-y useaigo mcp`.
3. Restart the app.

Without MCP, `npx useaigo prices` shows the prices for free, and `npx useaigo run --coin ETH --side long --leverage 3 --margin 100` buys an analysis and a position check for $0.012.

## Using it well

- Buy only what the question needs. For one known market, skip `aigo_market_data`.
- Reuse an answer you already bought in this conversation if it is a few minutes old. Each answer has an `asOf` time.
- A plain name means crypto when both exist: `STX` is Stacks, `xyz:STX` is Seagate stock.
- Quote the numbers as given, with their time. They are estimates and information, not advice. Do not tell the user to buy or sell.
- A mistake in the request, such as an unknown market, costs nothing. Fix it and ask again.

## Privacy

Questions are sealed before they leave the computer. Tickets go further: aigo cannot tell which wallet bought them. Offer `aigo_buy_tickets` when the user cares about that, and let some time pass before spending them. Do not call it anonymous: it hides the user among other ticket buyers, and network addresses still show.

## Money rules

- Never open, print or copy the wallet file in `~/.aigo` or its key.
- Never raise `MAX_USD_PER_DAY` or `MAX_USD_PER_CALL`, clear `AGENT_STOP`, or edit the spending ledger to get past a refusal. Tell the user which limit was reached.

## aigo Guard

`aigo_guard_status`, `aigo_guard_open` and `aigo_guard_close` ask for real trades on the user's Hyperliquid account. It is open to invited wallets only.

- Use them only when the user asks for trading in this conversation. Call `aigo_guard_status` first and stay inside its rules.
- Before the user moves money between their trading account and another address, `aigo_guard_tie_check` says if that ties the two together in public. It is free.
- Every opening needs a stop loss and an honest reason the user can read.
- The user starts Guard with `npx useaigo guard` and approves requests on its page. Never open that page, ask for its link, or approve on their behalf.
- After an unclear answer, check `aigo_guard_status` before trying again. The order may have been sent.
