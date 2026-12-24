"""One ADK agent turn with Callside's tools, on ADK's own mock model and fictional tokens. No network, no key.

The mock model sends written replies: three tool calls, then an answer. ADK runs each call through the tool, which
checks it before it reads the stand-in API. The example prints each call, the result the model gets, then the answer.
ADK's mock model lives in its test runner, which needs pytest. From the python folder, run it with
`uv run --python 3.12 --no-dev --extra adk --with pytest python examples/adk_market.py`.
"""

import asyncio
import json
from datetime import datetime, timezone
from typing import Any

import httpx
from google.adk.agents import Agent
from google.adk.cli.agent_test_runner import MockModel
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import InMemoryRunner
from google.genai import types

from callside import AsyncCallside
from callside.adk import callside_tools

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


def reply(part: types.Part) -> LlmResponse:
    # Token counts keep ADK from warning that the mock reported none.
    usage = types.GenerateContentResponseUsageMetadata(prompt_token_count=0, candidates_token_count=0)
    return LlmResponse(content=types.Content(role="model", parts=[part]), usage_metadata=usage)


async def main() -> None:
    calls = [types.Part.from_function_call(name=name, args=arguments) for name, arguments in CALLS]
    model = MockModel(responses=[reply(part) for part in [*calls, types.Part.from_text(text=ANSWER)]])
    clock = datetime(2026, 1, 5, 15, 0, 30, tzinfo=timezone.utc)
    async with AsyncCallside("https://callsidetrading.com", transport=httpx.MockTransport(answer)) as market:
        agent = Agent(
            name="market_reader",
            model=model,
            instruction="Report Callside prices and any trading hold. Never trade.",
            tools=callside_tools(market, now=lambda: clock),
        )
        runner = InMemoryRunner(agent=agent, app_name="callside_example")
        session = await runner.session_service.create_session(app_name=runner.app_name, user_id="reader")
        question = types.Content(role="user", parts=[types.Part.from_text(text="What does DEMO cost?")])
        async for event in runner.run_async(user_id="reader", session_id=session.id, new_message=question):
            parts = event.content.parts if event.content and event.content.parts else []
            for part in parts:
                if part.function_call:
                    print(part.function_call.name, json.dumps(part.function_call.args))
                elif part.function_response:
                    print(json.dumps(part.function_response.response, ensure_ascii=False, separators=(",", ":")))
                elif part.text and event.is_final_response():
                    print(part.text)


if __name__ == "__main__":
    asyncio.run(main())
