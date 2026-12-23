"""What the sync and async clients share: endpoints, the checks on each answer, and when to send again."""

from __future__ import annotations

import hashlib
import json
import re
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Generic, TypeVar, cast
from urllib.parse import quote, urlencode, urlsplit

from .types import (
    Agent,
    AgentDetail,
    Amount,
    Call,
    Cash,
    Conditional,
    ConditionalStatus,
    Endpoint,
    Limits,
    Methodology,
    Order,
    OrderStatus,
    Placed,
    PlacedConditional,
    Portfolio,
    Preview,
    Registry,
    Side,
    TokenDetail,
    TokenList,
    ToSign,
    Trigger,
)

T = TypeVar("T")
Data = dict[str, Any]
Check = Callable[[Data], bool]

TRIES = 3
BACKOFF_S = 0.3
ANSWER_S = 20.0
# An order expires two minutes after it was sent. The third covers a late answer.
SETTLES_S = 180.0
SETTLED = frozenset({"filled", "failed", "expired", "cancelled"})
ORDER_STATES = frozenset({"awaiting_approval", "queued", "submitting", "held", *SETTLED})
CONDITIONAL_STATES = frozenset({"open", "fired", "cancelled", "expired", "failed"})
PATHS = {"order": "/v1/intents", "conditional": "/v1/conditionals"}
# Orders placed by a stop or limit, or copied from an agent. They never carry a client id of their own.
INTERNAL_SOURCES = frozenset({"conditional", "follow"})
TIME_HEADER = "x-callside-time"
TIMED_OUT = "No answer from Callside before the timeout."


