import pytest

from callside import _core


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    """Resends go at once. How many there are, and when, is what the tests check."""
    monkeypatch.setattr(_core, "BACKOFF_S", 0.0)


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
