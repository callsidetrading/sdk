"""A stand-in Callside that answers from fixtures, and checks of values and types against the OpenAPI schemas."""

from __future__ import annotations

import json
import types
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, TypedDict, Union, get_args, get_origin, get_type_hints, is_typeddict

import httpx

from callside import AsyncCallside, AsyncWallet, Callside, Wallet
from callside.types import (
    Agent,
    AgentDetail,
    Call,
    Conditional,
    Endpoint,
    Limits,
    Market,
    Methodology,
    Order,
    Placed,
    PlacedConditional,
    Portfolio,
    Preview,
    Registry,
    TokenDetail,
    TokenList,
    ToSign,
)

URL = "https://callside.test"
KEY = "cs_key_test"
FIXTURES = Path(__file__).parent / "fixtures"
Handler = Callable[[httpx.Request], httpx.Response]


def fixture(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text())


def refusal(code: str, status: int) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": code, "message": "A reason in words."}})


def lost(status: int = 503) -> httpx.Response:
    return httpx.Response(status, text="<html>Bad gateway</html>")


class Recorder:
    """Answers each request with `handler` and keeps it."""

    def __init__(self, handler: Handler) -> None:
        self.handler = handler
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        return self.handler(request)

    @property
    def paths(self) -> list[str]:
        return [request.url.raw_path.decode() for request in self.seen]

    @property
    def methods(self) -> list[str]:
        return [request.method for request in self.seen]

    @property
    def bodies(self) -> list[Any]:
        return [json.loads(request.content) if request.content else None for request in self.seen]


def callside(handler: Handler, key: str | None = KEY, wallet: Wallet | None = None) -> tuple[Callside, Recorder]:
    recorder = Recorder(handler)
    return Callside(URL, key=key, wallet=wallet, transport=httpx.MockTransport(recorder)), recorder


def async_callside(
    handler: Handler, key: str | None = KEY, wallet: AsyncWallet | None = None
) -> tuple[AsyncCallside, Recorder]:
    recorder = Recorder(handler)
    return AsyncCallside(URL, key=key, wallet=wallet, transport=httpx.MockTransport(recorder)), recorder


def problems(value: Any, hint: Any, path: str = "$") -> list[str]:
    """Where `value` differs from the type `hint`, as JSON paths. Extra keys count."""
    origin = get_origin(hint)
    if hint is Any:
        return []
    if origin in (Union, types.UnionType):
        branches = [problems(value, arg, path) for arg in get_args(hint)]
        return [] if any(not found for found in branches) else [f"{path}: {value!r} is not {hint}"]
    if origin is Literal:
        ok = any(value == arg and type(value) is type(arg) for arg in get_args(hint))
        return [] if ok else [f"{path}: {value!r} is not one of {get_args(hint)}"]
    if is_typeddict(hint):
        if not isinstance(value, dict):
            return [f"{path}: not an object"]
        hints = get_type_hints(hint)
        found = [f"{path}: missing {key}" for key in sorted(hint.__required_keys__ - value.keys())]
        found += [f"{path}: unexpected {key}" for key in sorted(value.keys() - hints.keys())]
        for key in value.keys() & hints.keys():
            found += problems(value[key], hints[key], f"{path}.{key}")
        return found
    if origin is list:
        if not isinstance(value, list):
            return [f"{path}: not a list"]
        return [p for n, item in enumerate(value) for p in problems(item, get_args(hint)[0], f"{path}[{n}]")]
    if origin is dict:
        if not isinstance(value, dict):
            return [f"{path}: not an object"]
        return [p for key, item in value.items() for p in problems(item, get_args(hint)[1], f"{path}.{key}")]
    if hint is type(None):
        return [] if value is None else [f"{path}: not null"]
    if hint is float:
        return [] if isinstance(value, (int, float)) and not isinstance(value, bool) else [f"{path}: not a number"]
    if hint is int:
        return [] if isinstance(value, int) and not isinstance(value, bool) else [f"{path}: not an integer"]
    return [] if isinstance(value, hint) else [f"{path}: not {hint.__name__}"]


class Index(TypedDict):
    endpoints: list[Endpoint]


class Agents(TypedDict):
    agents: list[Agent]


class Calls(TypedDict):
    calls: list[Call]


class QuoteReply(TypedDict):
    quote: Preview


class OrderReply(TypedDict):
    order: Order
    toSign: ToSign | None


class Orders(TypedDict):
    orders: list[Order]


class Conditionals(TypedDict):
    conditionals: list[Conditional]


SCHEMAS: dict[str, Any] = {
    "Index": Index,
    "Market": Market,
    "TokenList": TokenList,
    "TokenDetail": TokenDetail,
    "AgentList": Agents,
    "AgentDetail": AgentDetail,
    "CallList": Calls,
    "Registry": Registry,
    "Methodology": Methodology,
    "Portfolio": Portfolio,
    "Limits": Limits,
    "Preview": QuoteReply,
    "PlacedOrder": Placed,
    "OrderToSign": OrderReply,
    "OrderList": Orders,
    "ConditionalList": Conditionals,
    "PlacedConditional": PlacedConditional,
}
"""Each response schema the SDK reads, and the type that stands for it."""


def _resolve(schema: dict[str, Any], schemas: dict[str, Any]) -> dict[str, Any]:
    if "$ref" in schema:
        return _resolve(schemas[schema["$ref"].rsplit("/", 1)[1]], schemas)
    options = [option for option in schema.get("anyOf", []) if option.get("type") != "null"]
    return _resolve(options[0], schemas) if len(options) == 1 else schema


def _without_none(hint: Any) -> Any:
    if get_origin(hint) in (Union, types.UnionType):
        rest = [arg for arg in get_args(hint) if arg is not type(None)]
        return rest[0] if len(rest) == 1 else hint
    return hint


def drift(schema: dict[str, Any], hint: Any, schemas: dict[str, Any], path: str) -> list[str]:
    """Where a type and an OpenAPI schema disagree on fields, required fields or allowed values, at any depth."""
    schema, hint = _resolve(schema, schemas), _without_none(hint)
    if is_typeddict(hint):
        fields, hints = schema.get("properties", {}), get_type_hints(hint)
        found = [f"{path}: only in the spec: {key}" for key in sorted(fields.keys() - hints.keys())]
        found += [f"{path}: only in the type: {key}" for key in sorted(hints.keys() - fields.keys())]
        if set(schema.get("required", [])) != hint.__required_keys__:
            found.append(f"{path}: required fields differ")
        for key in sorted(fields.keys() & hints.keys()):
            found += drift(fields[key], hints[key], schemas, f"{path}.{key}")
        return found
    if get_origin(hint) is list and "items" in schema:
        return drift(schema["items"], get_args(hint)[0], schemas, f"{path}[]")
    if get_origin(hint) is Literal and "enum" in schema and set(schema["enum"]) - {None} != set(get_args(hint)):
        return [f"{path}: values differ"]
    return []


def spec_drift(spec: dict[str, Any]) -> list[str]:
    schemas = spec["components"]["schemas"]
    return [found for name, hint in SCHEMAS.items() for found in drift(schemas[name], hint, schemas, name)]
