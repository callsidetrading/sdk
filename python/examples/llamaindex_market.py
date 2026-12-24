"""One LlamaIndex agent turn with Callside's tools, on LlamaIndex's own mock model and fictional tokens. No network,
no key.

The mock model sends written replies: three tool calls, then an answer. The agent runs each call through the tool,
which checks it before it reads the stand-in API. The example prints each call, the result the model reads, then the
answer. From the python folder, run it with `uv run --python 3.12 --no-dev --extra llamaindex python
examples/llamaindex_market.py`.
"""

import asyncio
import json
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any

import httpx
from llama_index.core.agent.workflow import FunctionAgent, ToolCallResult
from llama_index.core.base.llms.types import ChatMessage, MessageRole, ToolCallBlock
from llama_index.core.llms.mock import MockFunctionCallingLLM

from callside import AsyncCallside
from callside.llamaindex import callside_tools

MARKET: dict[str, Any] = {
    "directOnly": True,
    "at": "2026-01-05T15:00:30.000Z",
    "session": "regular",
    "holiday": False,
    "next": {"session": "extended", "at": "2026-01-05T21:00:00.000Z"},
    "explorer": None,
}
DEMO: dict[str, Any] = {
    "symbol": "DEMO",
    "name": "Demo Company",
    "address": "0x0000000000000000000000000000000000000001",
    "logoUrl": None,
    "tradable": True,
    "price": 100,
    "change24h": 0.01,
    "hold": None,
    "multiplier": 1,
    "roundTheClock": False,
}
HELD: dict[str, Any] = {
    **DEMO,
    "symbol": "HELD",
    "name": "Held Company",
    "address": "0x0000000000000000000000000000000000000002",
    "tradable": False,
    "price": 40,
    "hold": {"code": "no_reference", "message": "HELD has no live price right now, so it can't be traded."},
}
DETAIL: dict[str, Any] = {
    **DEMO,
    "isin": None,
    "session": "regular",
    "reference": {
        "price": 100,
        "source": "chainlink",
        "chainlink": 100,
        "chainlinkAt": "2026-01-05T15:00:00.000Z",
        "robinhood": None,
        "pools": None,
        "bandBps": 75,
    },
    "issuer": {"paused": False, "oraclePaused": False},
    "nextMultiplier": None,
    "pools": [],
    "corporateActions": [],
}
CALLS: list[tuple[str, dict[str, Any]]] = [
    ("list_tokens", {"limit": 5}),
    ("get_token", {"symbol": "DEMO"}),
    ("get_token", {"symbol": "../account"}),
]
ANSWER = "DEMO is 100 USD per share, from a Chainlink price 30 seconds old."


def answer(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/v1/tokens":
        return httpx.Response(200, json={"market": MARKET, "tokens": [DEMO, HELD]})
    if request.url.path == "/v1/tokens/DEMO":
        return httpx.Response(200, json=DETAIL)
    return httpx.Response(404, json={"error": {"code": "unknown_token", "message": "There is no such token."}})


async def main() -> None:
    replies = iter(
        [
            *(
                ChatMessage(
                    role=MessageRole.ASSISTANT,
                    blocks=[ToolCallBlock(tool_call_id=f"call_{n}", tool_name=name, tool_kwargs=arguments)],
                )
                for n, (name, arguments) in enumerate(CALLS)
            ),
            ChatMessage(role=MessageRole.ASSISTANT, content=ANSWER),
        ]
    )

    def model(messages: Sequence[ChatMessage], **kwargs: Any) -> ChatMessage:
        return next(replies)

    clock = datetime(2026, 1, 5, 15, 0, 30, tzinfo=timezone.utc)
    async with AsyncCallside("https://callsidetrading.com", transport=httpx.MockTransport(answer)) as market:
        agent = FunctionAgent(
            name="market_reader",
            system_prompt="Report Callside prices and any trading hold. Never trade.",
            tools=callside_tools(market, now=lambda: clock),
            llm=MockFunctionCallingLLM(response_generator=model),
        )
        handler = agent.run(user_msg="What does DEMO cost?")
        async for event in handler.stream_events():
            if isinstance(event, ToolCallResult):
                print(event.tool_name, json.dumps(event.tool_kwargs))
                print(event.tool_output.content)
        print(await handler)


if __name__ == "__main__":
    asyncio.run(main())
