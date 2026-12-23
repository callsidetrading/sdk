"""Public reads against the live API, and the types against the published spec. Run with CALLSIDE_LIVE=1."""

import os

import httpx
import pytest
from helpers import SCHEMAS, Agents, Calls, Index, problems, spec_drift

from callside import AsyncCallside, Callside, CallsideError
from callside.types import Methodology, Registry

pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(os.environ.get("CALLSIDE_LIVE") != "1", reason="set CALLSIDE_LIVE=1 to read the live API"),
]

ORIGIN = "https://callsidetrading.com"
SPEC = "https://docs.callsidetrading.com/openapi.json"


def test_public_reads_have_the_shape_of_their_types() -> None:
    with Callside(ORIGIN) as market:
        listing = market.tokens()
        assert problems(listing, SCHEMAS["TokenList"]) == []
        assert listing["tokens"], "no listed tokens"
        for token in listing["tokens"]:
            assert token["tradable"] == (token["hold"] is None)
            assert problems(market.token(token["symbol"]), SCHEMAS["TokenDetail"]) == []
        assert problems(market.tokens(all=True), SCHEMAS["TokenList"]) == []
        assert problems({"endpoints": market.endpoints()}, Index) == []
        assert problems(market.registry(), Registry) == []
        assert problems(market.methodology(), Methodology) == []
        assert problems({"agents": market.agents()}, Agents) == []
        assert problems({"calls": market.calls(limit=5)}, Calls) == []
        with pytest.raises(CallsideError) as err:
            market.token("NOPE")
        assert (err.value.code, err.value.status) == ("unknown_token", 404)


@pytest.mark.anyio
async def test_the_async_client_reads_the_same_market() -> None:
    async with AsyncCallside(ORIGIN) as market:
        listing = await market.tokens()
        assert problems(listing, SCHEMAS["TokenList"]) == []


def test_the_types_match_the_published_spec() -> None:
    spec = httpx.get(SPEC, timeout=20).raise_for_status().json()
    assert spec_drift(spec) == []
