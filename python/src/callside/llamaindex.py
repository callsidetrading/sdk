"""Read-only Callside market tools for LlamaIndex agents.

`callside_tools(client)` returns `list_tokens` and `get_token`, the LlamaIndex versions of the TypeScript SDK's
`listTokens` and `getToken`. They take the same inputs within the same limits and give the same results. They read
public market data through the client, need no key and place no orders.
"""

from __future__ import annotations

try:
    from llama_index.core.tools import BaseTool, FunctionTool, ToolMetadata
except ImportError as error:
    raise ImportError(
        "callside.llamaindex needs LlamaIndex. Install callside-sdk with the llamaindex extra, on Python 3.11 or later."
    ) from error

import asyncio
import copy
import json
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any, ClassVar

from pydantic import BaseModel, TypeAdapter, ValidationError

from . import _tools
from ._async import AsyncCallside
from ._sync import Callside


class _Arguments(BaseModel):
    """The definition of a tool's arguments, for code that reads `fn_schema`, such as LlamaIndex's Gemini integration.

    LlamaIndex checks no arguments against it, so each tool checks them itself, against `rules`.
    """

    rules: ClassVar[TypeAdapter[Any]]

    @classmethod
    def model_json_schema(cls, *args: Any, **kwargs: Any) -> dict[str, Any]:
        return _tools.parameters(cls.rules.json_schema())


class _ListTokensArguments(_Arguments):
    rules = TypeAdapter(_tools.ListTokensInput)


class _GetTokenArguments(_Arguments):
    rules = TypeAdapter(_tools.GetTokenInput)


class _Metadata(ToolMetadata):
    def get_parameters_dict(self) -> dict[str, Any]:
        # LlamaIndex's own version keeps only some keys, so the model would not see additionalProperties.
        assert self.fn_schema is not None
        parameters: dict[str, Any] = self.fn_schema.model_json_schema()
        return parameters


def _as_json(result: dict[str, Any]) -> str:
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


async def _as_json_async(result: dict[str, Any]) -> str:
    return _as_json(result)


def _tool(
    name: str, description: str, arguments: type[_Arguments], read: Callable[[Any], Awaitable[dict[str, Any]]]
) -> FunctionTool:
    async def run(**given: Any) -> dict[str, Any]:
        try:
            checked = arguments.rules.validate_python(given)
        except ValidationError as error:
            return _tools.refusal(error)
        try:
            return await read(checked)
        except Exception:
            return copy.deepcopy(_tools.READ_FAILED)

    # The model reads the result as JSON. LlamaIndex would otherwise show it the Python repr of the dict.
    return FunctionTool(
        async_fn=run,
        metadata=_Metadata(name=name, description=description, fn_schema=arguments),
        callback=_as_json,
        async_callback=_as_json_async,
    )


def callside_tools(
    client: Callside | AsyncCallside, *, now: Callable[[], datetime] = _tools.utc_now
) -> list[BaseTool | Callable[..., Any]]:
    """`list_tokens` and `get_token`, as `FunctionTool`s for an agent's `tools`.

    Each tool checks the model's arguments before it reads anything. The model reads each result as JSON with `ok`, and
    `ToolOutput.raw_output` holds the same result as a dict. Arguments that fail the checks give
    `{"ok": false, "error": {"code": "bad_input", ...}}` and read nothing, and the message names each field at fault so
    the model can correct the call. A failed read gives `read_failed` with a fixed message, never the upstream one. A
    `Callside` client reads in a worker thread, so the agent's event loop keeps running. `now` returns the time, with
    its timezone, that `chainlinkAgeSeconds` is measured at.
    """

    async def tokens(given: _tools.ListTokensInput) -> dict[str, Any]:
        query, everything = given.get("query"), given.get("includeUntradable", False)
        if isinstance(client, AsyncCallside):
            found = await client.tokens(query, all=everything)
        else:
            found = await asyncio.to_thread(client.tokens, query, all=everything)
        return _tools.listing(found, given.get("limit"))

    async def token(given: _tools.GetTokenInput) -> dict[str, Any]:
        if isinstance(client, AsyncCallside):
            found = await client.token(given["symbol"])
        else:
            found = await asyncio.to_thread(client.token, given["symbol"])
        return _tools.lookup(found, now())

    return [
        _tool("list_tokens", _tools.LIST_TOKENS, _ListTokensArguments, tokens),
        _tool("get_token", _tools.GET_TOKEN, _GetTokenArguments, token),
    ]
