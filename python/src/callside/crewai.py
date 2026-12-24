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
from datetime import datetime
from typing import Annotated, Any

# CrewAI skips its cache, reads as well as writes, only for a tool whose cache_function is this function itself.
from crewai.tools.base_tool import _never_cache_function
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

from . import _tools
from ._sync import Callside


class ListTokensInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: Annotated[str, StringConstraints(strict=True, pattern=_tools.QUERY_PATTERN)] | None = Field(
        None, description=_tools.QUERY
    )
    includeUntradable: Annotated[bool, Field(strict=True)] | None = Field(None, description=_tools.INCLUDE_UNTRADABLE)
    limit: Annotated[int, Field(strict=True, ge=1, le=50), BeforeValidator(_tools.whole)] | None = Field(
        None, description=_tools.LIMIT
    )


class GetTokenInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    symbol: Annotated[str, StringConstraints(strict=True, pattern=_tools.SYMBOL_PATTERN)] = Field(
        description=_tools.SYMBOL
    )


class _Read(BaseTool):
    client: Callside = Field(exclude=True)
    now: Callable[[], datetime] = Field(default=_tools.utc_now, exclude=True)

    def _run(self, *args: Any, **kwargs: Any) -> str:
        if args:
            raise TypeError(f"Pass the arguments of {self.name} by name.")
        given = self.args_schema.model_validate(kwargs)
        try:
            result = self._read(given)
        except Exception:
            result = _tools.READ_FAILED
        return json.dumps(result, ensure_ascii=False, separators=(",", ":"))

    def _read(self, given: Any) -> dict[str, Any]:
        raise NotImplementedError


class _ListTokens(_Read):
    name: str = "list_tokens"
    description: str = _tools.LIST_TOKENS
    args_schema: type[BaseModel] = ListTokensInput

    def _read(self, given: ListTokensInput) -> dict[str, Any]:
        return _tools.listing(self.client.tokens(given.query, all=bool(given.includeUntradable)), given.limit)


class _GetToken(_Read):
    name: str = "get_token"
    description: str = _tools.GET_TOKEN
    args_schema: type[BaseModel] = GetTokenInput

    def _read(self, given: GetTokenInput) -> dict[str, Any]:
        token = self.client.token(given.symbol)
        return _tools.lookup(token, self.now())


def callside_tools(client: Callside, *, now: Callable[[], datetime] = _tools.utc_now) -> list[BaseTool]:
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
