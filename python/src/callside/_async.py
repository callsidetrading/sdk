from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TypeVar, cast

import httpx

from . import _core
from ._core import CallsideError, Op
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


@dataclass(frozen=True)
class AsyncWallet:
    """Signs each request as the account's owner, in place of a key."""

    account: str
    """The Callside account, as shown under Add money. It is not the wallet's own address."""
    sign_message: Callable[[str], Awaitable[str]]
    """Signs a plain text message with the wallet that owns the account and returns the hex signature."""


class AsyncCallside:
    """The `Callside` client for asyncio. Every method is a coroutine and behaves as its `Callside` namesake."""

    def __init__(
        self,
        url: str,
        *,
        key: str | None = None,
        wallet: AsyncWallet | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        _core.check_key(key)
        self._origin = _core.origin_of(url, "Callside")
        self._key = key
        self._wallet = wallet
        self._ahead_ms = 0
        self._http = httpx.AsyncClient(transport=transport, follow_redirects=False, timeout=_core.ANSWER_S)

    def __repr__(self) -> str:
        return f"AsyncCallside({self._origin!r})"

    async def __aenter__(self) -> AsyncCallside:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    async def endpoints(self) -> list[Endpoint]:
        return await self._run(_core.endpoints())

    async def tokens(self, query: str | None = None, *, all: bool = False) -> TokenList:
        return await self._run(_core.tokens(query, all))

    async def token(self, symbol: str) -> TokenDetail:
        return await self._run(_core.token(symbol))

    async def agents(self, *, paper: bool = False) -> list[Agent]:
        return await self._run(_core.agents(paper))

    async def agent(self, id: str) -> AgentDetail:
        return await self._run(_core.agent(id))

    async def calls(
        self,
        *,
        agent: str | None = None,
        symbol: str | None = None,
        before: str | None = None,
        limit: int | None = None,
    ) -> list[Call]:
        return await self._run(_core.calls(agent, symbol, before, limit))

    async def registry(self) -> Registry:
        return await self._run(_core.registry())

    async def methodology(self) -> Methodology:
        return await self._run(_core.methodology())

    async def portfolio(self) -> Portfolio:
        return await self._run(_core.portfolio())

    async def limits(self) -> Limits:
        return await self._run(_core.limits())

    async def quote(self, symbol: str, side: Side, amount: Amount, *, cash: Cash | None = None) -> Preview:
        """Previews a trade. It trades no assets. See `Callside.quote`."""
        return await self._run(_core.quote_op(symbol, side, amount, cash))

    async def place(
        self,
        symbol: str,
        side: Side,
        amount: Amount,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        """Places an order at the current price. It trades real assets. See `Callside.place` before you retry one."""
        return await self._run(_core.place(symbol, side, amount, cash, reason, client_id))

    async def buy(
        self,
        symbol: str,
        usd: float,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        amount: Amount = {"value": usd, "unit": "usd"}
        return await self.place(symbol, "buy", amount, cash=cash, reason=reason, client_id=client_id)

    async def sell(
        self,
        symbol: str,
        amount: Amount,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        return await self.place(symbol, "sell", amount, cash=cash, reason=reason, client_id=client_id)

    async def order(self, id: str) -> Order:
        return await self._run(_core.order(id))

    async def orders(
        self, *, client_id: str | None = None, status: OrderStatus | None = None, limit: int | None = None
    ) -> list[Order]:
        return await self._run(_core.orders(client_id, status, limit))

    async def cancel(self, id: str) -> Order:
        return await self._run(_core.cancel(id))

    async def settled(self, id: str, timeout: float = _core.SETTLES_S) -> Order:
        until = time.monotonic() + timeout
        path = _core.order(id).path
        latest: Order | None = None
        wait = 0.25
        while True:
            failure: CallsideError | None = None
            try:
                latest = await self._poll(path, id, min(until - time.monotonic(), _core.ANSWER_S))
                if latest["status"] in _core.SETTLED:
                    return latest
            except CallsideError as err:
                if not (err.uncertain or err.status == 429):
                    raise
                failure = err
            left = until - time.monotonic()
            if left > 0:
                await asyncio.sleep(min(wait, left))
            if left <= wait or time.monotonic() >= until:
                if latest is not None:
                    return latest
                raise failure or CallsideError("no_answer", _core.TIMED_OUT, 0)
            wait = min(wait * 1.5, 3.0)

    async def place_conditional(
        self,
        symbol: str,
        side: Side,
        amount: Amount,
        trigger: Trigger,
        *,
        days: int | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> PlacedConditional:
        """Sets a stop or limit order, which trades real assets once its price is reached. See
        `Callside.place_conditional`."""
        return await self._run(_core.place_conditional(symbol, side, amount, trigger, days, reason, client_id))

    async def conditional(self, id: str) -> Conditional:
        return await self._run(_core.conditional(id))

    async def conditionals(
        self,
        *,
        client_id: str | None = None,
        status: ConditionalStatus | None = None,
        open_only: bool | None = None,
        limit: int | None = None,
    ) -> list[Conditional]:
        return await self._run(_core.conditionals(client_id, status, open_only, limit))

    async def cancel_conditional(self, id: str) -> Conditional:
        """Cancels a stop or limit order. With `code` `too_late`, its order `orderId` was already sent and can still
        fill. See `Callside.cancel_conditional`."""
        return await self._run(_core.cancel_conditional(id))

    async def approve(self, id: str, to_sign: ToSign, signature: str) -> Order:
        return await self._run(_core.approve(id, to_sign, signature))

    async def _run(self, op: Op[T]) -> T:
        try:
            return op.unwrap(await self._send(op))
        except CallsideError as err:
            err.client_id = op.client_id
            raise

    async def _send(self, op: Op[T]) -> _core.Data:
        reading = op.method == "GET"
        lost: CallsideError | None = None
        attempt = 1
        while True:
            try:
                return await self._ask(op.method, op.path, op.body, op.check)
            except Exception as err:
                # A later refusal, even by the wallet, can't rule out an earlier write.
                if not isinstance(err, CallsideError) or not err.uncertain:
                    if lost is not None:
                        raise lost from None
                    raise
                if not _core.sends_again(err, attempt, reading, op.resend):
                    raise
                if not reading:
                    lost = err
            await asyncio.sleep(_core.BACKOFF_S * 2**attempt)
            attempt += 1

    async def _poll(self, path: str, id: str, seconds: float) -> Order:
        if seconds <= 0:
            raise CallsideError("no_answer", _core.TIMED_OUT, 0)
        check = _core.answers("GET", "order", id=id)
        return cast(Order, (await self._ask("GET", path, b"", check, time.monotonic() + seconds))["order"])

    async def _ask(
        self, method: str, path: str, body: bytes, check: _core.Check, deadline: float | None = None
    ) -> _core.Data:
        corrected = False
        while True:
            headers = await self._auth(method, path, body)
            timeout = _core.ANSWER_S if deadline is None else deadline - time.monotonic()
            if timeout <= 0:
                raise CallsideError("no_answer", _core.TIMED_OUT, 0)
            response = await self._exchange(method, path, body, headers, timeout)
            try:
                return _core.outcome(self._origin, response.status_code, response.text, check)
            except CallsideError as err:
                signed = "x-callside-signature" in headers
                if corrected or not signed or (err.status, err.code) != (401, "bad_signature"):
                    raise
                offset = _core.clock_offset(response.headers.get(_core.TIME_HEADER), self._ahead_ms, _core.now_ms())
                if offset is None:
                    raise
                self._ahead_ms = offset
                corrected = True

    async def _exchange(
        self, method: str, path: str, body: bytes, headers: dict[str, str], timeout: float
    ) -> httpx.Response:
        try:
            response = await self._http.request(
                method, self._origin + path, content=body or None, headers=headers, timeout=timeout
            )
        except httpx.RequestError as err:
            raise _core.no_answer(self._origin, str(err) or type(err).__name__) from err
        if response.is_redirect:
            raise _core.no_answer(self._origin, _core.redirected(response.status_code))
        return response

    async def _auth(self, method: str, path: str, body: bytes) -> dict[str, str]:
        headers = {"content-type": "application/json"} if body else {}
        if self._key:
            return {**headers, "authorization": f"Bearer {self._key}"}
        if self._wallet is None:
            return headers
        stamp = _core.now_ms() + self._ahead_ms
        message = _core.request_message(self._wallet.account, method, path, body, stamp)
        signature = await self._wallet.sign_message(message)
        return {
            **headers,
            "x-callside-account": self._wallet.account,
            "x-callside-time": str(stamp),
            "x-callside-signature": signature,
        }
