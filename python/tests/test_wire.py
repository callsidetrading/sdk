"""What goes over the wire: where requests go, how they are signed, and which answers are trusted."""

import hashlib
import json
import time

import httpx
import pytest
from helpers import URL, callside, refusal

from callside import Callside, CallsideError, Wallet


def placed(request: httpx.Request) -> httpx.Response:
    client_id = json.loads(request.content)["clientId"]
    order = {"id": "1", "clientId": client_id, "status": "queued"}
    return httpx.Response(201, json={"order": order, "repeated": False, "toSign": None})


@pytest.mark.parametrize(
    "url",
    [
        "http://example.test",
        "http://localhost.example.test",
        "https://name:secret@example.test",
        "https://name:secret@example.test/v1",
        "https://example.test/v1?key=secret",
        "https://example.test/?key=secret",
        "https://example.test/#secret",
        "file:///tmp",
        "https://[invalid",
        "https://example.test:99999",
        "https://exa mple.test",
    ],
)
def test_refuses_insecure_or_malformed_origins_without_repeating_them(url: str) -> None:
    with pytest.raises(ValueError, match=r"^Set the Callside origin\. Use HTTPS or a loopback HTTP address\.$"):
        Callside(url)


@pytest.mark.parametrize(
    ("url", "origin"),
    [
        ("https://example.test/v1", "https://example.test"),
        ("https://example.test:8443/api/", "https://example.test:8443"),
        ("http://localhost:8180/v1", "http://localhost:8180"),
    ],
)
def test_an_address_with_a_path_is_refused_with_the_origin_to_use(url: str, origin: str) -> None:
    with pytest.raises(ValueError, match=f"^Use just the Callside origin, without a path: {origin}$"):
        Callside(url)


@pytest.mark.parametrize(
    ("given", "sent"),
    [
        ("https://Example.test/", "https://example.test"),
        ("https://example.test:443", "https://example.test"),
        ("http://localhost:8180", "http://localhost:8180"),
        ("http://127.0.0.1", "http://127.0.0.1"),
        ("http://[::1]:8180", "http://[::1]:8180"),
    ],
)
def test_connects_at_the_origin_over_https_or_loopback_http(given: str, sent: str) -> None:
    seen: list[str] = []

    def reply(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, json={"holdings": []})

    with Callside(given, transport=httpx.MockTransport(reply)) as client:
        client.portfolio()
    assert seen == [f"{sent}/v1/portfolio"]


def test_something_that_is_no_key_is_refused_without_repeating_it() -> None:
    with pytest.raises(ValueError, match="This is not an API key") as err:
        Callside(URL, key="cs_key_secret\nx")
    assert "secret" not in str(err.value)
    with pytest.raises(ValueError, match="This is not an API key"):
        Callside(URL, key="cs_key_sécret")


def test_the_key_never_shows_in_the_client_or_its_errors() -> None:
    key = "cs_key_" + "s" * 43
    client, _ = callside(lambda _: refusal("over_trade_limit", 400), key=key)
    with pytest.raises(CallsideError) as err:
        client.buy("NVDA", 100)
    assert key not in repr(client) + str(client) + repr(err.value) + str(err.value)


def test_a_page_from_a_wrong_address_is_an_unexpected_reply_and_reads_do_not_ask_again() -> None:
    client, server = callside(lambda _: httpx.Response(404, text="<html>Not found</html>"))
    with pytest.raises(CallsideError) as err:
        client.portfolio()
    assert (err.value.code, err.value.status, err.value.uncertain) == ("unexpected_reply", 404, False)
    assert str(err.value) == f"Unexpected reply from {URL} (HTTP 404)."
    assert len(server.seen) == 1


def test_an_answer_without_what_was_asked_for_is_an_unexpected_reply() -> None:
    replies = {
        "/v1/portfolio": {"status": "ok"},
        "/v1/quotes": {"quote": {"fillPrice": 1}},
        "/v1/calls": {"calls": None},
    }
    client, _ = callside(lambda r: httpx.Response(200, json=replies[r.url.path]))
    for call in (client.portfolio, lambda: client.quote("NVDA", "buy", {"value": 1, "unit": "usd"}), client.calls):
        with pytest.raises(CallsideError) as err:
            call()
        assert (err.value.code, err.value.status, err.value.uncertain) == ("unexpected_reply", 200, True)


def test_a_redirect_is_not_followed() -> None:
    client, server = callside(lambda _: httpx.Response(307, headers={"location": "http://127.0.0.1:1/elsewhere"}))
    with pytest.raises(CallsideError) as err:
        client.cancel("1")
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 0, True)
    assert len(server.seen) == 1


@pytest.mark.parametrize(
    ("reply", "code", "status", "uncertain"),
    [
        (httpx.Response(408, json={"error": "request timed out"}), "no_answer", 408, True),
        (httpx.Response(400, json={"error": {"code": "refused"}}), "unexpected_reply", 400, False),
        (httpx.Response(400, json={"error": {"code": "", "message": "refused"}}), "unexpected_reply", 400, False),
        (refusal("bad_input", 200), "unexpected_reply", 200, True),
        (refusal("timeout", 408), "timeout", 408, True),
        (
            httpx.Response(500, json={"error": {"code": "error", "message": "Something went wrong."}}),
            "error",
            500,
            True,
        ),
    ],
)
def test_a_malformed_error_is_an_unexpected_reply_uncertain_only_where_it_may_have_gone_through(
    reply: httpx.Response, code: str, status: int, uncertain: bool
) -> None:
    client, _ = callside(lambda _: reply)
    with pytest.raises(CallsideError) as err:
        client.cancel("1")
    assert (err.value.code, err.value.status, err.value.uncertain) == (code, status, uncertain)


