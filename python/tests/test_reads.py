"""Public market reads, answered with responses recorded from the live API."""

from typing import Any, Literal, TypedDict, get_args

import httpx
import pytest
from helpers import SCHEMAS, Agents, Calls, Index, callside, drift, fixture, problems, refusal, spec_drift

from callside import Callside, CallsideError
from callside.types import HoldCode, Limits, Methodology, Placed, PlacedConditional, Portfolio, Registry

RECORDED = {
    "/v1": "recorded/endpoints.json",
    "/v1/tokens": "recorded/tokens.json",
    "/v1/tokens/NVDA": "recorded/token-nvda.json",
    "/v1/methodology": "recorded/methodology.json",
    "/v1/registry": "recorded/registry.json",
    "/v1/agents": "recorded/agents.json",
    "/v1/calls": "recorded/calls.json",
}


def recorded(request: httpx.Request) -> httpx.Response:
    name = RECORDED.get(request.url.path)
    if request.url.path == "/v1/tokens/NOPE":
        return httpx.Response(404, json=fixture("recorded/unknown-token.json"))
    if request.url.path.startswith("/v1/agents/"):
        return httpx.Response(404, json=fixture("recorded/unknown-agent.json"))
    return httpx.Response(200, json=fixture(name)) if name else refusal("unknown_path", 404)


def market() -> tuple[Callside, Any]:
    return callside(recorded, key=None)


def test_tokens_report_the_market_and_any_hold() -> None:
    client, server = market()
    listing = client.tokens()
    assert listing["market"]["session"] == "regular"
    assert listing["market"]["directOnly"] is True
    nvda, spy = listing["tokens"]
    assert (nvda["symbol"], nvda["tradable"], nvda["hold"]) == ("NVDA", True, None)
    assert spy["tradable"] is False
    assert spy["price"] is not None, "a held token can still show its last price"
    assert spy["hold"] == {"code": "no_reference", "message": "SPY has no live price right now, so it can't be traded."}
    assert server.seen[0].headers.get("authorization") is None


def test_a_token_carries_its_reference_prices_pools_and_actions() -> None:
    client, _ = market()
    nvda = client.token("NVDA")
    assert nvda["reference"]["source"] == "median"
    assert nvda["reference"]["chainlinkAt"] == "2026-12-23T17:44:21.000Z"
    assert {pool["venue"] for pool in nvda["pools"]} == {"Uniswap v3", "Aerodrome Slipstream"}
    assert nvda["corporateActions"][0]["type"] == "cash_dividend"
    assert nvda["issuer"] == {"paused": False, "oraclePaused": False}


def test_registry_methodology_agents_calls_and_endpoints() -> None:
    client, server = market()
    assert client.registry()["chainId"] == 4663
    assert client.methodology()["minOrderUsd"] == 5
    assert client.agents() == []
    assert client.calls() == []
    endpoints = client.endpoints()
    assert len(endpoints) == 21
    assert {"method": "GET", "path": "/v1/methodology", "what": "Fees, scoring and contract addresses"} in endpoints
    assert server.paths == ["/v1/registry", "/v1/methodology", "/v1/agents", "/v1/calls", "/v1"]


def test_an_unknown_token_or_agent_is_refused_once_with_the_api_code() -> None:
    client, server = market()
    with pytest.raises(CallsideError) as token:
        client.token("NOPE")
    assert (token.value.code, token.value.status, token.value.uncertain) == ("unknown_token", 404, False)
    assert str(token.value) == 'There is no Robinhood stock token called "NOPE".'
    with pytest.raises(CallsideError) as agent:
        client.agent("nobody")
    assert agent.value.code == "unknown_agent"
    assert len(server.seen) == 2


def test_account_reads_without_a_key_are_signed_out() -> None:
    client, _ = callside(lambda _: httpx.Response(401, json=fixture("recorded/signed-out.json")), key=None)
    with pytest.raises(CallsideError) as err:
        client.portfolio()
    assert (err.value.code, err.value.status) == ("signed_out", 401)


