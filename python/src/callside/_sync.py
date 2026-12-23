from __future__ import annotations

import time
from collections.abc import Callable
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
class Wallet:
    """Signs each request as the account's owner, in place of a key."""

    account: str
    """The Callside account, as shown under Add money. It is not the wallet's own address."""
    sign_message: Callable[[str], str]
    """Signs a plain text message with the wallet that owns the account and returns the hex signature."""


class Callside:
    """Client for the Callside REST API.

    Public market reads need only `url`. Account reads and orders need a connection `key`, or a `wallet` to sign as the
    account's owner. Orders trade real assets, inside the connection's limits. Pass `transport` to answer requests
    from fixtures in tests.
    """

    def __init__(
        self,
        url: str,
        *,
        key: str | None = None,
        wallet: Wallet | None = None,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        _core.check_key(key)
        self._origin = _core.origin_of(url, "Callside")
        self._key = key
        self._wallet = wallet
        self._ahead_ms = 0
        """How far Callside's clock is ahead of this machine's. A signature is only good for a minute."""
        self._http = httpx.Client(transport=transport, follow_redirects=False, timeout=_core.ANSWER_S)

    def __repr__(self) -> str:
        return f"Callside({self._origin!r})"

    def __enter__(self) -> Callside:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def endpoints(self) -> list[Endpoint]:
        """Every endpoint of the API, with what it does."""
        return self._run(_core.endpoints())

    def tokens(self, query: str | None = None, *, all: bool = False) -> TokenList:
        """Tradable tokens with live prices, and the state of the market. `all` also lists tokens that can't be
        traded here. Check `tradable` and `hold` before quoting: a held token can still show its last price."""
        return self._run(_core.tokens(query, all))

    def token(self, symbol: str) -> TokenDetail:
        """One token, with its reference price, pools, issuer pauses and coming dividends or splits."""
        return self._run(_core.token(symbol))

    def agents(self, *, paper: bool = False) -> list[Agent]:
        """Agents with a public record. `paper` ranks paper calls."""
        return self._run(_core.agents(paper))

    def agent(self, id: str) -> AgentDetail:
        """One agent, with its record and calls. Takes an id or a listed name."""
        return self._run(_core.agent(id))

    def calls(
        self,
        *,
        agent: str | None = None,
        symbol: str | None = None,
        before: str | None = None,
        limit: int | None = None,
    ) -> list[Call]:
        """Trades by agents with a public record, newest first, 50 unless `limit` asks for up to 200. For the next
        page, pass the last call's `cursor` as `before`."""
        return self._run(_core.calls(agent, symbol, before, limit))

    def registry(self) -> Registry:
        """The list of tradable tokens, and changes to it."""
        return self._run(_core.registry())

    def methodology(self) -> Methodology:
        """Fees, scoring rules and contract addresses."""
        return self._run(_core.methodology())

    def portfolio(self) -> Portfolio:
        """Cash, and holdings with the profit on them."""
        return self._run(_core.portfolio())

    def limits(self) -> Limits:
        """The connection's limits and what is left of them today. Needs the connection's key."""
        return self._run(_core.limits())

    def quote(self, symbol: str, side: Side, amount: Amount, *, cash: Cash | None = None) -> Preview:
        """Previews a trade, and says in `readiness` whether this key could place it now. A quote trades no assets and
        holds no price: an order is priced again when it is placed."""
        return self._run(_core.quote_op(symbol, side, amount, cash))

    def place(
        self,
        symbol: str,
        side: Side,
        amount: Amount,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        """Places an order at the current price. It trades real assets.

        Save the `client_id` before you call. After a dropped connection or a server error, the client sends the same
        request under that id, and Callside places it once. Only a retry with the same id and the same request is safe:
        a new id can place a second order. Without a `client_id`, the order is sent once under an id made up for it.
        After an `uncertain` error, look it up with `orders(client_id=err.client_id)` before sending anything again.
        """
        return self._run(_core.place(symbol, side, amount, cash, reason, client_id))

    def buy(
        self,
        symbol: str,
        usd: float,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        """Buys for an amount in dollars. See `place`."""
        return self.place(symbol, "buy", {"value": usd, "unit": "usd"}, cash=cash, reason=reason, client_id=client_id)

    def sell(
        self,
        symbol: str,
        amount: Amount,
        *,
        cash: Cash | None = None,
        reason: str | None = None,
        client_id: str | None = None,
    ) -> Placed:
        """Sells dollars, shares or a percentage of the holding. See `place`."""
        return self.place(symbol, "sell", amount, cash=cash, reason=reason, client_id=client_id)

    def order(self, id: str) -> Order:
        return self._run(_core.order(id))

    def orders(
        self, *, client_id: str | None = None, status: OrderStatus | None = None, limit: int | None = None
    ) -> list[Order]:
        """Orders, newest first. `client_id` finds the one sent with that id. When a whole holding is sold in parts,
        it also finds the parts after the first, whose `clientId` is None and whose `part` says what each sells."""
        return self._run(_core.orders(client_id, status, limit))

    def cancel(self, id: str) -> Order:
        """Cancels an order that hasn't been sent yet. Returns it only once it is cancelled. An order already being
        placed is refused with `too_late`: read it again with `order(id)`, since it can still fill."""
        return self._run(_core.cancel(id))

    def settled(self, id: str, timeout: float = _core.SETTLES_S) -> Order:
        """Waits up to `timeout` seconds for an order to be filled or refused, then returns it as it stands.

        One that still awaits approval, is queued or is held can fill after that. Raises if the order couldn't be
        read once in all that time.
        """
        until = time.monotonic() + timeout
        path = _core.order(id).path
        latest: Order | None = None
        wait = 0.25
        while True:
            failure: CallsideError | None = None
            try:
                latest = self._poll(path, id, min(until - time.monotonic(), _core.ANSWER_S))
                if latest["status"] in _core.SETTLED:
                    return latest
            except CallsideError as err:
                if not (err.uncertain or err.status == 429):
                    raise
                failure = err
            left = until - time.monotonic()
            if left > 0:
                time.sleep(min(wait, left))
            if left <= wait or time.monotonic() >= until:
                if latest is not None:
                    return latest
                raise failure or CallsideError("no_answer", _core.TIMED_OUT, 0)
            wait = min(wait * 1.5, 3.0)

    def place_conditional(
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
        """Sets a stop or limit order, which trades real assets once its price is reached. Needs the connection's key.

        A limit (a sale `at_or_above` or a buy `at_or_below`) fills at its price or better after the fee. A stop fills
        at the price of that moment. `days` is how long it waits, 30 unless you say otherwise.

        With a `client_id`, the client sends the same request again after a dropped connection or a server error, and
        the same id returns the first, even after it fired. After an `uncertain` error, look it up with
        `conditionals(client_id=...)`. Without a `client_id`, nothing is made up for it and it is sent once: read the
        recent `conditionals()` before sending it again, because a resend can set a second one.
        """
        return self._run(_core.place_conditional(symbol, side, amount, trigger, days, reason, client_id))

    def conditional(self, id: str) -> Conditional:
        return self._run(_core.conditional(id))

    def conditionals(
        self,
        *,
        client_id: str | None = None,
        status: ConditionalStatus | None = None,
        open_only: bool | None = None,
        limit: int | None = None,
    ) -> list[Conditional]:
        """Stop and limit orders. `open_only` keeps those still in progress, including ones that have fired."""
        return self._run(_core.conditionals(client_id, status, open_only, limit))

    def cancel_conditional(self, id: str) -> Conditional:
        """Cancels a stop or limit order, and its order unless that was already sent. Then `code` is `too_late` and
        `orderId` names the order, which can still fill: follow it with `settled(orderId)`."""
        return self._run(_core.cancel_conditional(id))

    def approve(self, id: str, to_sign: ToSign, signature: str) -> Order:
        """Approves an order as the account's owner, before `quoteExpiresAt`. `signature` is the owner's EIP-712
        signature of `to_sign["typedData"]`."""
        return self._run(_core.approve(id, to_sign, signature))

    def _run(self, op: Op[T]) -> T:
        try:
            return op.unwrap(self._send(op))
        except CallsideError as err:
            err.client_id = op.client_id
            raise

    def _send(self, op: Op[T]) -> _core.Data:
        reading = op.method == "GET"
        lost: CallsideError | None = None
        attempt = 1
        while True:
            try:
                return self._ask(op.method, op.path, op.body, op.check)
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
            time.sleep(_core.BACKOFF_S * 2**attempt)
            attempt += 1

    def _poll(self, path: str, id: str, seconds: float) -> Order:
        if seconds <= 0:
            raise CallsideError("no_answer", _core.TIMED_OUT, 0)
        check = _core.answers("GET", "order", id=id)
        return cast(Order, self._ask("GET", path, b"", check, time.monotonic() + seconds)["order"])

    def _ask(
        self, method: str, path: str, body: bytes, check: _core.Check, deadline: float | None = None
    ) -> _core.Data:
        corrected = False
        while True:
            headers = self._auth(method, path, body)
            timeout = _core.ANSWER_S if deadline is None else deadline - time.monotonic()
            # Signing can take as long as the wallet likes. A signature past the deadline is never sent.
            if timeout <= 0:
                raise CallsideError("no_answer", _core.TIMED_OUT, 0)
            response = self._exchange(method, path, body, headers, timeout)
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

    def _exchange(self, method: str, path: str, body: bytes, headers: dict[str, str], timeout: float) -> httpx.Response:
        try:
            response = self._http.request(
                method, self._origin + path, content=body or None, headers=headers, timeout=timeout
            )
        except httpx.RequestError as err:
            raise _core.no_answer(self._origin, str(err) or type(err).__name__) from err
        # A redirect would send the signed request to another address.
        if response.is_redirect:
            raise _core.no_answer(self._origin, _core.redirected(response.status_code))
        return response

    def _auth(self, method: str, path: str, body: bytes) -> dict[str, str]:
        headers = {"content-type": "application/json"} if body else {}
        if self._key:
            return {**headers, "authorization": f"Bearer {self._key}"}
        if self._wallet is None:
            return headers
        stamp = _core.now_ms() + self._ahead_ms
        message = _core.request_message(self._wallet.account, method, path, body, stamp)
        signature = self._wallet.sign_message(message)
        return {
            **headers,
            "x-callside-account": self._wallet.account,
            "x-callside-time": str(stamp),
            "x-callside-signature": signature,
        }
