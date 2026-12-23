"""`AsyncCallside` follows the same rules as `Callside`."""

import json

import httpx
import pytest
from helpers import URL, async_callside, fixture, lost, refusal

from callside import AsyncCallside, AsyncWallet, CallsideError

pytestmark = pytest.mark.anyio


def placed(request: httpx.Request, repeated: bool = False) -> httpx.Response:
    order = {"id": "1", "clientId": json.loads(request.content)["clientId"], "status": "queued"}
    return httpx.Response(200, json={"order": order, "repeated": repeated, "toSign": None})


async def test_reads_holds_and_refusals() -> None:
    def reply(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/tokens":
            return httpx.Response(200, json=fixture("recorded/tokens.json"))
        return httpx.Response(404, json=fixture("recorded/unknown-token.json"))

    async with AsyncCallside(URL, transport=httpx.MockTransport(reply)) as market:
        held = [token["hold"] for token in (await market.tokens())["tokens"] if not token["tradable"]]
        assert held == [{"code": "no_reference", "message": "SPY has no live price right now, so it can't be traded."}]
        with pytest.raises(CallsideError) as err:
            await market.token("NOPE")
        assert (err.value.code, err.value.status, err.value.uncertain) == ("unknown_token", 404, False)


async def test_with_a_client_id_a_lost_answer_is_resent_once_placed() -> None:
    tries = 0

    def reply(request: httpx.Request) -> httpx.Response:
        nonlocal tries
        tries += 1
        return lost(502) if tries == 1 else placed(request, repeated=True)

    client, server = async_callside(reply)
    result = await client.buy("NVDA", 100, client_id="nvda-1")
    assert result["repeated"] is True
    assert [body["clientId"] for body in server.bodies] == ["nvda-1", "nvda-1"]


async def test_without_a_client_id_an_order_or_stop_is_sent_once() -> None:
    client, server = async_callside(lambda _: lost(503))
    with pytest.raises(CallsideError) as order:
        await client.sell("NVDA", {"value": 1, "unit": "shares"})
    assert order.value.client_id == server.bodies[0]["clientId"]
    with pytest.raises(CallsideError) as stop:
        await client.place_conditional(
            "NVDA", "sell", {"value": 1, "unit": "shares"}, {"when": "at_or_below", "price": 1}
        )
    assert (stop.value.uncertain, stop.value.client_id) == (True, None)
    assert len(server.seen) == 2


async def test_a_refusal_after_a_lost_answer_still_counts_as_unknown() -> None:
    answers = iter([lost(504), refusal("slow_down", 429)])
    client, server = async_callside(lambda _: next(answers))
    with pytest.raises(CallsideError) as err:
        await client.buy("NVDA", 100, client_id="nvda-1")
    assert (err.value.code, err.value.status, err.value.client_id) == ("no_answer", 504, "nvda-1")
    assert len(server.seen) == 2


async def test_a_lookup_by_client_id_takes_a_page_of_only_later_parts() -> None:
    later = fixture("samples/split-sale.json")["orders"][:2]
    client, server = async_callside(lambda _: httpx.Response(200, json={"orders": later}))
    found = await client.orders(client_id="nvda-exit-1", limit=2)
    assert [order["part"] for order in found] == [row["part"] for row in later]
    assert len(server.seen) == 1


async def test_settled_waits_out_an_outage_and_returns_the_fill() -> None:
    answers = iter(
        [
            httpx.Response(200, json={"order": {"id": "1", "status": "queued"}, "toSign": None}),
            lost(502),
            httpx.Response(200, json={"order": {"id": "1", "status": "filled"}, "toSign": None}),
        ]
    )
    client, _ = async_callside(lambda _: next(answers))
    assert (await client.settled("1", 5))["status"] == "filled"


async def test_a_quote_and_a_cancellation_go_once() -> None:
    client, server = async_callside(lambda _: lost(503))
    with pytest.raises(CallsideError):
        await client.quote("NVDA", "buy", {"value": 25, "unit": "usd"})
    with pytest.raises(CallsideError):
        await client.cancel("1")
    assert server.methods == ["POST", "DELETE"]


async def test_a_redirect_is_not_followed() -> None:
    client, server = async_callside(lambda _: httpx.Response(308, headers={"location": "https://elsewhere.test/"}))
    with pytest.raises(CallsideError) as err:
        await client.order("1")
    assert (err.value.code, err.value.status) == ("no_answer", 0)
    assert len(server.seen) == 3


async def test_an_owner_signs_with_an_async_wallet_and_a_refusal_keeps_the_first_doubt() -> None:
    signed: list[str] = []

    async def sign(message: str) -> str:
        if signed:
            raise PermissionError("Rejected")
        signed.append(message)
        return "0x01"

    client, server = async_callside(lambda _: httpx.Response(504), key=None, wallet=AsyncWallet("0x1", sign))
    with pytest.raises(CallsideError) as err:
        await client.buy("NVDA", 100, client_id="nvda-1")
    assert (err.value.code, err.value.status, err.value.client_id) == ("no_answer", 504, "nvda-1")
    assert server.seen[0].headers["x-callside-signature"] == "0x01"
    assert signed[0].startswith("Callside request\naccount: 0x1\nPOST /v1/intents\n")
    assert len(server.seen) == 1
