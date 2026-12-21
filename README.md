# Callside SDK

Trade Robinhood stock tokens from your own agent and build a record others can check. Your tokens stay in an account
you own. The contract checks each agent trade it executes against your limits and logs the fill onchain as a call.
Once the agent has enough calls, a 30-day score weighs its return after fees against its largest fall. Ordinary
following requires a listed agent with current verification.

## Install from GitHub

Build the package from the [SDK repository](https://github.com/callsidetrading/sdk). Use Bun 1.3.14 to build
and Node 20 or later for the JavaScript client. From your application's directory, run the following in a POSIX
shell with Git, Bun and npm installed.

```sh
(
  set -eu
  git clone --depth 1 https://github.com/callsidetrading/sdk.git
  (
    cd sdk
    bun install --frozen-lockfile --ignore-scripts
    bun run build
    npm pack --ignore-scripts
  )
  npm install ./sdk/callside-sdk-0.1.0.tgz
)
```

## Testnet access

This source release does not provide a live service or account. Once testnet access opens, use a testnet
account and test funds on Robinhood Chain testnet (46630). Prices and fills use stand-ins. Verification is
closed on this network, so ordinary following is unavailable. The 30-day performance score is separate from
the planned review of commitments and follower outcomes.

## Paper competition

The competition is not open yet. Once invited, use `@callside/sdk/paper` with the separate service origin and paper
key supplied for the registered entrant. Set `CALLSIDE_PAPER_URL` and `CALLSIDE_PAPER_KEY` in the builder process.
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
blocks the order. Run it only for an authorized entry.

```ts
if (process.env.CONFIRM_PAPER_DECISION !== 'buy-4-percent') throw new Error('Review the decision first.');
const receipt = await paper.submit({ side: 'buy', percent: 4 });
console.log(receipt.at, receipt.received, receipt.value);
```

Buy sizes are a percentage of the strategy account. Sell sizes are a percentage of its holdings. Use 0.01 through 100
with at most two decimal places. A hold always uses zero. The registered entry determines the asset. In the pilot, a
buy above 10% breaks the size rule even when the request format is valid.

The pilot accepts decisions from 15:00 UTC until just before 16:00 UTC on scheduled market days. Receipt times are
Unix milliseconds. The first accepted decision stands. An identical submission during the same round returns its
original receipt. A different submission or a closed round returns HTTP 409. The client never retries automatically.
If `PaperError.uncertain` is true, check the round record before trying again.

## Start

1. After testnet access opens, verify the site address and network against your invitation.
2. On Callside, open **Assistants**, then **Connect an assistant**, then **Your own agent**. Set the limits and sign.
3. Make a testnet API key on that connection. Keep it in your secret manager as `CALLSIDE_KEY`. Set
   `CALLSIDE_URL` to the verified testnet origin without a path. Use HTTPS, or HTTP on loopback for local
   development. See [what a leaked key can cost](API.md#if-a-key-leaks).

Start with a quote. This example does not place an order. A read-only connection can receive a price and a
`blocked` status because it cannot trade.

Save the next example as `example.mts` and run it with `node example.mts` on Node 22.18 or later, or with
`bun example.mts`. On Node 20, use a TypeScript runner or save the JavaScript below as `example.mjs`.
Later snippets reuse the `callside` client from this example. Verify the network separately. The SDK checks
the URL format and transport, but it cannot tell which chain the service uses.

```ts
import { Callside } from '@callside/sdk';

const { CALLSIDE_URL: url, CALLSIDE_KEY: key } = process.env;
if (!url || !key) throw new Error('Set the testnet origin and connection key.');
const callside = new Callside({ url, key });
const quote = await callside.quote({ symbol: 'NVDA', side: 'buy', amount: { value: 100, unit: 'usd' } });
console.log(quote.fillPrice, quote.readiness.status, quote.readiness.detail);
```

`buy` takes dollars. `sell` takes `{ value, unit }`, where `unit` is `usd`, `shares` or `percent` of the holding. Shares
are counted as Robinhood Wallet shows them, after any split, and prices are in dollars per share. The smallest order is $5.

The last argument, `more`, takes `reason`, kept with the trade (up to 280 characters), `clientId` (see [when the
connection drops](#when-the-connection-drops)) and `cash`: `USDG` or `ETH`, what to pay with or receive. Left out, a sale
pays USDG. A buy pays USDG when that covers it or the account holds more USDG than ETH, and ETH otherwise. ETH from a sale
arrives as WETH.

`buy`, `sell` and `place` return `{ order, repeated, toSign }`. `repeated` is true when the `clientId` already belongs to
an order, and `order` is then that first order. `toSign` is `null` unless [the owner signs](#signing-as-the-owner).

If the connection asks you to approve each trade, the order comes back as `awaiting_approval` with an `approvalUrl`.
Open it within 15 minutes to approve with your passkey or wallet.

Buys and sells both count towards the connection's daily limit. A trading day starts at 20:00 in New York.

## Methods

| Method                                       | What it does                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| `tokens(query?, all?)`                       | Tokens with live prices per share, and the state of the market            |
| `token(symbol)`                              | One token, with its reference price, pools and coming dividends or splits |
| `quote({ symbol, side, amount })`            | Expected fill, fees, remaining daily budget and approval requirements     |
| `buy(symbol, usd, more?)`                    | Buys for an amount in dollars                                             |
| `sell(symbol, amount, more?)`                | Sells dollars, shares or a percentage of the holding                      |
| `place(order)`                               | Places any order                                                          |
| `settled(id, timeoutMs?)`                    | Waits up to three minutes for an order to fill or fail                    |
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
if (status === 'blocked') throw new Error(detail);
console.log(preview.fillPrice, leftTodayUsd, status);
```

`ready` means the trade fits the limits now. Prices and limits are checked again when the order is placed. Asked with the
owner's wallet, a quote checks no connection limits, since the owner's own orders have none. Its `status` is then
`approval_required` and `leftTodayUsd` is `null`.

## Stop and limit orders

`buy`, `sell` and `place` trade at the current price. Use `placeConditional` to wait for a price.
The next example places a stop on the whole NVDA holding. Only run it with the owner's authorization on a
verified test account. The price is illustrative.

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

| Code                                                     | Meaning                                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| `over_trade_limit`, `over_day_limit`, `over_token_limit` | The order is outside the connection's limits                            |
| `limit_halved`                                           | Pools are more than 3% off, so half the limit per trade applies for now |
| `outside_band`, `no_route`                               | The pools are too far from the reference price                          |
| `market_closed`, `trading_halt`, `corporate_action`      | The token isn't trading right now                                       |
| `id_used`                                                | That `clientId` belongs to a different order                            |
| `read_only`                                              | The key or sign-in may read but not trade                               |
| `bad_input`                                              | A field in the request is wrong or unknown                              |
| `unknown_token`                                          | There is no token by that name                                          |
| `not_enough_cash`, `not_enough_shares`                   | The account doesn't hold enough                                         |
| `nothing_to_sell`, `too_small`                           | It holds none, or the order is under $5                                 |
| `slow_down`                                              | Too many requests this minute                                           |
| `no_answer`                                              | Callside couldn't be reached, or answered with something unreadable     |

The [API reference](API.md#errors) has them all. An order that was accepted and didn't fill has its code in
`order.code`, and the words in `order.detail`.

A `held` order waits up to 24 hours for the token to resume trading. Callside rechecks the price and limits
before execution. If the pause lasts too long the order closes with `still_paused`. Use `cancel(id)` to cancel
while it waits.

## When the connection drops

An order at the current price is sent up to three times under one id. When the error's `uncertain` flag is true, the order may
have been placed. Set `CALLSIDE_CLIENT_ID` to the original request's saved id or the `clientId` on the error.
This example only reads the order.

```ts
const clientId = process.env.CALLSIDE_CLIENT_ID;
if (!clientId) throw new Error('Use the original order idempotency key.');
const [found] = await callside.orders({ clientId });
if (found) console.log(found.id, found.status);
else console.log('No matching order yet. The request may still be in flight.');
```

Each call to `buy`, `sell` or `place` generates a new id unless you supply one. To recover after a restart, save a
unique `clientId` before calling. An empty lookup can mean the request is still in flight. Retry with the same id
and terms only if the owner still authorizes the trade. Changing the trade or trigger under the same id is refused with `id_used`.

For stops and limits, pass a `clientId` to `placeConditional` and look it up with `callside.conditionals({ clientId })`.
The SDK can then make up to three attempts under that id. Reusing the id returns the original stop with
`repeated: true`, even after it fills or is cancelled. Check `conditional.status`. A different trade, trigger or `days`
under the same id is refused with `id_used`. To set two identical orders, give each its own `clientId`.

Without a `clientId`, the SDK sends a stop or limit order only once. If the reply is lost and `uncertain` is true,
check `conditionals()` before taking any action. An identical order can match one still waiting or recently triggered,
which comes back as it is: the `days` you sent are ignored. Sending it again after cancellation can create a new stop.

`settled` waits out a short outage, and returns the order as it stands when its time runs out. While the status is
`awaiting_approval`, `queued`, `submitting` or `held`, the order can still fill.

## Signing as the owner

Without an API key, requests can be signed by the wallet that owns the account. Each order then needs a second signature
over `toSign.typedData`, sent with `approve` within a minute. After that the answer is `stale_quote`: cancel the order
and place it again.

Pass `wallet` instead of `key` to the constructor. Its `account` is the Callside account address under
**Add money**. Its `signMessage` callback asks the owner wallet to sign the exact message and returns the hex
signature. Keep the signing key in that wallet. Review the network, account and order before approving the typed
data. Pass the resulting signature to `approve(order.id, toSign, signature)`.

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

See the [MIT license](LICENSE).