def test_no_connection_is_no_answer() -> None:
    def reply(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    client, server = callside(reply)
    with pytest.raises(CallsideError) as err:
        client.token("NVDA")
    assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 0, True)
    assert str(err.value) == f"No answer from {URL}: connection refused"
    assert len(server.seen) == 3


class TestWallet:
    def test_signs_the_method_path_body_and_time(self) -> None:
        messages: list[str] = []

        def sign(message: str) -> str:
            messages.append(message)
            return "0x01"

        def reply(request: httpx.Request) -> httpx.Response:
            return placed(request) if request.method == "POST" else httpx.Response(200, json={"orders": []})

        client, server = callside(reply, key=None, wallet=Wallet("0xAccount", sign))
        client.buy("NVDA", 100, client_id="nvda-1")
        client.orders(client_id="nvda-1", limit=1)
        posted, listed = server.seen
        assert posted.headers["x-callside-account"] == "0xAccount"
        assert posted.headers["x-callside-signature"] == "0x01"
        assert "authorization" not in posted.headers
        digest = hashlib.sha256(posted.content).hexdigest()
        stamp = posted.headers["x-callside-time"]
        assert (
            messages[0]
            == f"Callside request\naccount: 0xAccount\nPOST /v1/intents\nbody sha256: {digest}\ntime: {stamp}"
        )
        empty = hashlib.sha256(b"").hexdigest()
        assert messages[1].splitlines()[2:4] == ["GET /v1/intents?clientId=nvda-1&limit=1", f"body sha256: {empty}"]
        assert listed.url.raw_path == b"/v1/intents?clientId=nvda-1&limit=1"

    def test_only_a_wallet_retries_a_clock_correction_once(self) -> None:
        tries = 0

        def reply(_: httpx.Request) -> httpx.Response:
            nonlocal tries
            tries += 1
            response = refusal("bad_signature", 401)
            response.headers["x-callside-time"] = str(int(1e12) + tries * 90_000)
            return response

        owner, server = callside(reply, key=None, wallet=Wallet("0x1", lambda _: "0x01"))
        with pytest.raises(CallsideError) as err:
            owner.cancel("1")
        assert (err.value.code, err.value.uncertain) == ("bad_signature", False)
        assert len(server.seen) == 2
        corrected = int(server.seen[1].headers["x-callside-time"])
        assert abs(corrected - (int(1e12) + 90_000)) < 5_000
        client, server = callside(reply)
        with pytest.raises(CallsideError):
            client.cancel("1")
        assert len(server.seen) == 1

    def test_a_wallet_that_refuses_is_asked_once_and_nothing_is_sent(self) -> None:
        asked = 0

        def refuse(_: str) -> str:
            nonlocal asked
            asked += 1
            raise PermissionError("User rejected the request.")

        client, server = callside(placed, key=None, wallet=Wallet("0x1", refuse))
        with pytest.raises(PermissionError, match=r"^User rejected the request\.$"):
            client.buy("NVDA", 100)
        assert (asked, len(server.seen)) == (1, 0)

    def test_a_placement_is_signed_once_and_the_error_keeps_its_id(self) -> None:
        signed = 0

        def sign(_: str) -> str:
            nonlocal signed
            signed += 1
            return "0x01"

        client, server = callside(lambda _: httpx.Response(504), key=None, wallet=Wallet("0x1", sign))
        with pytest.raises(CallsideError) as err:
            client.buy("NVDA", 100)
        assert (len(server.seen), signed) == (1, 1)
        assert (err.value.code, err.value.uncertain) == ("no_answer", True)
        assert err.value.client_id == server.bodies[0]["clientId"]

    def test_refusing_to_sign_a_resend_keeps_the_id_and_doubt_of_the_first_attempt(self) -> None:
        signed = False

        def sign(_: str) -> str:
            nonlocal signed
            if signed:
                raise PermissionError("Rejected")
            signed = True
            return "0x01"

        client, server = callside(lambda _: httpx.Response(504), key=None, wallet=Wallet("0x1", sign))
        with pytest.raises(CallsideError) as err:
            client.buy("NVDA", 100, client_id="nvda-1")
        assert len(server.seen) == 1
        assert (err.value.code, err.value.status, err.value.uncertain) == ("no_answer", 504, True)
        assert err.value.client_id == "nvda-1"

    def test_a_signature_past_the_deadline_is_never_sent(self) -> None:
        def slow(_: str) -> str:
            time.sleep(0.2)
            return "0x01"

        client, server = callside(lambda _: httpx.Response(200), key=None, wallet=Wallet("0x1", slow))
        with pytest.raises(CallsideError) as err:
            client.settled("1", 0.1)
        assert (err.value.code, err.value.uncertain) == ("no_answer", True)
        assert server.seen == []
