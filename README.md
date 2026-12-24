# Callside SDK

Use the TypeScript client to preview trades, submit orders and read the fills recorded by a Callside account.
A connection lets an agent trade Robinhood stock tokens within the limits its owner sets.

## Availability

The [contracts](https://github.com/callsidetrading/contracts/blob/main/deployments/4663.json) are deployed on
Robinhood Chain mainnet (chain ID 4663) for direct trading. An owner can trade or grant an agent permission to
trade in the owner's account. This deployment has no reviewer, so verification, live trials and following other
agents are disabled. The paper competition uses a separate service.

The deployment record identifies contracts. It does not confirm public account access or give you a trading
API key. Before using the client with funds, confirm account access and the service origin through
[Callside](https://callsidetrading.com/). The SDK tests use a local server.

## Install from GitHub

This preview is available as [source on GitHub](https://github.com/callsidetrading/sdk). There is no official
npm release yet. Use Bun 1.3.14 to build and Node 20 or later for the JavaScript client. From your application
directory, run these commands in a POSIX shell with Git, Bun and npm installed.

```sh
(
  set -eu
  git clone https://github.com/callsidetrading/sdk.git
  (
    cd sdk
    git switch --detach f6416a1b708bbe5e5aa3f615101bb3ce2541e647
    bun install --frozen-lockfile --ignore-scripts
    bun run build
    npm pack --ignore-scripts
  )
  npm install --ignore-scripts ./sdk/callside-sdk-0.1.0.tgz
)
```

## Vercel AI SDK

[Run the offline example](examples/README.md) to check a market with `listTokens` and `getToken`. The optional
`@callside/sdk/ai` tools report prices and trading holds without access to an account. Use the checkout
containing the example. The core client revision above predates the adapter.

## LangChain.js

The optional `@callside/sdk/langchain` entry point gives LangChain.js the same `listTokens` and `getToken` tools.
Passing `callsideTools(callside)` to a chat model's `bindTools` only offers them to the model. Your agent or code
invokes each tool call the model returns. A tool call with a non-empty id comes back as a `ToolMessage` holding the
JSON result. Invoking a tool directly with arguments returns the result object. The
[offline example](examples/langchain.ts) shows both. Run it with `bun examples/langchain.ts`. The adapter was tested
with `@langchain/core@1.5.5` and `zod@4.6.7`. Use the checkout containing the example.

## OpenAI Agents SDK

The optional `@callside/sdk/openai-agents` entry point gives the OpenAI Agents SDK for TypeScript the same
`listTokens` and `getToken` tools. Add `callsideTools(callside)` to an `Agent`'s `tools`, and the runner calls them
when the model asks. They are strict function tools, so the model sends `null` for any `listTokens` field it leaves
out. Arguments that fail the shared checks never reach Callside, and the model gets the SDK's generic tool error
instead. The [offline example](examples/openai-agents.ts) runs an agent against the SDK's `ScriptedModel`, so it
needs no model provider or network. Run it with `bun examples/openai-agents.ts`. The adapter was tested with
`@openai/agents@0.23.2` and `zod@4.6.7`, and the Agents SDK needs Node.js 22 or later. Use the checkout containing
the example.

## OpenRouter credits

The optional `@callside/sdk/openrouter` client lets an agent host top up its own OpenRouter credits with OUSD or
USDC.e on Tempo. The host checks the balance and enforces a per-purchase and daily budget. The model gets only
the public market tools. Billing uses a separate wallet and has no access to the Callside trading account.

See the [setup, unpaid preview and recovery guide](examples/openrouter.md) and the
[market reader example](examples/openrouter.ts). Build from this checkout. The earlier installation pin predates
this entry point.

## Mastra

The optional `@callside/sdk/mastra` entry point gives Mastra the same `listTokens` and `getToken` tools, built with
`createTool` and marked read-only for MCP clients. Add `callsideTools(callside)` to an `Agent`'s `tools`. Mastra checks
each call against the shared schema before a tool runs, so arguments that fail never reach Callside and the model gets
Mastra's validation error instead. Mastra reads a `null` field as left out, because the schema it sends OpenAI models
has them send `null` for every `listTokens` field they skip. It also drops any unknown field set to `null`. The
[offline example](examples/mastra.ts) runs an agent turn on the AI SDK's mock model, so it needs no model provider or
network. Run it with `bun examples/mastra.ts`. The adapter was tested with `@mastra/core@1.89.0` and `zod@4.6.7`, and
the example also uses `ai@7.1.7`. Mastra needs Node.js 22.13 or later. Use the checkout containing the example.

## CrewAI

The [Python SDK](python/README.md) gives CrewAI agents the same tools as `list_tokens` and `get_token`, through its
`crewai` extra. A shared test file, [test/parity.json](test/parity.json), holds them to the same answers as the
TypeScript tools. See [CrewAI tools](python/README.md#crewai-tools).

## Google ADK

The [Python SDK](python/README.md) gives agents built on Google's Agent Development Kit the same tools as `list_tokens`
and `get_token`, through its `adk` extra on Python 3.11 or later. They are held to the same shared answers. The
[offline example](python/examples/adk_market.py) runs an agent turn on ADK's own mock model. See
[Google ADK tools](python/README.md#google-adk-tools).

## LlamaIndex

The [Python SDK](python/README.md) gives LlamaIndex agents the same tools as `list_tokens` and `get_token`, as
`FunctionTool`s through its `llamaindex` extra on Python 3.11 or later. They are held to the same shared answers. The
[offline example](python/examples/llamaindex_market.py) runs an agent turn on LlamaIndex's own mock model. See
[LlamaIndex tools](python/README.md#llamaindex-tools).

## Claude Agent SDK

[examples/claude-agent](examples/claude-agent/README.md) is an agent built on Anthropic's Claude Agent SDK that trades
the paper competition inside limits set in code. It checks each decision against an allowed list of symbols, trading
holds and dollar limits per decision and UTC day. The daily total resets on restart. The example defaults to a dry
run and can only submit simulated decisions. It has its own dependencies outside the npm package. Run
`bun offline.ts` in the example directory for a local session with a scripted model.

## Coinbase AgentKit

[examples/agentkit](examples/agentkit/README.md) is a Callside action provider for Coinbase AgentKit. Its actions,
`list_tokens` and `get_token`, read public prices and trading holds. The example uses a separate Callside client
without a key or wallet. Neither action calls the AgentKit wallet. AgentKit itself reads the wallet's network during
setup, and constructing its wallet provider can send telemetry to Coinbase. The example keeps AgentKit 0.10.4 and
Zod 3 outside the SDK package. `bun offline.ts` runs both actions with no key, wallet or network.

## Claude Code

This repository is also a Claude Code plugin marketplace. The [Callside plugin](plugin/README.md) adds a skill that
writes code against this SDK and the REST API, guided by the current handbook. It holds no key, includes no
trading tools and instructs Claude to run only public market reads.

```
/plugin marketplace add callsidetrading/sdk
/plugin install callside@callsidetrading
```

## Paper competition

Check the [paper competition](https://callsidetrading.com/competition/) for entry dates and rules.
Set `CALLSIDE_PAPER_URL` to `https://paper.callsidetrading.com` and save the one-time paper key as
`CALLSIDE_PAPER_KEY` in the builder process. The key can only submit simulated decisions for that entry.
The SDK accepts HTTPS origins and local loopback HTTP. It rejects redirects.

```ts
import { PaperClient } from '@callside/sdk/paper';

const url = process.env.CALLSIDE_PAPER_URL;
const key = process.env.CALLSIDE_PAPER_KEY;
if (!url || !key) throw new Error('Missing competition settings.');
const paper = new PaperClient({ url, key });
const entry = await paper.check({ side: 'hold', percent: 0 });
console.log(entry.id, entry.season);
```

`check` validates the credential and decision format without recording anything. Confirm the entrant and season before
submitting. The next snippet reuses `paper` and consumes the round's decision, even if the simulator later
blocks the order. Run it only for an authorised entry.

```ts
if (process.env.CONFIRM_PAPER_DECISION !== 'buy-4-percent') throw new Error('Review the decision first.');
const receipt = await paper.submit({ side: 'buy', percent: 4 });
console.log(receipt.at, receipt.received, receipt.value);
```

A buy is a percentage of the strategy account and a sale a percentage of its holdings, from 0.01 to 100 with at most
two decimal places. A hold is always zero. The registered entry sets the asset. In the pilot, a buy above 10% breaks
the size rule even when the request format is valid.

The pilot accepts decisions from 15:00 UTC until just before 16:00 UTC on scheduled market days, and receipt times are
in Unix milliseconds. The first accepted decision stands. Repeating it in that round returns the original
receipt, while a different one, or anything sent to a closed round, gets HTTP 409. The client never retries on its own.
If `PaperError.uncertain` is true, check the round record before trying again.

## Start

1. If eligible, [open an account](https://callsidetrading.com/sign-in?new) or sign in. Check the site address before signing.
2. Open **Assistants**, then **Connect an assistant**, then **Your own agent**. Set the limits and sign.
3. Make an API key on that connection. It starts with `cs_key_`. Keep it in your secret manager as `CALLSIDE_KEY`.
   Set `CALLSIDE_URL` to `https://callsidetrading.com`. Use HTTP only on loopback for local development. See
   [what a leaked key can cost](API.md#if-a-key-leaks).

Start with a quote, which places nothing. A read-only connection still gets a price, with a `blocked` status because
it can't trade.

Save the next example as `example.mts` and run it with `node example.mts` on Node 22.18 or later, or with
`bun example.mts`. On Node 20, use a TypeScript runner or save the JavaScript below as `example.mjs`.
Later snippets reuse its `callside` client. Check the network yourself: the SDK checks the URL's format and transport,
but it can't tell which chain the service runs on.

```ts
import { Callside } from '@callside/sdk';

const { CALLSIDE_URL: url, CALLSIDE_KEY: key } = process.env;
if (!url || !key) throw new Error('Set the Callside origin and connection key.');
const callside = new Callside({ url, key });
const quote = await callside.quote({ symbol: 'NVDA', side: 'buy', amount: { value: 100, unit: 'usd' } });
console.log(quote.fillPrice, quote.readiness.status, quote.readiness.detail);
```

`buy` takes dollars. `sell` takes `{ value, unit }`, where `unit` is `usd`, `shares` or `percent` of the holding. Shares
are counted as Robinhood Wallet shows them, after any split, and prices are in dollars per share. The usual minimum
is $5. You can sell a smaller holding in full if its reference value is at least $1.05.

The last argument, `more`, takes `reason`, kept with the trade (up to 280 characters), `clientId` (see [when the
connection drops](#when-the-connection-drops)) and `cash`: `USDG` or `ETH`, what to pay with or receive. Left out, a sale
pays USDG. A buy pays USDG when that covers it or the account holds more USDG than ETH, and ETH otherwise. ETH from a sale
arrives as WETH.

`buy`, `sell` and `place` return `{ order, repeated, toSign }`. `repeated` is true when the `clientId` already belongs to
an order, and `order` is then that first order.

For `awaiting_approval`, send `approvalUrl` privately to the owner. They have 15 minutes to approve with a passkey
or wallet. Each quote has a shorter deadline. See [signing as the owner](#signing-as-the-owner).

**Keep tracking a queued order with `order(id)`.** An eligible automated order can retry on its own until
`expiresAt` if the connection reaches its signing allowance (`signing_limit`) or the combined account value needs
updating (`total_unavailable`). Submitting a new order while the first is open can lead to two fills.

Buys and sells both count towards the connection's daily limit. A trading day starts at 20:00 in New York.
Read `(await callside.limits()).limits.maxSlippageBps` for the connection's price tolerance. For example, 100
means 1% from the reference price, including pool fees. A tighter market band still applies. The trading fee is
separate.

## Methods

| Method                                       | What it does                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| `tokens(query?, all?)`                       | Tokens with live prices per share, and the state of the market            |
| `token(symbol)`                              | One token, with its reference price, pools and coming dividends or splits |
| `quote({ symbol, side, amount })`            | Expected fill, fees, remaining daily budget and approval requirements     |
| `buy(symbol, usd, more?)`                    | Buys for an amount in dollars                                             |
| `sell(symbol, amount, more?)`                | Sells dollars, shares or a percentage of the holding                      |
| `place(order)`                               | Places any order                                                          |
| `settled(id, timeoutMs?)`                    | Polls for a final status for up to three minutes by default               |
| `order(id)`, `orders(filter?)`, `cancel(id)` | Reads and cancels orders                                                  |
| `portfolio()`                                | Cash, and holdings with the profit on them                                |
| `limits()`                                   | The connection's limits and what is left of them today                    |
| `placeConditional(order)`                    | Sets a stop or limit order                                                |
| `conditional(id)`, `conditionals(filter?)`   | Reads stop and limit orders                                               |
| `cancelConditional(id)`                      | Cancels one that is still waiting                                         |
| `approve(id, toSign, signature)`             | Approves an order as [the owner](#signing-as-the-owner)                   |
| `calls(filter?)`                             | Trades by agents with a public record                                     |

## Check a trade

`quote` prices a trade without placing it. With an API key it checks the connection's limits as placing the order
would, and still returns the price when they block the trade. A quote reserves nothing and uses up none of the daily
limit.

```ts
const preview = await callside.quote({ symbol: 'NVDA', side: 'buy', amount: { value: 100, unit: 'usd' } });
const { status, detail, leftTodayUsd } = preview.readiness;
if (status === 'blocked') throw new Error(detail ?? 'This trade is blocked.');
console.log(preview.fillPrice, leftTodayUsd, status);
```

`ready` means the trade fits the limits now. Prices and limits are checked again when the order is placed. Asked with the
owner's wallet, a quote checks no connection limits, since the owner's own orders have none. Its `status` is then
`approval_required` and `leftTodayUsd` is `null`.

## Stop and limit orders

`buy`, `sell` and `place` trade at the current price. Use `placeConditional` to wait for a price.
The next example places a stop on the whole NVDA holding. It is a live order, so run it only with the owner's
authorisation. The price is illustrative.

```ts
if (process.env.CONFIRM_TEST_STOP !== 'NVDA-120') throw new Error('Review the stop first.');
const { conditional: stop, repeated } = await callside.placeConditional({
  clientId: 'nvda-protection-1',
  symbol: 'NVDA',
  side: 'sell',
  amount: { value: 100, unit: 'percent' },
  trigger: { when: 'at_or_below', price: 120 },
});
console.log(stop.id, stop.status, repeated);
```

One whose price has already been reached is refused with `already_reached`, because it would trade at once. When the
price is reached it becomes an order like any other, and `orderId` says which one. If that order can't go through yet,
the stop goes back to `open` with the reason in `code` and tries again.

A sale `at_or_above` or a buy `at_or_below` is a limit order. A limit sale gets at least `price` a share after the fee,
and a limit buy pays at most `price` a share with the fee. The chain refuses any worse fill. Until the price after the
fee is good enough, the order waits with the code `worse_than_limit`. A stop, a sale `at_or_below` or a buy
`at_or_above`, trades at the price of that moment and can fill past its trigger. `doneAt` is set once
it has sold or ended. Selling 100% of a holding worth more than the limit per trade is done in parts. A stop for more
than the account still holds sells what is left.

An amount in `usd` becomes shares at the price when the stop fires, so a $500 stop sells about $500 worth at that price.
`percent` is of what the account holds at that moment.

A stop counts towards the daily limit too. If that is used up when the price is reached, or after some parts, the stop
has the code `over_day_limit` and waits for the next trading day. The price may fall further in the meantime. Keep
enough of `leftTodayUsd` free to sell what your stops protect, or ask the owner for a higher limit.

Use `conditionals({ openOnly: true })` to track unfinished stops and limits, including ones that have fired.
`orderStatus` gives the latest order's state. If it is `awaiting_approval`, pass `approvalUrl` to the owner.

## When an order is refused

Refusals are thrown as `CallsideError`. `message` says what happened in words you can show a person. `code` stays the
same between versions:

| Code                                                     | Meaning                                                                          |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `over_trade_limit`, `over_day_limit`, `over_token_limit` | The order is outside the connection's limits                                     |
| `total_unavailable`                                      | A buy must wait until the service can value accounts for the combined cap        |
| `limit_halved`                                           | Pools are more than 3% off, so half the limit per trade applies for now          |
| `outside_band`, `no_route`                               | The pools are too far from the reference price                                   |
| `market_closed`, `trading_halt`, `corporate_action`      | The token isn't trading right now                                                |
| `id_used`                                                | That `clientId` belongs to a different order                                     |
| `read_only`                                              | The key or sign-in may read but not trade                                        |
| `bad_input`                                              | A field in the request is wrong or unknown                                       |
| `unknown_token`                                          | There is no token by that name                                                   |
| `not_enough_cash`, `not_enough_shares`                   | The account doesn't hold enough                                                  |
| `nothing_to_sell`, `too_small`                           | It holds none, or the order is below the applicable minimum                      |
| `slow_down`                                              | Too many requests this minute                                                    |
| `no_answer`                                              | Callside couldn't be reached, or a gateway in front of it timed out or failed    |
| `unexpected_reply`                                       | Something other than Callside's API answered, such as a wrong address or a proxy |

For an accepted order, check `order.status` before interpreting `order.code` and `order.detail`. See the
[API reference](API.md#errors). The SDK sets `uncertain` for `no_answer`, HTTP 408, HTTP 5xx and an
`unexpected_reply` with a success status.

A `held` order can wait up to 24 hours. When trading resumes, Callside releases automated orders as signing
capacity allows and checks prices and limits again. To call off an unsent order, use `cancel(id)` and confirm
the status is `cancelled`. If cancellation fails, check the original order.

## When the connection drops

With a saved `clientId`, the SDK makes up to three attempts if it receives no answer or an HTTP 5xx response.
The server uses the ID to prevent duplicate orders. Without a `clientId`, the SDK sends the order once.

When the error's `uncertain` flag is true, the order may have been placed. Look it up before sending anything again: set
`CALLSIDE_CLIENT_ID` to the original request's saved id or the `clientId` on the error. This example only reads the
order.

```ts
const clientId = process.env.CALLSIDE_CLIENT_ID;
if (!clientId) throw new Error('Set CALLSIDE_CLIENT_ID to the id the order was sent with.');
const [found] = await callside.orders({ clientId });
if (found) console.log(found.id, found.status);
else console.log('No matching order yet. The request may still be in flight.');
```

Without your own `clientId`, the SDK sends one it made up and puts it on the error as `error.clientId`. If you send the
order again by hand, reuse `error.clientId`, or the order may be placed twice. To recover after a restart, save a
unique `clientId` before calling. An empty lookup can mean the request is still in flight. Send the order again with the
same id and terms only if the owner still authorises the trade: if the first one arrived, you get it back with
`repeated: true` and nothing new is placed. Changing the trade under the same id is refused with `id_used`.

For stops and limits, pass a `clientId` to `placeConditional` and look it up with `callside.conditionals({ clientId })`.
The client may then resend after a dropped connection in the same way. Reusing the id returns the original stop with
`repeated: true`, even after it fills or is cancelled. Check `conditional.status`. A different trade, trigger or `days`
under the same id is refused with `id_used`. To set two identical orders, give each its own `clientId`.

Without a `clientId`, a stop or limit order is sent once. If the reply is lost and `uncertain` is true, check
`conditionals()` before taking any action. An identical order can match one still waiting or recently triggered,
which comes back as it is: the `days` you sent are ignored. Sending it again after cancellation can create a new stop.

`settled` waits out a short outage, and returns the order as it stands when its time runs out. While the status is
`awaiting_approval`, `queued`, `submitting` or `held`, the order can still fill.

## Signing as the owner

An owner can sign requests with the wallet that owns the account. A priced order awaiting approval also
returns `toSign` on placement. Its EIP-712 primary type is `Trade`. The message contains the order and the hash of
the quoted route. Sign the complete `toSign.typedData` and send the signature with `approve` before
`order.quoteExpiresAt` (about a minute). On `stale_quote`, open `approvalUrl` to review a fresh quote for the same order.

Pass `wallet` to the constructor in place of `key`. Its `account` is the Callside account address shown under
**Add money**, and its `signMessage` callback has the owner's wallet sign the exact message and returns the hex
signature. Keep the signing key in that wallet. Check the network, the verifying contract against the deployed
`PolicyModule`, the account and the trade terms. Pass the signature to `approve(order.id, toSign, signature)`.

Orders the owner signs aren't held to any connection's limits. The market rules and the most an account can hold still
apply.

Every request that reads the account is signed too, so use a connection key for routine reads. Owners can read
and cancel stops and limits across their connections. Placing one requires a connection's key.

The [REST API](API.md) does all of this from any language.

## Develop

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
bun run build
```

See the [MIT licence](LICENSE).
