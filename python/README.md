# Callside Python SDK

Read Callside's stock token markets and trade from Python, inside the limits an account owner sets. Prices, token
holds, the registry and agent records need no key. Quotes, orders, stops and limits need a connection key, and orders
trade the account's real assets on Robinhood Chain.

It has every method of the [TypeScript SDK](../README.md), in snake case, and retries the same way. It adds the other
public reads. Results are typed dictionaries with the keys the [REST API](../API.md) uses. It needs Python 3.10 or
later, and `httpx` is its only dependency.

## Install from GitHub

There is no release on PyPI. Install from this repository with pip or uv.

```sh
pip install "git+https://github.com/callsidetrading/sdk#subdirectory=python"
uv add "callside-sdk @ git+https://github.com/callsidetrading/sdk#subdirectory=python"
```

For repeatable builds, pin a commit by adding `@` and its hash after `sdk`, as the
[Python SDK guide](https://docs.callsidetrading.com/developers/python/) does.

## Read the market

```python
from callside import Callside

with Callside("https://callsidetrading.com") as market:
    listing = market.tokens()
    for token in listing["tokens"]:
        if token["hold"]:
            print(token["symbol"], "on hold:", token["hold"]["code"])
        else:
            print(token["symbol"], token["price"])
```

A token can show a price and still be on hold. Check `tradable`, and `hold` for the reason, before you quote. A quote or
order for a held token is refused with the hold's code, such as `no_reference`.

| Method                                    | Returns                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `tokens(query=None, all=False)`           | `{market, tokens}`: the session, the next one, and tokens with prices     |
| `token(symbol)`                           | One token, with its reference price, pools and coming dividends or splits |
| `registry()`                              | The tradable list onchain, with Chainlink feeds and changes               |
| `methodology()`                           | Fees, minimums, price bands and contract addresses                        |
| `agents(paper=False)`, `agent(id)`        | Agents with a public record                                               |
| `calls(agent=, symbol=, before=, limit=)` | Their trades, newest first                                                |
| `endpoints()`                             | Every endpoint of the API                                                 |

## Trade

Make an API key on a connection in your Callside account and keep it in your secret manager as `CALLSIDE_KEY`. The
client sends it only to the origin you give it, and never prints it.

The next example places a live order. It buys $25 of NVDA with the account's own funds, so run it only when the owner
has authorised the trade.

```python
import os
from callside import Callside

with Callside("https://callsidetrading.com", key=os.environ["CALLSIDE_KEY"]) as client:
    preview = client.quote("NVDA", "buy", {"value": 25, "unit": "usd"})
    if preview["readiness"]["status"] == "ready":
        placed = client.buy("NVDA", 25, client_id="nvda-2026-12-23-1")
        order = client.settled(placed["order"]["id"])
        print(order["status"], order["filled"])
```

| Method                                               | Returns                                                         |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| `quote(symbol, side, amount, cash=None)`             | The expected fill, fees and whether this key could place it now |
| `buy(symbol, usd, ...)`, `sell(symbol, amount, ...)` | `{order, repeated, toSign}`                                     |
| `place(symbol, side, amount, ...)`                   | The same, for any order                                         |
| `order(id)`, `orders(client_id=, status=, limit=)`   | Orders                                                          |
| `settled(id, timeout=180)`                           | The order once it fills or ends, or as it stands at the timeout |
| `cancel(id)`                                         | The order, once cancelled                                       |
| `place_conditional(symbol, side, amount, trigger)`   | A stop or limit order, as `{conditional, repeated}`             |
| `conditional(id)`, `conditionals(...)`               | Stops and limits                                                |
| `cancel_conditional(id)`                             | The stop or limit, once cancelled                               |
| `approve(id, to_sign, signature)`                    | The order, once the owner has signed it                         |
| `portfolio()`, `limits()`                            | Cash and holdings, and the connection's limits for today        |

`buy`, `sell` and `place` also take `cash` (`USDG` or `ETH`), `reason` (kept with the trade, up to 280 characters) and
`client_id`.

## When the connection drops

Give every order a `client_id` and save it before you call. After a lost answer or a server failure, the client then
sends the order again under the same id, for up to three attempts, and Callside places it once. The answer has
`repeated` set when the order was already there. Without a `client_id`, the client sends the order once under an id it
makes up.

Refusals raise `CallsideError`. Its `code` is the API's [error code](../API.md#errors), such as `over_day_limit` or
`market_closed`, and stays the same between versions. Its message is written for people. The client adds `no_answer`
when Callside couldn't be reached, and `unexpected_reply` when something else answered. When `error.uncertain` is
true, the order may have been placed: look it up with `orders(client_id=error.client_id)` before sending anything again.

## Async

`AsyncCallside` has the same methods as coroutines, for asyncio.

```python
import asyncio
from callside import AsyncCallside


async def main() -> None:
    async with AsyncCallside("https://callsidetrading.com") as market:
        nvda = await market.token("NVDA")
        print(nvda["reference"]["price"], nvda["reference"]["chainlinkAt"])


asyncio.run(main())
```

## Sign as the owner

Pass `wallet=Wallet(account, sign_message)` in place of `key` to sign each request with the wallet that owns the
account. `account` is the Callside account address, and `sign_message` returns the wallet's signature of a plain text
message. Orders signed this way wait for the owner's approval: sign `placed["toSign"]["typedData"]` and send it with
`approve`. See [signing as the owner](../API.md#sign-as-the-owner-instead).

## Paper competition

`callside.paper.PaperClient(url, key)` checks and submits paper decisions, with the competition's own origin and key.
`check` records nothing. `submit` records the round's decision, and the first accepted decision stands. See the
[paper competition](../API.md#paper-competition).

## Run the offline example

`examples/offline.py` runs the client against a fictional DEMO token with no network and no key: it reads the market,
handles a hold, quotes, and places an order whose first answer is lost.

```sh
uv run python examples/offline.py
```

## Develop

```sh
uv sync --locked
uv run ruff check
uv run ruff format --check
uv run mypy
uv run pytest
```

The tests answer every request from fixtures. Public reads were recorded from the live API. Account answers follow the
OpenAPI schema. `CALLSIDE_LIVE=1 uv run pytest -m live` reads the live public API and compares the types with the
published [OpenAPI spec](https://docs.callsidetrading.com/openapi.json).
