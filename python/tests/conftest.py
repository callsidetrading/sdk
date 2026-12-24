import socket
import sys
from typing import Any, NoReturn

import pytest

from callside import _core

# CrewAI installs only on Python 3.10 to 3.13, and Google's ADK and LlamaIndex only on 3.11 and later.
collect_ignore = [
    *(["test_crewai.py"] if sys.version_info >= (3, 14) else []),
    *(["test_adk.py", "test_llamaindex.py"] if sys.version_info < (3, 11) else []),
]


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    """Resends go at once. How many there are, and when, is what the tests check."""
    monkeypatch.setattr(_core, "BACKOFF_S", 0.0)


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.fixture
def offline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Refuses every connection and name lookup. Local socket pairs, which asyncio needs, still work."""

    def refuse(*_: Any, **__: Any) -> NoReturn:
        raise AssertionError("Something reached for the network.")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket.socket, "connect_ex", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)
    monkeypatch.setattr(socket, "getaddrinfo", refuse)
