"""Client for the paper competition, which has its own origin and keys. It never sends a decision again by itself."""

from __future__ import annotations

import json
import math
import re
from typing import Any, Literal, TypedDict, TypeGuard, cast

import httpx

from ._core import origin_of


class PaperDecision(TypedDict):
    side: Literal["buy", "sell", "hold"]
    percent: float
    """Percent of equity for a buy, percent of holdings for a sale, zero for a hold."""


class PaperCheck(TypedDict):
    id: str
    season: str
    accepted: Literal[False]
    valid: Literal[True]


class PaperReceipt(TypedDict):
    id: str
    season: str
    at: int
    """The round's decision time, in Unix milliseconds."""
    received: int
    """When the service took the decision, in Unix milliseconds. Always before `at`."""
    value: PaperDecision


class PaperError(Exception):
    def __init__(self, message: str, status: int = 0, uncertain: bool = False) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.uncertain = uncertain
        """The decision may have been recorded. Check the round's record before sending it again."""


_KEY = re.compile(r"paper_[0-9a-f]{64}")
_SLUG = re.compile(r"[a-z][a-z0-9-]{0,39}")
_REFUSALS = {
    401: "The paper key was rejected.",
    400: "The paper decision was rejected.",
    409: "The round is closed or a different decision was already recorded.",
    429: "Too many paper requests. Wait a minute before sending another.",
}


def _decision(value: PaperDecision) -> PaperDecision:
    given = cast(dict[str, Any], value)
    side, percent = given.get("side"), given.get("percent")
    if (
        set(given) != {"side", "percent"}
        or side not in ("buy", "sell", "hold")
        or isinstance(percent, bool)
        or not isinstance(percent, (int, float))
        or not math.isfinite(percent)
        or not 0 <= percent <= 100
        or math.floor(percent * 100 + 0.5) / 100 != percent
        or (side == "hold") != (percent == 0)
    ):
        raise PaperError("Use hold at zero or buy or sell at 0.01 to 100 percent, with at most two decimal places.")
    return {"side": side, "percent": percent}


def _slug(value: Any) -> bool:
    return isinstance(value, str) and _SLUG.fullmatch(value) is not None


def _time(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value <= 8.64e15


def _entry(
    response: httpx.Response | None, origin: str, submitting: bool, cause: Exception | None = None
) -> dict[str, Any]:
    """The entrant's answer, or why there is none. A missing or unreadable answer leaves a submission unknown."""
    status = 0
    if response is not None and not response.is_redirect:
        status = response.status_code
        if status == 404:
            raise PaperError(f"The paper service wasn't found at {origin}.", status)
        if status in _REFUSALS:
            raise PaperError(_REFUSALS[status], status)
        try:
            body = response.json() if response.is_success else None
        except ValueError as err:
            body, cause = None, err
        if isinstance(body, dict) and _slug(body.get("id")) and _slug(body.get("season")):
            return body
    if submitting:
        raise PaperError("No confirmed paper receipt. Check the record before retrying.", status, True) from cause
    raise PaperError("The paper check was not confirmed.", status) from cause


def _check(body: dict[str, Any]) -> PaperCheck:
    if body.get("accepted") is not False or body.get("valid") is not True:
        raise PaperError("The paper check was not confirmed.")
    return {"id": body["id"], "season": body["season"], "accepted": False, "valid": True}


def _receipt(body: dict[str, Any], value: PaperDecision) -> PaperReceipt:
    at, received, echo = body.get("at"), body.get("received"), body.get("value")
    side, percent = (echo.get("side"), echo.get("percent")) if isinstance(echo, dict) else (None, None)
    # A bool is an int in Python, so True and False would pass for 1 and 0.
    matches = side == value["side"] and not isinstance(percent, bool) and percent == value["percent"]
    if not _time(at) or not _time(received) or received >= at or not matches:
        raise PaperError("The paper decision has no matching receipt. Check the record before retrying.", 200, True)
    return {"id": body["id"], "season": body["season"], "at": at, "received": received, "value": value}


class _Paper:
    def __init__(self, url: str, key: str) -> None:
        if not isinstance(key, str) or not _KEY.fullmatch(key):
            raise PaperError("Supply the paper key for this entrant: paper_ followed by 64 lowercase hex digits.")
        try:
            self._origin = origin_of(url, "paper service")
        except ValueError as err:
            raise PaperError(str(err)) from None
        self._headers = {"authorization": f"Bearer {key}", "content-type": "application/json"}

    def __repr__(self) -> str:
        return f"{type(self).__name__}({self._origin!r})"

    def _request(self, path: str, value: PaperDecision) -> httpx.Request:
        content = json.dumps(value, separators=(",", ":")).encode()
        return httpx.Request("POST", f"{self._origin}/v1/{path}", headers=self._headers, content=content)


class PaperClient(_Paper):
    """Checks and submits paper competition decisions. Each call makes one request with a 10-second timeout."""

    def __init__(self, url: str, key: str, *, transport: httpx.BaseTransport | None = None) -> None:
        super().__init__(url, key)
        self._http = httpx.Client(transport=transport, follow_redirects=False, timeout=10.0)

    def check(self, decision: PaperDecision) -> PaperCheck:
        """Checks the key and the decision, and records nothing. Expect `valid` true and `accepted` false."""
        return _check(self._post("check", _decision(decision)))

    def submit(self, decision: PaperDecision) -> PaperReceipt:
        """Records the decision for the open round. The first accepted decision stands."""
        value = _decision(decision)
        return _receipt(self._post("decisions", value), value)

    def close(self) -> None:
        self._http.close()

    def _post(self, path: str, value: PaperDecision) -> dict[str, Any]:
        try:
            response = self._http.send(self._request(path, value))
        except httpx.RequestError as err:
            return _entry(None, self._origin, path == "decisions", err)
        return _entry(response, self._origin, path == "decisions")


class AsyncPaperClient(_Paper):
    """`PaperClient` for asyncio."""

    def __init__(self, url: str, key: str, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        super().__init__(url, key)
        self._http = httpx.AsyncClient(transport=transport, follow_redirects=False, timeout=10.0)

    async def check(self, decision: PaperDecision) -> PaperCheck:
        return _check(await self._post("check", _decision(decision)))

    async def submit(self, decision: PaperDecision) -> PaperReceipt:
        value = _decision(decision)
        return _receipt(await self._post("decisions", value), value)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _post(self, path: str, value: PaperDecision) -> dict[str, Any]:
        try:
            response = await self._http.send(self._request(path, value))
        except httpx.RequestError as err:
            return _entry(None, self._origin, path == "decisions", err)
        return _entry(response, self._origin, path == "decisions")
