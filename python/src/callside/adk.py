"""Read-only Callside market tools for Google's Agent Development Kit (ADK).

`callside_tools(client)` returns `list_tokens` and `get_token`, the ADK versions of the TypeScript SDK's `listTokens`
and `getToken`. They take the same inputs within the same limits and give the same results. They read public market
data through the client, need no key and place no orders.
"""

from __future__ import annotations

try:
    from google.adk.tools.base_tool import BaseTool
except ImportError as error:
    raise ImportError(
        "callside.adk needs Google's Agent Development Kit. Install callside-sdk with the adk extra, on Python 3.11 "
        "or later."
    ) from error

import asyncio
import copy
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any

from google.adk.agents.llm_agent import ToolUnion
from google.adk.tools.tool_context import ToolContext
from google.genai import types
from pydantic import TypeAdapter, ValidationError

from . import _tools
from ._async import AsyncCallside
from ._sync import Callside
from ._tools import GetTokenInput, ListTokensInput

Read = Callable[[Any], Awaitable[dict[str, Any]]]


class _Read(BaseTool):
    def __init__(self, name: str, description: str, given: type[Any], read: Read) -> None:
        super().__init__(name=name, description=description)
        self._given = TypeAdapter[Any](given)
        self._read = read

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters_json_schema=_tools.parameters(self._given.json_schema()),
        )

    async def run_async(self, *, args: dict[str, Any], tool_context: ToolContext) -> dict[str, Any]:
        try:
            given = self._given.validate_python(args)
        except ValidationError as error:
            return _tools.refusal(error)
        try:
            return await self._read(given)
        except Exception:
            return copy.deepcopy(_tools.READ_FAILED)


def callside_tools(
    client: Callside | AsyncCallside, *, now: Callable[[], datetime] = _tools.utc_now
) -> list[ToolUnion]:
    """`list_tokens` and `get_token`, for an agent's `tools`.

    Each tool checks the model's arguments before it reads anything. Each result is a dict with `ok`. Arguments that
    fail the checks give `{"ok": False, "error": {"code": "bad_input", ...}}` and read nothing, and the message names
    each field at fault so the model can correct the call. A failed read gives `read_failed` with a fixed message, never
    the upstream one. A `Callside` client reads in a worker thread, so the agent's event loop keeps running. `now`
    returns the time, with its timezone, that `chainlinkAgeSeconds` is measured at.
    """

    async def tokens(given: ListTokensInput) -> dict[str, Any]:
        query, everything = given.get("query"), given.get("includeUntradable", False)
        if isinstance(client, AsyncCallside):
            found = await client.tokens(query, all=everything)
        else:
            found = await asyncio.to_thread(client.tokens, query, all=everything)
        return _tools.listing(found, given.get("limit"))

    async def token(given: GetTokenInput) -> dict[str, Any]:
        if isinstance(client, AsyncCallside):
            found = await client.token(given["symbol"])
        else:
            found = await asyncio.to_thread(client.token, given["symbol"])
        return _tools.lookup(found, now())

    return [
        _Read("list_tokens", _tools.LIST_TOKENS, ListTokensInput, tokens),
        _Read("get_token", _tools.GET_TOKEN, GetTokenInput, token),
    ]
