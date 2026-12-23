import json
from typing import Any

import httpx
import pytest

from callside.paper import AsyncPaperClient, PaperClient, PaperDecision, PaperError

KEY = "paper_" + "d" * 64
URL = "https://paper.callside.test"
DECISION: PaperDecision = {"side": "buy", "percent": 1.15}
ENTRY = {"id": "a", "season": "pilot"}


def paper(reply: Any) -> PaperClient:
    return PaperClient(URL, KEY, transport=httpx.MockTransport(reply))


def test_sends_only_paper_decisions_and_returns_only_matching_receipt_fields() -> None:
    seen: list[str] = []

    def reply(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        assert request.headers["authorization"] == f"Bearer {KEY}"
        assert request.method == "POST"
        value = json.loads(request.content)
        assert value == DECISION
        if request.url.path == "/v1/check":
            return httpx.Response(200, json={**ENTRY, "valid": True, "accepted": False, "debug": KEY})
        return httpx.Response(200, json={**ENTRY, "at": 20, "received": 10, "value": value, "debug": KEY})

    client = paper(reply)
    assert client.check(DECISION) == {**ENTRY, "valid": True, "accepted": False}
    assert client.submit(DECISION) == {**ENTRY, "at": 20, "received": 10, "value": DECISION}
    assert seen == ["/v1/check", "/v1/decisions"]
    assert KEY not in repr(client)


@pytest.mark.parametrize(
    "url",
    [
        "https://name:secret@example.invalid",
        "https://example.invalid/api",
        "http://example.invalid",
        "file:///tmp",
        "https://example.invalid?path=orders",
    ],
)
def test_refuses_an_origin_that_is_not_one(url: str) -> None:
    with pytest.raises(PaperError):
        PaperClient(url, KEY)


@pytest.mark.parametrize(
    "value",
    [
        {"side": "hold", "percent": 0.01},
        {"side": "buy", "percent": 0},
        {"side": "buy", "percent": 1.001},
        {"side": "sell", "percent": 100.01},
        {"side": "buy", "percent": float("nan")},
        {"side": "buy", "percent": True},
        {"side": "buy", "percent": 1.15, "symbol": "NVDA"},
        {"side": "other", "percent": 5},
    ],
)
def test_refuses_a_malformed_decision_locally(value: Any) -> None:
    def reply(_: httpx.Request) -> httpx.Response:
        raise AssertionError("unexpected request")

    with pytest.raises(PaperError) as err:
        paper(reply).submit(value)
    assert err.value.uncertain is False


def test_does_not_follow_a_redirect_retry_a_failed_submission_or_accept_a_mismatched_receipt() -> None:
    replies = [
        httpx.Response(307, headers={"location": f"{URL}/v1/orders"}),
        httpx.Response(200, json={**ENTRY, "at": 20, "received": 10, "value": {"side": "hold", "percent": 0}}),
        httpx.Response(409, json={"error": KEY}),
        httpx.Response(503, text=f"Error {KEY}"),
    ]
    client = paper(lambda _: replies.pop(0))
    outcomes = []
    for _ in range(4):
        with pytest.raises(PaperError) as err:
            client.submit(DECISION)
        outcomes.append((err.value.uncertain, err.value.status))
        assert KEY not in str(err.value)
    assert outcomes == [(True, 0), (True, 200), (False, 409), (True, 503)]
    assert replies == []


@pytest.mark.parametrize(
    ("sent", "echo"),
    [
        ({"side": "hold", "percent": 0}, {"side": "hold", "percent": False}),
        ({"side": "buy", "percent": 1}, {"side": "buy", "percent": True}),
    ],
)
def test_a_receipt_with_a_boolean_percent_does_not_match(sent: PaperDecision, echo: Any) -> None:
    client = paper(lambda _: httpx.Response(200, json={**ENTRY, "at": 20, "received": 10, "value": echo}))
    with pytest.raises(PaperError) as err:
        client.submit(sent)
    assert (err.value.uncertain, err.value.status) == (True, 200)


@pytest.mark.parametrize("path", ["check", "submit"])
def test_a_rate_limit_is_a_refusal_that_recorded_nothing(path: str) -> None:
    client = paper(lambda _: httpx.Response(429, json={"error": "Too many submissions"}))
    with pytest.raises(PaperError) as err:
        getattr(client, path)(DECISION)
    assert (err.value.status, err.value.uncertain) == (429, False)
    assert str(err.value) == "Too many paper requests. Wait a minute before sending another."


def test_a_rate_limit_stays_apart_from_a_status_the_client_does_not_know() -> None:
    replies = [httpx.Response(429, json={"error": "Too many submissions"}), httpx.Response(418, text="<html>")]
    client = paper(lambda _: replies.pop(0))
    outcomes = []
    for _ in range(2):
        with pytest.raises(PaperError) as err:
            client.submit(DECISION)
        outcomes.append((err.value.status, err.value.uncertain, err.value.message.startswith("Too many")))
    assert outcomes == [(429, False, True), (418, True, False)]


def test_keeps_what_went_wrong_underneath_as_the_cause() -> None:
    client = paper(lambda _: httpx.Response(200, text='{"id":', headers={"content-type": "application/json"}))
    with pytest.raises(PaperError) as err:
        client.submit(DECISION)
    assert (err.value.uncertain, err.value.status) == (True, 200)
    assert isinstance(err.value.__cause__, ValueError)


def test_says_what_a_paper_key_looks_like_where_the_service_was_not_found_and_which_origin_to_use() -> None:
    with pytest.raises(PaperError) as key:
        PaperClient(URL, "cs_key_test")
    assert str(key.value) == "Supply the paper key for this entrant: paper_ followed by 64 lowercase hex digits."
    with pytest.raises(PaperError) as origin:
        PaperClient("https://example.invalid/v1", KEY)
    assert str(origin.value) == "Use just the paper service origin, without a path: https://example.invalid"
    with pytest.raises(PaperError) as err:
        paper(lambda _: httpx.Response(404, text="<html>Not found</html>")).submit(DECISION)
    assert (err.value.status, err.value.uncertain) == (404, False)
    assert str(err.value) == f"The paper service wasn't found at {URL}."


@pytest.mark.anyio
async def test_the_async_client_checks_and_submits_alike() -> None:
    def reply(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/check":
            return httpx.Response(200, json={**ENTRY, "valid": True, "accepted": False})
        return httpx.Response(503)

    client = AsyncPaperClient(URL, KEY, transport=httpx.MockTransport(reply))
    assert (await client.check({"side": "hold", "percent": 0}))["valid"] is True
    with pytest.raises(PaperError) as err:
        await client.submit(DECISION)
    assert (err.value.uncertain, err.value.status) == (True, 503)
    await client.aclose()
