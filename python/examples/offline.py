"""The Callside client against a stand-in for the API, with fictional tokens. No network, no key, no real order.

Run it from the python folder with `uv run python examples/offline.py`.
"""

import json
from typing import Any

import httpx

from callside import Callside, CallsideError

AT = "2026-01-05T15:00:30.000Z"
MARKET: dict[str, Any] = {
    "directOnly": True,
    "at": AT,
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
QUOTE: dict[str, Any] = {
    "symbol": "DEMO",
    "token": DEMO["address"],
    "side": "buy",
    "session": "regular",
    "at": AT,
    "notionalUsd": 25,
    "cash": "USDG",
    "cashAmount": 25,
    "shares": 0.2494,
    "fillPrice": 100.24,
    "refPrice": 100,
    "feeUsd": 0.03,
    "feeBps": 10,
    "gapBps": -1.4,
    "bandBps": 75,
    "venues": [1],
    "splits": 1,
}


def order(client_id: str, status: str) -> dict[str, Any]:
    filled = {"shares": 0.2494, "usd": 25, "price": 100.24, "feeUsd": 0.03} if status == "filled" else None
    return {
        "id": "00000000-0000-4000-8000-000000000001",
        "clientId": client_id,
        "symbol": "DEMO",
        "name": "Demo Company",
        "side": "buy",
        "status": status,
        "detail": None,
        "code": None,
        "requested": {"value": 25, "unit": "usd"},
        "part": None,
        "reason": "",
        "source": "api",
        "connection": None,
        "asksOwner": False,
        "quote": QUOTE,
        "quoteExpiresAt": None,
        "filled": filled,
        "tx": None,
        "createdAt": AT,
        "updatedAt": AT,
        "expiresAt": "2026-01-05T15:02:30.000Z",
        "approvalUrl": None,
    }


def stand_in() -> httpx.MockTransport:
    """Answers like Callside would. The first answer to the order is lost on its way back."""
    orders: dict[str, int] = {}

    def answer(request: httpx.Request) -> httpx.Response:
        path, body = request.url.path, json.loads(request.content or b"{}")
        if path == "/v1/tokens":
            return httpx.Response(200, json={"market": MARKET, "tokens": [DEMO, HELD]})
        if path == "/v1/tokens/DEMO":
            return httpx.Response(200, json=DETAIL)
        if path == "/v1/quotes" and body["symbol"] == "HELD":
            return httpx.Response(400, json={"error": HELD["hold"]})
        if path == "/v1/quotes":
            readiness = {"status": "ready", "code": None, "detail": None, "leftTodayUsd": 475}
            return httpx.Response(200, json={"quote": {**QUOTE, "readiness": readiness}})
        if path == "/v1/intents":
            sent = orders[body["clientId"]] = orders.get(body["clientId"], 0) + 1
            if sent == 1:
                return httpx.Response(503, text="Service unavailable")
            placed = {"order": order(body["clientId"], "queued"), "repeated": True, "toSign": None}
            return httpx.Response(200, json=placed)
        if path.startswith("/v1/intents/"):
            return httpx.Response(200, json={"order": order("demo-1", "filled"), "toSign": None})
        return httpx.Response(404, json={"error": {"code": "unknown_path", "message": "There is nothing here."}})

    return httpx.MockTransport(answer)


def main() -> None:
    # The stand-in answers every request, so nothing leaves this process and no key is needed. Against the live API,
    # quotes and orders need a connection key, and orders trade real assets.
    with Callside("https://callsidetrading.com", transport=stand_in()) as client:
        listing = client.tokens()
        market = listing["market"]
        print(f"Market: {market['session']}, {market['next']['session']} from {market['next']['at']}")
        for token in listing["tokens"]:
            hold = token["hold"]
            state = f"on hold, {hold['code']}" if hold else f"{token['price']} USD per share"
            print(f"  {token['symbol']}: {state}")

        demo = client.token("DEMO")
        print(f"DEMO reference: {demo['reference']['price']} from {demo['reference']['source']}")

        preview = client.quote("DEMO", "buy", {"value": 25, "unit": "usd"})
        ready = preview["readiness"]["status"]
        print(f"Quote, $25 of DEMO: {preview['shares']} shares at {preview['fillPrice']}, {ready}")
        try:
            client.quote("HELD", "buy", {"value": 25, "unit": "usd"})
        except CallsideError as err:
            print(f"Quote, $25 of HELD: refused with {err.code}")

        placed = client.buy("DEMO", 25, client_id="demo-1")
        print(
            f"Order demo-1: sent again after a lost answer, repeated={placed['repeated']}, {placed['order']['status']}"
        )
        done = client.settled(placed["order"]["id"])
        filled = done["filled"]
        if filled:
            print(f"Settled: {done['status']}, {filled['shares']} shares at {filled['price']}")


if __name__ == "__main__":
    main()
