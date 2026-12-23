"""Callside's CrewAI tools against a stand-in for the API, with fictional tokens. No network, no key, no model.

CrewAI ships no scripted model, so this calls each tool the way an agent's tool call does: by name, with the
arguments a model would send, through `run`, which checks them against the tool's schema first. Each result is the
JSON text the agent reads.

Run it from the python folder with `uv run python examples/crewai_market.py`.
"""

import json
from datetime import datetime, timezone
from typing import Any

import httpx

from callside import Callside
from callside.crewai import callside_tools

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


def answer(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/v1/tokens":
        return httpx.Response(200, json={"market": MARKET, "tokens": [DEMO, HELD]})
    if request.url.path == "/v1/tokens/DEMO":
        return httpx.Response(200, json=DETAIL)
    return httpx.Response(404, json={"error": {"code": "unknown_token", "message": "There is no such token."}})


def main() -> None:
    clock = datetime(2026, 1, 5, 15, 0, 30, tzinfo=timezone.utc)
    with Callside("https://callsidetrading.com", transport=httpx.MockTransport(answer)) as market:
        tools = {tool.name: tool for tool in callside_tools(market, now=lambda: clock)}
        for name, arguments in CALLS:
            print(name, json.dumps(arguments))
            try:
                print(tools[name].run(**arguments))
            except ValueError:
                print("Refused before Callside was read.")


if __name__ == "__main__":
    main()
