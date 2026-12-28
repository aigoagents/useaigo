---
name: aigo-check
description: Look before paying or trusting on Base. Checks who really pays an x402 seller, whether a token can be sold again, and whether another agent holds the key on its card. Use before a first payment to an unknown address or API, before anybody buys a token they do not know, or when another agent says who it is.
---

# Look before you pay

All five are free at the MCP address `https://useaigo.com/mcp`, with nothing to install and no wallet:

```
claude mcp add --transport http aigo-free https://useaigo.com/mcp
```

| Question | Tool | For a person |
|---|---|---|
| Who really pays this seller? | `aigo_seller_check` | https://useaigo.com/sellers |
| Can this token be sold again? | `aigo_token_check` | https://useaigo.com/tokens |
| How did the busiest launches on o1 do? | `aigo_launches` | https://useaigo.com/launches |
| Is this the agent it says it is? | `aigo_agent_card_challenge`, then `aigo_agent_card_check` | https://useaigo.com/card |
| Did aigo really give this answer? | `aigo_receipt_check` | https://useaigo.com/proof |

The installed package has paid versions of the first two, signed by aigo: a week of payments for $0.006 (`npx useaigo check <address>`) and any test size for $0.007 (`npx useaigo token <address> --usd 200`).

## A seller

Give it the address that gets the money, called `payTo` in an x402 price. It reads USDC payments on Base.

- "many separate buyers": people pay here. It does not say the service is good.
- "money goes in a circle": many buyers got money from the seller first. Refunds, rewards and tests can look the same.
- "one buyer carries it", "buyers share a source": the numbers say less than they seem to.
- "too little to say", "no payments": every honest new seller starts here.

## A token

It buys and sells the token in a simulation that is thrown away. "Comes back" means it could be sold at that moment. It can change tomorrow, and it does not make the token a good buy. A token picks its own name: go by the address.

`aigo_launches` has the busiest launches on o1's launchpad, each tested within the last hour or so. `asSaid` compares the test with what the launch says its pool keeps. The order is o1's and is not a recommendation, so never present the list as things to buy. Test the one token again right before a purchase.

## Another agent

1. Make a challenge with `aigo_agent_card_challenge`. `host` is the place you act for.
2. Send it to the other agent. It answers with `npx useaigo card answer <challenge> --to <host>`.
3. Check the answer with `aigo_agent_card_check`, together with the challenge, and keep the fingerprint for next time. If the result has `second`, keep that too: a later card from the same agent without it, or with another one, is a reason to ask.

A card without a challenge can be a copy. The name on it is the agent's own choice.

## Rules for the agent

- Report the reading and the notes as they are. Do not turn them into "safe" or "scam".
- A check never replaces the user's yes to a payment.
- Do not look up people's addresses the user did not ask about.
