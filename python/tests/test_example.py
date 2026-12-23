import runpy
import socket
from pathlib import Path
from typing import Any, NoReturn

import pytest

EXAMPLE = Path(__file__).parents[1] / "examples" / "offline.py"


def test_the_offline_example_runs_without_a_network(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def refuse(*_: Any, **__: Any) -> NoReturn:
        raise AssertionError("The offline example reached for the network.")

    monkeypatch.setattr(socket, "socket", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)
    monkeypatch.setattr(socket, "getaddrinfo", refuse)
    runpy.run_path(str(EXAMPLE), run_name="__main__")
    assert capsys.readouterr().out.splitlines() == [
        "Market: regular, extended from 2026-01-05T21:00:00.000Z",
        "  DEMO: 100 USD per share",
        "  HELD: on hold, no_reference",
        "DEMO reference: 100 from chainlink",
        "Quote, $25 of DEMO: 0.2494 shares at 100.24, ready",
        "Quote, $25 of HELD: refused with no_reference",
        "Order demo-1: sent again after a lost answer, repeated=True, queued",
        "Settled: filled, 0.2494 shares at 100.24",
    ]
