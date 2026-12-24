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
[Python SDK guide](https://docs.callsidetrading.com/developers/python/) does. For the [CrewAI tools](#crewai-tools),
the [Google ADK tools](#google-adk-tools) or the [LlamaIndex tools](#llamaindex-tools), install the `crewai`, `adk` or
`llamaindex` extra instead.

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

A quote is a preview. It prices the trade and says whether this key could place it now, and it trades no assets. The
order is priced again when it is placed.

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
| `cancel_conditional(id)`                             | The stop or limit, once cancelled. Check `code` for `too_late`  |
| `approve(id, to_sign, signature)`                    | The order, once the owner has signed it                         |
| `portfolio()`, `limits()`                            | Cash and holdings, and the connection's limits for today        |

`buy`, `sell` and `place` also take `cash` (`USDG` or `ETH`), `reason` (kept with the trade, up to 280 characters) and
`client_id`.

## When the connection drops

Refusals raise `CallsideError`. Its `code` is the API's [error code](../API.md#errors), such as `over_day_limit` or
`market_closed`, and stays the same between versions. Its message is written for people. The client adds `no_answer`
when Callside couldn't be reached, and `unexpected_reply` when something else answered. When `error.uncertain` is
true, the request may have gone through.

A retry is safe only when it sends the same request under the same saved `client_id`. Callside then returns the first
order with `repeated` set and places nothing new. The client does this by itself after a lost answer or a server
failure, for up to three attempts. A new id can place a second order. A different symbol, side, amount or cash choice
under the same id is refused with `id_used`.

- **Orders.** Save a `client_id` before you call. Without one, `buy`, `sell` and `place` send the order once under an id
  the client makes up, and `error.client_id` carries it. Look the order up with `orders(client_id=error.client_id)`
  before you send anything again. An empty list can mean the first request is still on its way, so read again.
- **Stops and limits.** `place_conditional` makes up no id. With your own `client_id`, look it up with
  `conditionals(client_id=...)`. Without one, read the recent `conditionals()` and look for a match before you send it
  again. Callside reuses a matching stop only while it waits or has just fired, so a later resend can set a second one.
- **Sales in parts.** When a whole holding is sold in parts, only the first part carries the `client_id`.
  `orders(client_id=...)` also returns the parts after it, with `clientId` set to `None` and `part` saying what each
  sells.

Cancelling a stop also withdraws its order, unless that order was already sent. The stop then comes back cancelled
with `code` set to `too_late` and the order in `orderId`, and that order can still fill. Follow it on its own:

```python
stop = client.cancel_conditional(stop_id)
if stop["code"] == "too_late" and stop["orderId"]:
    order = client.settled(stop["orderId"])
    print("The stop is cancelled. Its order is", order["status"])
```

`cancel(id)` on an order that is already being placed raises `CallsideError` with `too_late`. Read it again with
`order(id)`, because it can still fill.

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

## CrewAI tools

`callside.crewai` gives a [CrewAI](https://github.com/crewAIInc/crewAI) agent the read-only `listTokens` and
`getToken` tools of the TypeScript SDK, under CrewAI's snake case names `list_tokens` and `get_token`. They take the
same inputs within the same limits and return the same results, with prices per share and any trading hold. They need
no key and cannot place orders. The extra adds CrewAI 1.15.52 or a later 1.x release, which runs on Python 3.10 to
3.13.

```sh
pip install "callside-sdk[crewai] @ git+https://github.com/callsidetrading/sdk#subdirectory=python"
```

The tools arrived in version 0.1.1. If an earlier version is installed, the same command upgrades it.

```python
from crewai import Agent, Crew, Task

from callside import Callside
from callside.crewai import callside_tools

market = Callside("https://callsidetrading.com")
reader = Agent(
    role="Market reader",
    goal="Report Callside market data, including any trading hold.",
    backstory="You read public market data and never trade.",
    tools=callside_tools(market),
)
task = Task(
    description="Use get_token for NVDA. Report the price and any hold.",
    expected_output="The price per share and the hold code, if there is one.",
    agent=reader,
)
print(Crew(agents=[reader], tasks=[task]).kickoff())
```

Without `llm`, CrewAI uses its default OpenAI model with the key in `OPENAI_API_KEY`. Set `llm` on the agent to use
another model. Your provider may charge for model requests.

Each result is JSON text with `ok`. `list_tokens` returns up to 20 tokens unless `limit` is set from 1 to 50, and
`includeUntradable` adds tokens that cannot trade on Callside. `get_token` adds the reference prices and
`chainlinkAgeSeconds`, the age of the Chainlink price. A failed read returns `ok: false` with a fixed message. CrewAI
checks each call against the tool's schema before the tool runs, and the tool checks it again, so a malformed symbol
or an out-of-range `limit` never reaches Callside. A crew with caching on neither stores these results nor answers a
call from its cache, so every call reads Callside.

CrewAI changes two kinds of input before the tools see it. If the model supports function calling, a call with a
field the tool does not define is refused, as it is by the TypeScript tools. If CrewAI reads the call from the model's
text instead, it drops that field and runs the call with the rest. CrewAI's function-calling schema also asks the model
for every field, with `null` for any it leaves out, so the tools read `null` as a field left out. The OpenAI Agents
SDK tools do the same. The Vercel AI SDK and LangChain.js tools refuse `null`.

`examples/crewai_market.py` runs both tools against fictional tokens with no network or key. CrewAI ships no scripted
model, so the example calls the tools as an agent's tool call does, and a test runs the agent above against a model
whose replies are written in advance.

## Google ADK tools

`callside.adk` gives an agent built on Google's [Agent Development Kit](https://github.com/google/adk-python) the same
read-only tools as `list_tokens` and `get_token`. They take the same inputs within the same limits and return the same
results, with prices per share and any trading hold. They need no key and cannot place orders. The extra adds ADK
2.16.1 or a later 2.x release, which needs Python 3.11 or later.

```sh
pip install "callside-sdk[adk] @ git+https://github.com/callsidetrading/sdk#subdirectory=python"
```

The tools arrived in version 0.1.2. If an earlier version is installed, the same command upgrades it.

```python
from google.adk.agents import Agent

from callside import Callside
from callside.adk import callside_tools

root_agent = Agent(
    name="market_reader",
    model="gemini-3.5-flash",
    instruction="Report Callside prices and any trading hold. Never trade.",
    tools=callside_tools(Callside("https://callsidetrading.com")),
)
```

Save it as `agent.py` in an agent folder, and `adk run` or `adk web` finds `root_agent`. Gemini models read your key
from `GOOGLE_API_KEY`, and ADK also runs other providers' models. Your provider may charge for model requests.
`callside_tools` also takes an `AsyncCallside`. A `Callside` client reads in a worker thread, so the agent's event loop
keeps running.

Each result is a dictionary with `ok`. `list_tokens` returns up to 20 tokens unless `limit` is set from 1 to 50, and
`includeUntradable` adds tokens that cannot trade on Callside. `get_token` adds the reference prices and
`chainlinkAgeSeconds`, the age of the Chainlink price. A failed read returns `ok: false` with `read_failed` and a fixed
message.

ADK hands each tool the model's arguments exactly as sent, so the tools check them before anything is read. A call
that fails returns `ok: false` with `bad_input` and names each field at fault, so the model can correct it. That
covers a malformed symbol, an out-of-range `limit`, a field the tool does not define and an explicit `null`, which the
Vercel AI SDK and LangChain.js tools also refuse. The model's schema has no `null` in it, so a model leaves a field out
instead.

`examples/adk_market.py` runs one agent turn on ADK's own mock model, with fictional tokens and no network or key: the
model reads the market, reads DEMO, sends a malformed symbol that is refused, then answers. ADK keeps that model in its
test runner, which needs pytest, so the command adds it.

```sh
uv run --python 3.12 --no-dev --extra adk --with pytest \
  python examples/adk_market.py
```

## LlamaIndex tools

`callside.llamaindex` gives a [LlamaIndex](https://github.com/run-llama/llama_index) agent the same read-only tools as
`list_tokens` and `get_token`, as `FunctionTool`s. They take the same inputs within the same limits and return the same
results, with prices per share and any trading hold. They need no key and cannot place orders. The extra adds
`llama-index-core` 0.14.26 or a later 0.14 release, which needs Python 3.11 or later.

```sh
pip install "callside-sdk[llamaindex] @ git+https://github.com/callsidetrading/sdk#subdirectory=python"
```

The tools arrived in version 0.1.3. If an earlier version is installed, the same command upgrades it.

```python
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.llms.function_calling import FunctionCallingLLM

from callside import AsyncCallside
from callside.llamaindex import callside_tools


async def inspect_market(llm: FunctionCallingLLM) -> str:
    async with AsyncCallside("https://callsidetrading.com") as market:
        agent = FunctionAgent(
            name="market_reader",
            system_prompt="Report prices and any trading hold. Never trade.",
            tools=callside_tools(market),
            llm=llm,
        )
        return str(await agent.run(user_msg="What does NVDA cost?"))
```

Pass any LlamaIndex model with tool calling, such as one from `llama-index-llms-openai`, `llama-index-llms-anthropic`
or `llama-index-llms-google-genai`, each installed on its own. Your provider may charge for model requests.
`callside_tools` also takes a `Callside`, which reads in a worker thread so the agent's event loop keeps running.

The model reads each result as JSON with `ok`, and `ToolOutput.raw_output` holds the same result as a dictionary.
`list_tokens` returns up to 20 tokens unless `limit` is set from 1 to 50, and `includeUntradable` adds tokens that
cannot trade on Callside. `get_token` adds the reference prices and `chainlinkAgeSeconds`, the age of the Chainlink
price. A failed read returns `ok: false` with `read_failed` and a fixed message.

LlamaIndex checks no tool call against its schema, so the tools check each one before anything is read, as the ADK
tools do. A call that fails returns `ok: false` with `bad_input` and names each field at fault, so the model can
correct it. That covers a malformed symbol, an out-of-range `limit`, a field the tool does not define and an explicit
`null`. LlamaIndex's model integrations build the schema the model sees from the TypeScript tools' definitions, which
have no `null` in them, so a model leaves a field out instead.

`examples/llamaindex_market.py` runs one agent turn on LlamaIndex's own mock model, with fictional tokens and no
network or key: the model reads the market, reads DEMO, sends a malformed symbol that is refused, then answers.

```sh
uv run --python 3.12 --no-dev --extra llamaindex \
  python examples/llamaindex_market.py
```

## Sign as the owner

Pass `wallet=Wallet(account, sign_message)` in place of `key` to sign each request with the wallet that owns the
account. `account` is the Callside account address, and `sign_message` returns the wallet's signature of a plain text
message. Orders signed this way wait for the owner's approval: sign `placed["toSign"]["typedData"]` and send it with
`approve`. See [signing as the owner](../API.md#sign-as-the-owner-instead).

## Paper competition

`callside.paper.PaperClient(url, key)` checks and submits paper decisions, with the competition's own origin and key.
`check` records nothing. `submit` records the round's decision, and the first accepted decision stands. Each call
sends one request. A refusal, including HTTP 429 after more than 60 requests from one key in a minute, recorded
nothing. When `uncertain` is true, check the round's record before you submit again. See the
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
OpenAPI schema. `uv sync` also installs CrewAI on Python 3.10 to 3.13, and ADK and LlamaIndex on 3.11 and later.
Where each is installed, its tools are held to [`test/parity.json`](../test/parity.json), the same answers as the
TypeScript tools. Elsewhere its tests are skipped.
`CALLSIDE_LIVE=1 uv run pytest -m live` reads the live public API and compares the types with the published
[OpenAPI spec](https://docs.callsidetrading.com/openapi.json).
