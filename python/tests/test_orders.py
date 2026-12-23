"""Quotes, orders, stops and limits: what is sent, what is sent again, and what an answer must hold."""

import json
import time
import uuid
from typing import Any

import httpx
import pytest
from helpers import callside, fixture, lost, refusal

from callside import CallsideError
from callside.types import ToSign


def placed(client_id: Any, status: str = "queued", repeated: bool = False) -> httpx.Response:
    return httpx.Response(
        200, json={"order": {"id": "1", "clientId": client_id, "status": status}, "repeated": repeated, "toSign": None}
    )


def client_id(request: httpx.Request) -> Any:
    return json.loads(request.content).get("clientId")


def test_a_quote_comes_back_with_its_readiness() -> None:
    client, server = callside(lambda _: httpx.Response(200, json=fixture("samples/quote.json")))
    preview = client.quote("NVDA", "buy", {"value": 25, "unit": "usd"})
    assert (preview["fillPrice"], preview["readiness"]["status"]) == (138.48, "ready")
    assert server.bodies == [{"symbol": "NVDA", "side": "buy", "amount": {"value": 25, "unit": "usd"}}]
    assert server.seen[0].headers["content-type"] == "application/json"


def test_a_quote_for_a_held_token_is_refused_with_the_hold_code() -> None:
    client, server = callside(lambda _: httpx.Response(400, json=fixture("samples/held-quote.json")))
    with pytest.raises(CallsideError) as err:
        client.quote("SPY", "buy", {"value": 25, "unit": "usd"}, cash="ETH")
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_reference", 400, False)
    assert server.bodies[0]["cash"] == "ETH"


def test_with_a_client_id_a_lost_answer_is_resent_and_the_first_order_comes_back() -> None:
    answers = iter([lost(502), placed("nvda-1", repeated=True)])
    client, server = callside(lambda _: next(answers))
    result = client.buy("NVDA", 100, client_id="nvda-1", reason="Earnings")
    assert (result["order"]["id"], result["repeated"]) == ("1", True)
    assert [body["clientId"] for body in server.bodies] == ["nvda-1", "nvda-1"]
    assert server.bodies[0] == {
        "symbol": "NVDA",
        "side": "buy",
        "amount": {"value": 100, "unit": "usd"},
        "reason": "Earnings",
        "clientId": "nvda-1",
    }


def test_without_a_client_id_an_order_is_sent_once_and_the_error_has_its_id() -> None:
    client, server = callside(lambda _: lost(503))
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100)
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 503, True)
    assert len(server.seen) == 1
    assert err.value.client_id == server.bodies[0]["clientId"]
    assert uuid.UUID(err.value.client_id).version == 4


@pytest.mark.parametrize(
    "reply",
    [
        refusal("over_trade_limit", 400),
        refusal("slow_down", 429),
        httpx.Response(408, json={"error": "request timed out"}),
        httpx.Response(403, text="<html>"),
        placed("other"),
    ],
)
def test_with_a_client_id_a_refusal_or_any_reply_is_never_resent(reply: httpx.Response) -> None:
    client, server = callside(lambda _: reply)
    with pytest.raises(CallsideError):
        client.buy("NVDA", 100, client_id="nvda-1")
    assert len(server.seen) == 1


def test_a_malformed_reply_or_a_different_order_cannot_confirm_a_placement() -> None:
    replies = [
        httpx.Response(200, json={}),
        placed("another"),
        httpx.Response(200, json={"order": {"id": "1", "status": "queued"}, "repeated": True, "toSign": None}),
        httpx.Response(200, json={"order": {"id": "1", "clientId": "nvda-1", "status": "queued"}, "repeated": True}),
    ]
    client, server = callside(lambda _: replies.pop(0))
    for sent in range(1, 5):
        with pytest.raises(CallsideError) as err:
            client.buy("NVDA", 100, client_id="nvda-1")
        assert (err.value.code, err.value.status, err.value.uncertain) == ("unexpected_reply", 200, True)
        assert err.value.client_id == "nvda-1"
        assert len(server.seen) == sent


