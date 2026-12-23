"""Read-only Callside market tools for CrewAI agents.

`callside_tools(client)` returns `list_tokens` and `get_token`, the CrewAI versions of the TypeScript SDK's `listTokens`
and `getToken`. They take the same inputs within the same limits and give the same results, as JSON text. They read
public market data through the client, need no key and place no orders.
"""

from __future__ import annotations

try:
    from crewai.tools import BaseTool
except ImportError as error:
    raise ImportError(
        "callside.crewai needs CrewAI. Install callside-sdk with the crewai extra, on Python 3.10 to 3.13."
    ) from error

import json
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any

# CrewAI skips its cache, reads as well as writes, only for a tool whose cache_function is this function itself.
from crewai.tools.base_tool import _never_cache_function
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

from ._sync import Callside
from .types import Token

DEFAULT_LIMIT = 20
READ_FAILED = {"ok": False, "error": {"code": "read_failed", "message": "Callside data could not be read."}}


def _whole(value: object) -> object:
    # JSON has one kind of number, so 5.0 is the integer 5, as it is for the TypeScript tools.
    return int(value) if isinstance(value, float) and value.is_integer() else value


class ListTokensInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: Annotated[str, StringConstraints(strict=True, pattern=r"^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$")] | None = (
        Field(None, description="Company name or symbol to search for")
    )
    includeUntradable: Annotated[bool, Field(strict=True)] | None = Field(
        None, description="Also list tokens that cannot be traded on Callside"
    )
    limit: Annotated[int, Field(strict=True, ge=1, le=50), BeforeValidator(_whole)] | None = Field(
        None, description=f"Maximum tokens to return. Defaults to {DEFAULT_LIMIT}"
    )


class GetTokenInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    symbol: Annotated[str, StringConstraints(strict=True, pattern=r"^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$")] = (
        Field(description="Token symbol exactly as listed, such as NVDA")
    )


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _summary(token: Token) -> dict[str, Any]:
    hold = token["hold"]
    return {
        "symbol": token["symbol"],
        "name": token["name"],
        "tradable": token["tradable"],
        "price": token["price"],
        "change24h": token["change24h"],
        "holdCode": hold.get("code") if hold else None,
        "roundTheClock": token["roundTheClock"],
    }


def _age(at: str | None, now: datetime) -> int | None:
    if at is None:
        return None
    try:
        # Python 3.10 reads no "Z" suffix.
        age = now - datetime.fromisoformat(at[:-1] + "+00:00" if at.endswith("Z") else at)
    except (TypeError, ValueError):
        return None
    return age // timedelta(seconds=1) if age >= timedelta(0) else None


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class _Read(BaseTool):
    client: Callside = Field(exclude=True)
    now: Callable[[], datetime] = Field(default=_utc_now, exclude=True)

    def _run(self, *args: Any, **kwargs: Any) -> str:
        if args:
            raise TypeError(f"Pass the arguments of {self.name} by name.")
        given = self.args_schema.model_validate(kwargs)
        try:
            result = self._read(given)
        except Exception:
            # Fixed text only, so upstream error messages never reach the model.
            result = READ_FAILED
        return json.dumps(result, ensure_ascii=False, separators=(",", ":"))

    def _read(self, given: Any) -> dict[str, Any]:
        raise NotImplementedError


class _ListTokens(_Read):
    name: str = "list_tokens"
    description: str = (
        "List tokens on Callside with prices in USD per share, the market session and any hold code. "
        "A null price means unavailable. A token can be on hold in any session. "
        "Results do not show whether a person is eligible to trade."
    )
    args_schema: type[BaseModel] = ListTokensInput

    def _read(self, given: ListTokensInput) -> dict[str, Any]:
        listing = self.client.tokens(given.query, all=bool(given.includeUntradable))
        limit = DEFAULT_LIMIT if given.limit is None else given.limit
        market, tokens = listing["market"], listing["tokens"]
        return {
            "ok": True,
            "market": {
                "at": market["at"],
                "session": market["session"],
                "holiday": market["holiday"],
                "next": market["next"],
            },
            "tokens": [_summary(token) for token in tokens[:limit]],
            "total": len(tokens),
            "truncated": len(tokens) > limit,
        }


class _GetToken(_Read):
    name: str = "get_token"
    description: str = (
        "Get one Callside token by symbol, with its hold code, issuer pauses and reference prices in USD per share. "
        "chainlinkAgeSeconds is the age of the Chainlink price only, and null means unknown. "
        "Results do not show whether a person is eligible to trade."
    )
    args_schema: type[BaseModel] = GetTokenInput

    def _read(self, given: GetTokenInput) -> dict[str, Any]:
        token = self.client.token(given.symbol)
        checked = self.now()
        reference, issuer = token["reference"], token["issuer"]
        return {
            "ok": True,
            "token": {
                **_summary(token),
                "session": token["session"],
                "multiplier": token["multiplier"],
                "nextMultiplier": token["nextMultiplier"],
                "issuer": {"paused": issuer["paused"], "oraclePaused": issuer["oraclePaused"]},
                "reference": {
                    "price": reference["price"],
                    "source": reference["source"],
                    "chainlink": reference["chainlink"],
                    "chainlinkAt": reference["chainlinkAt"],
                    "chainlinkAgeSeconds": _age(reference["chainlinkAt"], checked),
                    "robinhood": reference["robinhood"],
                    "pools": reference["pools"],
                    "bandBps": reference["bandBps"],
                },
            },
            "checkedAt": _iso(checked),
        }


def callside_tools(client: Callside, *, now: Callable[[], datetime] = _utc_now) -> list[BaseTool]:
    """`list_tokens` and `get_token`, for an agent's `tools`.

    CrewAI checks the model's arguments against each tool's schema before the tool reads anything, and refuses the
    call otherwise. Each result is JSON with `ok`. A failed read gives `{"ok": false, "error": {"code": "read_failed",
    ...}}` and never the upstream message. Prices move, so a crew with caching on neither stores these results nor
    answers a call from its cache. `now` returns the time, with its timezone, that `chainlinkAgeSeconds` is measured at.
    """
    return [
        _ListTokens(client=client, now=now, cache_function=_never_cache_function),
        _GetToken(client=client, now=now, cache_function=_never_cache_function),
    ]