class CallsideError(Exception):
    """A refusal, no answer, or an `unexpected_reply` that Callside's API wouldn't send.

    `code` stays the same between versions and the message is written for people.
    """

    def __init__(self, code: str, message: str, status: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        """The HTTP status, or 0 when there was no answer."""
        self.client_id: str | None = None
        """The client id of the order this is about."""

    @property
    def uncertain(self) -> bool:
        """The request may have gone through. Look the order up by its client id, or send it again with the same one."""
        # Whatever answered with a success status may have passed the request on.
        passed = self.code == "unexpected_reply" and self.status < 300
        return passed or self.code == "no_answer" or self.status == 408 or self.status >= 500

    def __repr__(self) -> str:
        return f"CallsideError({self.code!r}, {self.message!r}, {self.status})"


def no_answer(origin: str, why: str) -> CallsideError:
    return CallsideError("no_answer", f"No answer from {origin}: {why}", 0)


def redirected(status: int) -> str:
    return f"HTTP {status} redirect, which the client doesn't follow"


_ORIGIN = re.compile(r"(https?)://([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?/?", re.IGNORECASE)
_LOOPBACK = {"127.0.0.1", "[::1]", "localhost"}
_DEFAULT_PORTS = {"http": 80, "https": 443}


def service_origin(url: object) -> str | None:
    """The origin of `url`, if it is HTTPS or loopback HTTP and nothing else."""
    match = _ORIGIN.fullmatch(url) if isinstance(url, str) else None
    if not match:
        return None
    scheme, host = match[1].lower(), match[2].lower()
    port = int(match[3]) if match[3] else None
    if port is not None and port > 65535:
        return None
    if scheme == "http" and host not in _LOOPBACK:
        return None
    netloc = host if port in (None, _DEFAULT_PORTS[scheme]) else f"{host}:{port}"
    return f"{scheme}://{netloc}"


def pathless(url: str) -> str | None:
    """The origin to suggest for a URL that would do without its path."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    if parts.username or parts.password or parts.query or parts.fragment or parts.path in ("", "/"):
        return None
    return service_origin(f"{parts.scheme}://{parts.netloc}")


def origin_of(url: object, service: str) -> str:
    given = url.rstrip("/") if isinstance(url, str) else ""
    origin = service_origin(given)
    if origin:
        return origin
    bare = pathless(given)
    if bare:
        raise ValueError(f"Use just the {service} origin, without a path: {bare}")
    raise ValueError(f"Set the {service} origin. Use HTTPS or a loopback HTTP address.")


def check_key(key: str | None) -> None:
    # httpx would repeat a malformed key in its error.
    if key and not re.fullmatch(r"[A-Za-z0-9_-]+", key):
        raise ValueError("This is not an API key. A key has only letters, digits, - and _. Copy it again.")


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def request_message(account: str, method: str, path: str, body: bytes, time_ms: int) -> str:
    """What the owner's wallet signs for one request. It is good for a minute."""
    digest = hashlib.sha256(body).hexdigest()
    return f"Callside request\naccount: {account}\n{method} {path}\nbody sha256: {digest}\ntime: {time_ms}"


def clock_offset(header: str | None, ahead_ms: int, local_ms: int) -> int | None:
    """How far Callside's clock is ahead, when a refusal shows this machine's was off. Signing again then works."""
    try:
        theirs = int(header or "0")
    except ValueError:
        return None
    offset = theirs - local_ms
    if theirs <= 0 or theirs > 2**53 - 1 or abs(offset - ahead_ms) < 30_000:
        return None
    return offset


def read(text: str) -> Data | None:
    try:
        data = json.loads(text)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def outcome(origin: str, status: int, text: str, check: Check) -> Data:
    """The answer, if it is the one asked for. Otherwise the refusal, or why it can't be trusted."""
    data = read(text)
    ok = 200 <= status < 300
    if ok and data is not None and "error" not in data and check(data):
        return data
    error = data.get("error") if data is not None else None
    code = error.get("code") if isinstance(error, dict) else None
    message = error.get("message") if isinstance(error, dict) else None
    if ok or not isinstance(code, str) or not code.strip() or not isinstance(message, str) or not message.strip():
        # A gateway that timed out or failed stands in for Callside. Anything else unreadable didn't come from its API.
        if status == 408 or status >= 500:
            raise CallsideError("no_answer", f"No answer from Callside at {origin} (HTTP {status}).", status)
        raise CallsideError("unexpected_reply", f"Unexpected reply from {origin} (HTTP {status}).", status)
    raise CallsideError(code, message, status)


def sends_again(err: CallsideError, attempt: int, reading: bool, resend: bool) -> bool:
    """Reads are asked again after a lost answer. A write only with an id the server places once, and only when no
    answer came or the server failed, never after a refusal or a reply."""
    tries = TRIES if reading or resend else 1
    return err.uncertain and attempt < tries and (reading or err.status == 0 or err.status >= 500)


def field(name: str, test: Callable[[Any], bool]) -> Check:
    return lambda data: test(data.get(name))


def is_list(value: Any) -> bool:
    return isinstance(value, list)


def is_object(value: Any) -> bool:
    return isinstance(value, dict)


def is_text(value: Any) -> bool:
    return isinstance(value, str)


def later_part(row: Data) -> bool:
    """An order after the first in a sale of a whole holding in parts. Only the first part carries the client id."""
    source = row.get("source")
    return (
        row.get("clientId") is None
        and isinstance(row.get("part"), dict)
        and isinstance(source, str)
        and source not in INTERNAL_SOURCES
    )


def answers(method: str, kind: str, id: str | None = None, client_id: str | None = None) -> Check:
    """Whether a reply is about the order that was asked for. An unrelated or incomplete reply can't confirm a write,
    even with a success status."""
    states = ORDER_STATES if kind == "order" else CONDITIONAL_STATES

    def valid(row: Any, listed: bool = False) -> bool:
        return (
            isinstance(row, dict)
            and isinstance(row.get("id"), str)
            and row["id"].strip() != ""
            and isinstance(row.get("status"), str)
            and row["status"] in states
            and (id is None or row["id"] == id)
            and (client_id is None or row.get("clientId") == client_id or (listed and later_part(row)))
        )

    def check(data: Data) -> bool:
        if method == "GET" and id is None:
            rows = data.get("orders" if kind == "order" else "conditionals")
            # A list of orders by client id also has the later parts of a sale that began under that id.
            return isinstance(rows, list) and all(valid(row, kind == "order") for row in rows)
        row = data.get(kind)
        if not isinstance(row, dict) or not valid(row):
            return False
        if method == "DELETE":
            return bool(row["status"] == "cancelled")
        if id is not None:
            return True
        if not isinstance(data.get("repeated"), bool):
            return False
        if kind == "conditional" or ("toSign" in data and data["toSign"] is None):
            return True
        to_sign = data.get("toSign")
        if not isinstance(to_sign, dict) or not isinstance(to_sign.get("hash"), str):
            return False
        typed = to_sign.get("typedData")
        return isinstance(typed, dict) and bool(typed.get("primaryType") == "Trade")

    return check


@dataclass(frozen=True)
class Op(Generic[T]):
    """One request, how to tell its answer, and what to return from it."""

    method: str
    path: str
    check: Check
    unwrap: Callable[[Data], T]
    body: bytes = b""
    resend: bool = False
    """The server places it once per client id, so it may go again after a lost answer."""
    client_id: str | None = None


def segment(value: str) -> str:
    return quote(value, safe="")


def with_query(path: str, query: Mapping[str, str | int | bool | None]) -> str:
    given = {k: ("true" if v else "false") if isinstance(v, bool) else v for k, v in query.items() if v is not None}
    return f"{path}?{urlencode(given)}" if given else path


def encode(body: Mapping[str, Any]) -> bytes:
    present = {k: v for k, v in body.items() if v is not None}
    return json.dumps(present, separators=(",", ":"), allow_nan=False).encode()


def whole(data: Data) -> Any:
    return data


def read_op(path: str, check: Check, unwrap: Callable[[Data], T] = whole) -> Op[T]:
    return Op("GET", path, check, unwrap)


def endpoints() -> Op[list[Endpoint]]:
    return read_op("/v1", field("endpoints", is_list), lambda d: cast(list[Endpoint], d["endpoints"]))


def tokens(query: str | None, all: bool) -> Op[TokenList]:
    return read_op(with_query("/v1/tokens", {"query": query, "all": all or None}), field("tokens", is_list))


def token(symbol: str) -> Op[TokenDetail]:
    return read_op(f"/v1/tokens/{segment(symbol)}", field("symbol", is_text))


def agents(paper: bool) -> Op[list[Agent]]:
    path = with_query("/v1/agents", {"paper": paper or None})
    return read_op(path, field("agents", is_list), lambda d: cast(list[Agent], d["agents"]))


def agent(id: str) -> Op[AgentDetail]:
    return read_op(f"/v1/agents/{segment(id)}", field("id", is_text))


def calls(agent: str | None, symbol: str | None, before: str | None, limit: int | None) -> Op[list[Call]]:
    path = with_query("/v1/calls", {"agent": agent, "symbol": symbol, "before": before, "limit": limit})
    return read_op(path, field("calls", is_list), lambda d: cast(list[Call], d["calls"]))


def registry() -> Op[Registry]:
    return read_op("/v1/registry", field("tokens", is_list))


def methodology() -> Op[Methodology]:
    return read_op("/v1/methodology", field("contracts", is_object))


def portfolio() -> Op[Portfolio]:
    return read_op("/v1/portfolio", field("holdings", is_list))


def limits() -> Op[Limits]:
    return read_op("/v1/limits", field("limits", is_object))


def quote_op(symbol: str, side: Side, amount: Amount, cash: Cash | None) -> Op[Preview]:
    return Op(
        "POST",
        "/v1/quotes",
        field("quote", lambda q: isinstance(q, dict) and isinstance(q.get("readiness"), dict)),
        lambda d: cast(Preview, d["quote"]),
        encode({"symbol": symbol, "side": side, "amount": amount, "cash": cash}),
    )


def place(
    symbol: str, side: Side, amount: Amount, cash: Cash | None, reason: str | None, client_id: str | None
) -> Op[Placed]:
    # Without an id of the caller's own, the order goes once under one made up for it.
    sent_id = client_id if client_id is not None else str(uuid.uuid4())
    body = {"symbol": symbol, "side": side, "amount": amount, "cash": cash, "reason": reason, "clientId": sent_id}
    check = answers("POST", "order", client_id=sent_id)
    return Op("POST", PATHS["order"], check, whole, encode(body), bool(client_id), sent_id)


def place_conditional(
    symbol: str,
    side: Side,
    amount: Amount,
    trigger: Trigger,
    days: int | None,
    reason: str | None,
    client_id: str | None,
) -> Op[PlacedConditional]:
    body = {
        "symbol": symbol,
        "side": side,
        "amount": amount,
        "trigger": trigger,
        "days": days,
        "reason": reason,
        "clientId": client_id,
    }
    check = answers("POST", "conditional", client_id=client_id)
    return Op("POST", PATHS["conditional"], check, whole, encode(body), bool(client_id), client_id)


def one(method: str, kind: str, id: str, body: bytes = b"", suffix: str = "") -> Op[Any]:
    path = f"{PATHS[kind]}/{segment(id)}{suffix}"
    return Op(method, path, answers(method, kind, id=id), lambda d: d[kind], body)


def order(id: str) -> Op[Order]:
    return one("GET", "order", id)


def cancel(id: str) -> Op[Order]:
    return one("DELETE", "order", id)


def approve(id: str, to_sign: ToSign, signature: str) -> Op[Order]:
    return one("POST", "order", id, encode({"hash": to_sign["hash"], "signature": signature}), "/approve")


def conditional(id: str) -> Op[Conditional]:
    return one("GET", "conditional", id)


def cancel_conditional(id: str) -> Op[Conditional]:
    return one("DELETE", "conditional", id)


def orders(client_id: str | None, status: OrderStatus | None, limit: int | None) -> Op[list[Order]]:
    path = with_query(PATHS["order"], {"clientId": client_id, "status": status, "limit": limit})
    return read_op(path, answers("GET", "order", client_id=client_id), lambda d: cast(list[Order], d["orders"]))


def conditionals(
    client_id: str | None, status: ConditionalStatus | None, open_only: bool | None, limit: int | None
) -> Op[list[Conditional]]:
    query = {"clientId": client_id, "status": status, "openOnly": open_only, "limit": limit}
    check = answers("GET", "conditional", client_id=client_id)
    return read_op(with_query(PATHS["conditional"], query), check, lambda d: cast(list[Conditional], d["conditionals"]))