def test_an_order_for_the_owner_must_carry_the_quoted_route_to_sign() -> None:
    route = "0x" + "ab" * 32

    def reply(request: httpx.Request) -> httpx.Response:
        current = client_id(request) == "current"
        typed = {"primaryType": "Trade" if current else "Order", "message": {"order": {"nonce": "2"}, "route": route}}
        return httpx.Response(
            200,
            json={
                "order": {"id": "1", "clientId": client_id(request), "status": "awaiting_approval"},
                "repeated": False,
                "toSign": {"hash": "0x" + "cd" * 32, "typedData": typed},
            },
        )

    client, server = callside(reply)
    to_sign = client.buy("NVDA", 100, client_id="current")["toSign"]
    assert to_sign is not None
    assert to_sign["typedData"]["message"]["route"] == route
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100, client_id="legacy")
    assert (err.value.code, err.value.uncertain, err.value.client_id) == ("unexpected_reply", True, "legacy")
    assert len(server.seen) == 2


def test_a_stop_without_an_id_is_sent_once_even_when_the_reply_is_lost() -> None:
    client, server = callside(lambda _: lost(504))
    with pytest.raises(CallsideError) as err:
        client.place_conditional("NVDA", "sell", {"value": 5, "unit": "shares"}, {"when": "at_or_below", "price": 120})
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 504, True)
    assert err.value.client_id is None
    assert len(server.seen) == 1
    assert "clientId" not in server.bodies[0]


def test_a_stop_with_an_id_is_resent_after_lost_answers_and_reports_the_repeat() -> None:
    sample = fixture("samples/conditional.json")
    answers = iter([lost(504), lost(503), httpx.Response(200, json={**sample, "repeated": True})])
    client, server = callside(lambda _: next(answers))
    result = client.place_conditional(
        "NVDA",
        "sell",
        {"value": 100, "unit": "percent"},
        {"when": "at_or_below", "price": 120},
        days=30,
        client_id="nvda-protection-1",
    )
    assert (result["conditional"]["status"], result["repeated"]) == ("open", True)
    assert [body["clientId"] for body in server.bodies] == ["nvda-protection-1"] * 3
    assert server.bodies[0]["trigger"] == {"when": "at_or_below", "price": 120}
    assert server.bodies[0]["days"] == 30


def test_three_lost_answers_under_one_id_end_in_an_error_with_that_id() -> None:
    client, server = callside(lambda _: lost(503))
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100, client_id="nvda-1")
    assert (err.value.code, err.value.uncertain, err.value.client_id) == ("no_answer", True, "nvda-1")
    assert len(server.seen) == 3


def test_a_refusal_after_a_lost_answer_still_counts_as_unknown() -> None:
    answers = iter([lost(504), refusal("slow_down", 429)])
    client, server = callside(lambda _: next(answers))
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100, client_id="nvda-1")
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 504, True)
    assert len(server.seen) == 2


def test_cancels_approvals_and_quotes_go_once_while_reads_wait_out_a_lost_answer() -> None:
    reads = 0

    def reply(request: httpx.Request) -> httpx.Response:
        nonlocal reads
        if request.method == "GET":
            reads += 1
            if reads == 3:
                return httpx.Response(200, json={"holdings": []})
        return lost(503)

    client, server = callside(reply)
    to_sign: ToSign = {"hash": "0x01", "typedData": {"domain": {}, "types": {}, "primaryType": "Trade", "message": {}}}
    for call in (
        lambda: client.cancel("1"),
        lambda: client.cancel_conditional("1"),
        lambda: client.approve("1", to_sign, "0x02"),
        lambda: client.quote("NVDA", "buy", {"value": 100, "unit": "usd"}),
    ):
        with pytest.raises(CallsideError):
            call()
    assert server.methods == ["DELETE", "DELETE", "POST", "POST"]
    assert server.paths[2] == "/v1/intents/1/approve"
    assert server.bodies[2] == {"hash": "0x01", "signature": "0x02"}
    assert client.portfolio()["holdings"] == []
    assert len(server.seen) == 7


@pytest.mark.parametrize(("code", "status"), [("over_trade_limit", 400), ("slow_down", 429)])
def test_a_refusal_is_final(code: str, status: int) -> None:
    client, server = callside(lambda _: refusal(code, status))
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100)
    assert (err.value.code, err.value.status, err.value.uncertain) == (code, status, False)
    assert len(server.seen) == 1


