---

name: build
description: Write code against Callside's TypeScript SDK (@callside/sdk) or REST API. Use when the user wants to scaffold, explain or debug a Callside integration, give an agent Callside market tools through the Vercel AI SDK, LangChain.js or the OpenAI Agents SDK, call the REST API or its OpenAPI spec, or understand why a stock token is on hold.
argument-hint: "[ai-sdk | langchain | openai-agents | rest | holds]"
allowed-tools: WebFetch(domain:docs.callsidetrading.com)
---

# Build on Callside

Callside lets an agent trade Robinhood stock tokens on Robinhood Chain inside limits its owner sets. `@callside/sdk` is its TypeScript client. It is published as source at https://github.com/callsidetrading/sdk with no npm release, so treat any npm package by that name as unverified.

The handbook at https://docs.callsidetrading.com is the reference, and it changes. Fetch the page for the task before you write code, and use its commands, pinned SDK revision and package versions exactly as published. Don't work from memory. Every page has a Markdown version at its path plus `index.md`, such as https://docs.callsidetrading.com/developers/sdk/index.md, and https://docs.callsidetrading.com/llms.txt lists them all.

## Where to look

Paths are on https://docs.callsidetrading.com.

| Task                                                            | Page                        |
| --------------------------------------------------------------- | --------------------------- |
| Install the SDK from source and make a first request            | /developers/quickstart/     |
| Client methods for tokens, quotes, orders and limits            | /developers/sdk/            |
| Tools for the Vercel AI SDK (`@callside/sdk/ai`)                | /developers/vercel-ai-sdk/  |
| Tools for LangChain.js (`@callside/sdk/langchain`)              | /developers/langchain/      |
| Tools for the OpenAI Agents SDK (`@callside/sdk/openai-agents`) | /developers/openai-agents/  |
| REST endpoints for any language                                 | /developers/rest/           |
| OpenAPI 3.1 spec, for Postman, Bruno or a generated client      | /openapi.json               |
| Keys and wallet signatures                                      | /developers/authentication/ |
| Placing, approving and recovering orders                        | /developers/orders/         |
| Error codes, retries and rate limits                            | /developers/errors/         |
| Sessions, reference prices and holds                            | /trading/execution/         |
| Connecting an assistant to an account over MCP                  | /assistants/connect/        |

The repository's `examples/` folder has a runnable offline example for each adapter, and its `API.md` documents endpoints and common error codes.

## Scaffold an integration

If the user named a topic, start there. Otherwise look for `ai`, `@langchain/core` or `@openai/agents` in the project's dependencies and pick the matching adapter, or ask.

1. Fetch the topic's page and follow its install steps, including the pinned revision.
2. Start with public market reads. A client given only the origin `https://callsidetrading.com`, with no key, can list tokens and read one token. Each adapter's `callsideTools(client)` gives the model two tools built on those reads, `listTokens` and `getToken`, and nothing that trades.
3. Run the adapter's offline example from the SDK checkout to show it working with no key or network.
4. Add account reads or orders only when the user asks, following /developers/orders/.

## Explain holds

A token can show a price and still be on hold. Before quoting, check the token's `tradable` and `hold`. `hold.code` says why, and `hold.message` is text you can show a person. The framework tools flatten this into `holdCode`. Codes include `market_closed`, `no_reference` (no live reference price), `sources_disagree`, `issuer_paused`, `corporate_action`, `halted_by_callside` and `not_listed`. Fetch /trading/execution/ for the rules behind them.

An order can be `held` too, which is a separate state. It can wait up to 24 hours for trading to resume and is checked again before it fills. /developers/orders/ covers it.

A price, `tradable` and `hold` describe the market. None of them says whether a particular account may trade or whether an order will fill.

## Rules

- Never place, sign, approve or cancel an order, and never run code that does. Write order code only when the user asks, behind an explicit confirmation like the handbook examples use, and leave running it to the user.
- Never ask for, print or commit a Callside key (`cs_key_…`) or a wallet key. Read keys from environment variables such as `CALLSIDE_KEY` that the user sets.
- Run only public market reads yourself. They need no key.
- This plugin doesn't connect Claude Code to a Callside account. For that, point the user to /assistants/connect/.
