"""What the Python agent tools share with the TypeScript SDK's src/tools.ts: descriptions, input rules and results."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Annotated, Any

from pydantic import BeforeValidator, ConfigDict, Field, StringConstraints, ValidationError, with_config
from typing_extensions import NotRequired, TypedDict

from .types import Token, TokenDetail, TokenList

DEFAULT_LIMIT = 20
QUERY_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$"
SYMBOL_PATTERN = r"^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$"

LIST_TOKENS = (
    "List tokens on Callside with prices in USD per share, the market session and any hold code. "
    "A null price means unavailable. A token can be on hold in any session. "
    "Results do not show whether a person is eligible to trade."
)
GET_TOKEN = (
    "Get one Callside token by symbol, with its hold code, issuer pauses and reference prices in USD per share. "
    "chainlinkAgeSeconds is the age of the Chainlink price only, and null means unknown. "
    "Results do not show whether a person is eligible to trade."
)
QUERY = "Company name or symbol to search for"
INCLUDE_UNTRADABLE = "Also list tokens that cannot be traded on Callside"
LIMIT = f"Maximum tokens to return. Defaults to {DEFAULT_LIMIT}"
SYMBOL = "Token symbol exactly as listed, such as NVDA"

# Fixed text only, so upstream error messages never reach the model.
READ_FAILED = {"ok": False, "error": {"code": "read_failed", "message": "Callside data could not be read."}}


def whole(value: object) -> object:
    # JSON has one kind of number, so 5.0 is the integer 5, as it is for the TypeScript tools.
    return int(value) if isinstance(value, float) and value.is_integer() else value


# ADK and LlamaIndex hand a tool the model's arguments as they came, so for their tools these types do all the checking.
# A field can be left out, but an explicit null is refused, as the AI SDK and LangChain tools refuse it: the schema the
# model sees has no null.


@with_config(ConfigDict(extra="forbid"))
class ListTokensInput(TypedDict):
    query: NotRequired[Annotated[str, StringConstraints(strict=True, pattern=QUERY_PATTERN), Field(description=QUERY)]]
    includeUntradable: NotRequired[Annotated[bool, Field(strict=True, description=INCLUDE_UNTRADABLE)]]
    limit: NotRequired[Annotated[int, Field(strict=True, ge=1, le=50, description=LIMIT), BeforeValidator(whole)]]


@with_config(ConfigDict(extra="forbid"))
class GetTokenInput(TypedDict):
    symbol: Annotated[str, StringConstraints(strict=True, pattern=SYMBOL_PATTERN), Field(description=SYMBOL)]


def parameters(schema: dict[str, Any]) -> dict[str, Any]:
    """The JSON schema the model sees for one of the input types above, as the TypeScript tools define it."""
    properties = {
        name: {key: value for key, value in field.items() if key != "title"}
        for name, field in schema["properties"].items()
    }
    required = {"required": schema["required"]} if schema.get("required") else {}
    return {"type": "object", "properties": properties, **required, "additionalProperties": False}


def refusal(error: ValidationError) -> dict[str, Any]:
    """`bad_input`, naming each field at fault so the model can correct the call."""
    problems = "; ".join(
        f"{'.'.join(str(part) for part in problem['loc']) or 'arguments'}: {problem['msg']}"
        for problem in error.errors()
    )
    return {"ok": False, "error": {"code": "bad_input", "message": problems}}


def utc_now() -> datetime:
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


def listing(found: TokenList, limit: int | None) -> dict[str, Any]:
    """The `listTokens` result for one read of `tokens`."""
    limit = DEFAULT_LIMIT if limit is None else limit
    market, tokens = found["market"], found["tokens"]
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


def lookup(token: TokenDetail, checked: datetime) -> dict[str, Any]:
    """The `getToken` result for one read of `token`, with the Chainlink price's age at `checked`."""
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