def test_a_sale_takes_any_unit_and_cash() -> None:
    client, server = callside(lambda r: placed(client_id(r)))
    client.sell("NVDA", {"value": 50, "unit": "percent"}, cash="ETH")
    assert server.bodies[0]["side"] == "sell"
    assert server.bodies[0]["amount"] == {"value": 50, "unit": "percent"}
    assert server.bodies[0]["cash"] == "ETH"


def test_cancellation_needs_the_right_order_in_a_cancelled_state() -> None:
    client, server = callside(
        lambda _: httpx.Response(
            200, json={"order": {"id": "other", "status": "cancelled"}, "conditional": {"id": "1", "status": "open"}}
        )
    )
    for call in (lambda: client.cancel("1"), lambda: client.cancel_conditional("1")):
        with pytest.raises(CallsideError) as err:
            call()
        assert (err.value.code, err.value.uncertain) == ("unexpected_reply", True)
    assert len(server.seen) == 2


class TestSaleInParts:
    """Only the first part of a whole-holding sale carries its client id. A lookup by that id returns every part."""

    @staticmethod
    def parts() -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = fixture("samples/split-sale.json")["orders"]
        return rows

    def test_a_lookup_by_client_id_returns_the_later_parts_too(self) -> None:
        client, server = callside(lambda _: httpx.Response(200, json={"orders": self.parts()}))
        found = client.orders(client_id="nvda-exit-1")
        assert [(order["clientId"], order["part"]) for order in found] == [
            (None, {"value": 3.75, "unit": "shares"}),
            (None, {"value": 3.9, "unit": "shares"}),
            ("nvda-exit-1", {"value": 4.2, "unit": "shares"}),
        ]
        assert server.paths == ["/v1/intents?clientId=nvda-exit-1"]

    def test_a_page_of_only_later_parts_is_accepted(self) -> None:
        later = self.parts()[:2]
        client, server = callside(lambda _: httpx.Response(200, json={"orders": later}))
        found = client.orders(client_id="nvda-exit-1", limit=2)
        assert [order["id"] for order in found] == [row["id"] for row in later]
        assert {order["clientId"] for order in found} == {None}
        assert server.paths == ["/v1/intents?clientId=nvda-exit-1&limit=2"]

    @pytest.mark.parametrize(
        "change",
        [
            {"clientId": "nvda-exit-2"},
            {"part": None},
            {"source": "conditional"},
            {"source": "follow"},
            {"source": None},
        ],
    )
    def test_a_lookup_still_rejects_a_row_that_is_neither_its_own_nor_a_later_part(self, change: Any) -> None:
        rows = self.parts()
        rows[0] = {**rows[0], **change}
        client, server = callside(lambda _: httpx.Response(200, json={"orders": rows}))
        with pytest.raises(CallsideError) as err:
            client.orders(client_id="nvda-exit-1")
        assert (err.value.code, err.value.status) == ("unexpected_reply", 200)
        assert len(server.seen) == 3

    def test_a_list_without_a_client_id_takes_every_order(self) -> None:
        rows = [{**row, "clientId": "other"} for row in self.parts()]
        client, _ = callside(lambda _: httpx.Response(200, json={"orders": rows}))
        assert len(client.orders()) == 3

    def test_a_placement_is_confirmed_only_by_its_own_client_id_even_for_a_part(self) -> None:
        reply = {"order": self.parts()[0], "repeated": True, "toSign": None}
        client, server = callside(lambda _: httpx.Response(200, json=reply))
        with pytest.raises(CallsideError) as err:
            client.sell("NVDA", {"value": 100, "unit": "percent"}, client_id="nvda-exit-1")
        assert (err.value.code, err.value.uncertain, err.value.client_id) == ("unexpected_reply", True, "nvda-exit-1")
        assert len(server.seen) == 1

    def test_a_stop_lookup_takes_no_row_without_its_client_id(self) -> None:
        part = {"clientId": None, "part": {"value": 3.75, "unit": "shares"}, "source": "claude"}
        stop = {**fixture("samples/conditional.json")["conditional"], **part}
        client, _ = callside(lambda _: httpx.Response(200, json={"conditionals": [stop]}))
        with pytest.raises(CallsideError) as err:
            client.conditionals(client_id="nvda-protection-1")
        assert err.value.code == "unexpected_reply"