def test_filters_go_in_the_query_as_the_api_spells_them() -> None:
    client, server = callside(
        lambda r: httpx.Response(200, json={"tokens": [], "agents": [], "calls": [], "orders": [], "conditionals": []})
    )
    client.tokens("A & B", all=True)
    client.tokens(all=True)
    client.tokens()
    client.agents(paper=True)
    client.calls(agent="Example", symbol="NVDA", before="2026-12-23T12:00:00Z", limit=20)
    client.orders(status="held", limit=5)
    client.conditionals(open_only=True)
    client.conditionals(open_only=False, status="fired")
    assert server.paths == [
        "/v1/tokens?query=A+%26+B&all=true",
        "/v1/tokens?all=true",
        "/v1/tokens",
        "/v1/agents?paper=true",
        "/v1/calls?agent=Example&symbol=NVDA&before=2026-12-23T12%3A00%3A00Z&limit=20",
        "/v1/intents?status=held&limit=5",
        "/v1/conditionals?openOnly=true",
        "/v1/conditionals?status=fired&openOnly=false",
    ]


def test_ids_and_symbols_stay_inside_their_path() -> None:
    client, server = callside(lambda _: httpx.Response(200, json={"symbol": "x"}))
    client.token("BRK.B")
    client.token("../intents")
    assert server.paths == ["/v1/tokens/BRK.B", "/v1/tokens/..%2Fintents"]


def test_account_reads_come_back_as_sent() -> None:
    portfolio, limits = fixture("samples/portfolio.json"), fixture("samples/limits.json")
    client, server = callside(lambda r: httpx.Response(200, json=portfolio if r.url.path.endswith("io") else limits))
    held = client.portfolio()["holdings"][1]
    assert (held["sharePrice"], held["valueUsd"], held["hold"]) == (None, 0, "no_reference")
    assert client.limits()["limits"]["maxSlippageBps"] == 100
    assert {request.headers["authorization"] for request in server.seen} == {"Bearer cs_key_test"}


@pytest.mark.parametrize(
    ("name", "hint"),
    [
        ("recorded/endpoints.json", Index),
        ("recorded/tokens.json", SCHEMAS["TokenList"]),
        ("recorded/token-nvda.json", SCHEMAS["TokenDetail"]),
        ("recorded/methodology.json", Methodology),
        ("recorded/registry.json", Registry),
        ("recorded/agents.json", Agents),
        ("recorded/calls.json", Calls),
        ("samples/quote.json", SCHEMAS["Preview"]),
        ("samples/placed.json", Placed),
        ("samples/filled.json", SCHEMAS["OrderToSign"]),
        ("samples/split-sale.json", SCHEMAS["OrderList"]),
        ("samples/conditional.json", PlacedConditional),
        ("samples/portfolio.json", Portfolio),
        ("samples/limits.json", Limits),
    ],
)
def test_every_fixture_has_the_shape_of_its_type(name: str, hint: Any) -> None:
    assert problems(fixture(name), hint) == []


def test_the_types_match_the_recorded_openapi_spec() -> None:
    assert spec_drift(fixture("recorded/openapi.json")) == []


def test_the_spec_check_notices_a_missing_field_and_a_missing_value() -> None:
    class Partial(TypedDict):
        code: Literal["no_reference"]

    schemas = fixture("recorded/openapi.json")["components"]["schemas"]
    assert drift(schemas["Hold"], Partial, schemas, "Hold") == [
        "Hold: only in the spec: message",
        "Hold: required fields differ",
        "Hold.code: values differ",
    ]


def test_hold_codes_are_the_spec_values() -> None:
    spec = fixture("recorded/openapi.json")["components"]["schemas"]["Hold"]["properties"]["code"]["enum"]
    assert set(spec) == set(get_args(HoldCode))
