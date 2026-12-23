import sys

import pytest

from callside import _core

# CrewAI installs only on Python 3.10 to 3.13.
collect_ignore = ["test_crewai.py"] if sys.version_info >= (3, 14) else []


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    """Resends go at once. How many there are, and when, is what the tests check."""
    monkeypatch.setattr(_core, "BACKOFF_S", 0.0)


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