def test_a_stop_cancelled_too_late_names_the_order_that_can_still_fill() -> None:
    sent = "9e2c4b7a-1d3f-4a5e-8b6c-7d8e9f0a1b04"
    stop = {
        **fixture("samples/conditional.json")["conditional"],
        "status": "cancelled",
        "code": "too_late",
        "detail": "An order had already been sent. It can still go through.",
        "orderId": sent,
        "orderStatus": "submitting",
        "doneAt": "2026-12-23T19:20:00.000Z",
    }
    client, server = callside(lambda _: httpx.Response(200, json={"conditional": stop}))
    cancelled = client.cancel_conditional(stop["id"])
    assert (cancelled["status"], cancelled["code"], cancelled["orderId"]) == ("cancelled", "too_late", sent)
    assert server.methods == ["DELETE"]


def test_an_exact_lookup_rejects_a_different_client_id() -> None:
    tries = 0

    def reply(_: httpx.Request) -> httpx.Response:
        nonlocal tries
        tries += 1
        row = {"id": "1", "status": "open", "clientId": "other" if tries == 1 else "mine"}
        return httpx.Response(200, json={"conditionals": [row]})

    client, server = callside(reply)
    assert client.conditionals(client_id="mine")[0]["clientId"] == "mine"
    assert server.paths == ["/v1/conditionals?clientId=mine"] * 2


class TestSettled:
    @staticmethod
    def at(status: str, id: str = "1") -> httpx.Response:
        return httpx.Response(200, json={"order": {"id": id, "status": status}, "toSign": None})

    def test_a_fill_ends_the_wait(self) -> None:
        client, _ = callside(lambda _: httpx.Response(200, json=fixture("samples/filled.json")))
        order = client.settled("0b6f6d1e-6f1c-4c55-9a51-6f0d3f9c2a10")
        assert order["filled"] == {"shares": 0.1804, "usd": 25, "price": 138.58, "feeUsd": 0.03}

    def test_one_still_on_its_way_comes_back_as_it_stands(self) -> None:
        client, _ = callside(lambda _: self.at("held"))
        assert client.settled("1", 0.3)["status"] == "held"

    def test_a_late_fill_for_another_order_does_not_replace_the_last_status(self) -> None:
        answers = iter([self.at("queued"), self.at("filled", id="2")])
        client, server = callside(lambda _: next(answers, self.at("filled", id="2")))
        assert client.settled("1", 0.5)["status"] == "queued"
        assert len(server.seen) >= 2

    def test_a_short_outage_and_being_asked_to_slow_down_are_waited_out(self) -> None:
        answers = iter([self.at("queued"), lost(502), refusal("slow_down", 429), lost(504), self.at("filled")])
        client, _ = callside(lambda _: next(answers))
        assert client.settled("1", 10)["status"] == "filled"

    def test_a_refusal_ends_it(self) -> None:
        client, server = callside(lambda _: refusal("unknown_order", 404))
        with pytest.raises(CallsideError) as err:
            client.settled("1")
        assert err.value.code == "unknown_order"
        assert len(server.seen) == 1

    def test_no_request_waits_past_the_time_given(self) -> None:
        timeouts: list[float] = []

        def reply(request: httpx.Request) -> httpx.Response:
            timeouts.append(request.extensions["timeout"]["read"])
            raise httpx.ReadTimeout("timed out", request=request)

        client, _ = callside(reply)
        started = time.monotonic()
        with pytest.raises(CallsideError) as err:
            client.settled("1", 1.0)
        assert (err.value.code, err.value.uncertain) == ("no_answer", True)
        assert time.monotonic() - started < 1.5
        assert timeouts
        assert max(timeouts) <= 1.0

    def test_it_waits_for_the_whole_time_it_was_given(self) -> None:
        client, _ = callside(lambda _: self.at("queued"))
        started = time.monotonic()
        assert client.settled("1", 1.0)["status"] == "queued"
        assert 0.9 <= time.monotonic() - started < 1.6
