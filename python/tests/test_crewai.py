"""The CrewAI tools against ../test/parity.json, the file test/parity.test.ts holds the TypeScript tools to."""

import copy
import json
import os
import runpy
import socket
from datetime import datetime
from pathlib import Path
from typing import Any, NoReturn, Protocol

import httpx
import pytest
from crewai import Agent, Crew, CrewOutput, Task
from crewai.llms.base_llm import BaseLLM
from crewai.tools import BaseTool
from crewai.tools.base_tool import never_cached
from crewai.utilities.string_utils import sanitize_tool_name
from helpers import Recorder, callside
from pydantic import Field, ValidationError

from callside import Callside
from callside.crewai import callside_tools

SHARED: dict[str, Any] = json.loads((Path(__file__).parents[2] / "test" / "parity.json").read_text())
NOW = datetime.fromisoformat(SHARED["now"].replace("Z", "+00:00"))
EXAMPLE = Path(__file__).parents[1] / "examples" / "crewai_market.py"


def answer(request: httpx.Request) -> httpx.Response:
    found = SHARED["answers"].get(request.url.path)
    return httpx.Response(found["status"], json=found["body"]) if found else httpx.Response(404)


def tools(client: Callside) -> dict[str, BaseTool]:
    """The CrewAI tools under the TypeScript names."""
    by_name = {tool.name: tool for tool in callside_tools(client, now=lambda: NOW)}
    return {shared["name"]: by_name[sanitize_tool_name(shared["name"])] for shared in SHARED["tools"]}


def stand_in() -> tuple[dict[str, BaseTool], Recorder]:
    client, server = callside(answer, key=None)
    return tools(client), server


def as_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def fields(schema: dict[str, Any]) -> dict[str, Any]:
    """Each field's type, bounds and description, in the shared form: without the null branch for a field left out."""
    found = {}
    for key, field in schema["properties"].items():
        kind = next(branch for branch in field.get("anyOf", [field]) if branch["type"] != "null")
        found[key] = {k: v for k, v in kind.items() if k not in ("title", "default")} | {
            "description": field["description"]
        }
    return found


def test_the_tools_are_the_typescript_tools_under_crewai_names() -> None:
    client, _ = callside(answer, key=None)
    listed = callside_tools(client)
    assert [tool.name for tool in listed] == ["list_tokens", "get_token"]
    assert [sanitize_tool_name(shared["name"]) for shared in SHARED["tools"]] == ["list_tokens", "get_token"]
    for tool, shared in zip(listed, SHARED["tools"], strict=True):
        schema = tool.args_schema.model_json_schema()
        assert tool.description == shared["description"]
        assert fields(schema) == shared["input"]["properties"]
        assert schema.get("required", []) == shared["input"]["required"]
        assert schema["additionalProperties"] is shared["input"]["additionalProperties"]
        assert never_cached(tool)
        assert never_cached(tool.to_structured_tool())


@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
def test_each_answer_gives_the_same_json_as_the_typescript_tools(case: dict[str, Any]) -> None:
    expected = as_json(case["result"])
    named, server = stand_in()
    assert named[case["tool"]].run(**case["input"]) == expected
    assert server.paths == case["reads"]
    named, server = stand_in()
    assert named[case["tool"]].to_structured_tool().invoke(case["input"]) == expected
    assert server.paths == case["reads"]


@pytest.mark.parametrize("case", SHARED["refused"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
def test_refused_input_never_reaches_callside(case: dict[str, Any]) -> None:
    named, server = stand_in()
    tool = named[case["tool"]]
    with pytest.raises(ValueError, match="arguments validation failed"):
        tool.run(**case["input"])
    with pytest.raises(ValueError, match="Arguments validation failed"):
        tool.to_structured_tool().invoke(case["input"])
    with pytest.raises(ValidationError):
        tool._run(**case["input"])
    assert server.paths == []


def test_null_fields_read_as_left_out() -> None:
    named, server = stand_in()
    list_tokens = named["listTokens"]
    assert list_tokens.run(query=None, includeUntradable=None, limit=None) == list_tokens.run()
    assert server.paths == ["/v1/tokens", "/v1/tokens"]


def test_arguments_go_by_name() -> None:
    named, server = stand_in()
    with pytest.raises(TypeError, match="by name"):
        named["getToken"].run("DEMO")
    assert server.paths == []


def test_a_failed_read_keeps_the_upstream_message_from_the_model() -> None:
    def broken(request: httpx.Request) -> httpx.Response:
        raise RuntimeError("upstream detail for the operator")

    client, _ = callside(broken, key=None)
    result = tools(client)["getToken"].run(symbol="DEMO")
    assert json.loads(result) == {
        "ok": False,
        "error": {"code": "read_failed", "message": "Callside data could not be read."},
    }


ANSWER = "Done."
STALE = '{"ok":true,"token":{"symbol":"DEMO","price":1,"holdCode":null}}'


def script(calls: str, tool: str, arguments: dict[str, Any]) -> list[Any]:
    """One call to `tool`, then the answer. Without native tool calls, CrewAI reads the call from text."""
    given = json.dumps(arguments)
    if calls == "native":
        call = {"id": "call-1", "type": "function", "function": {"name": tool, "arguments": given}}
        return [[call], ANSWER]
    return [
        f"Thought: I should check it.\nAction: {tool}\nAction Input: {given}",
        f"Thought: I know the answer.\nFinal Answer: {ANSWER}",
    ]


def result(tool: str, given: dict[str, Any]) -> str:
    return as_json(next(case["result"] for case in SHARED["cases"] if (case["tool"], case["input"]) == (tool, given)))


class Scripted(BaseLLM):
    """Stands in for a model, with replies written in advance. CrewAI ships no scripted model."""

    replies: list[Any]
    native: bool
    prompts: list[Any] = Field(default_factory=list)
    offered: list[Any] = Field(default_factory=list)

    def supports_function_calling(self) -> bool:
        return self.native

    def call(self, messages: Any, tools: Any = None, *args: Any, **kwargs: Any) -> Any:
        # CrewAI keeps adding to the same list, so keep it as this call saw it.
        self.prompts.append(copy.deepcopy(messages))
        self.offered.append(tools)
        return self.replies[len(self.prompts) - 1]

    def seen(self) -> str:
        """Everything the model was sent after its tool call."""
        return " ".join(str(message["content"]) for message in self.prompts[1])


@pytest.fixture
def offline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Refuses every connection and name lookup. Local socket pairs, which asyncio needs, still work."""

    def refuse(*_: Any, **__: Any) -> NoReturn:
        raise AssertionError("Something reached for the network.")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket.socket, "connect_ex", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)
    monkeypatch.setattr(socket, "getaddrinfo", refuse)


class Run(Protocol):
    def __call__(
        self, calls: str, tool: str, arguments: dict[str, Any], *, cached: str | None = None
    ) -> tuple[Scripted, Recorder]: ...


@pytest.fixture
def crew(offline: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Run:
    """Runs one crew turn, caching on, in which the agent calls a tool once, then answers.

    `cached` is put in the crew's cache first under the same tool name and arguments, as another tool of that name or
    an earlier run would leave it.
    """
    # CrewAI keeps each run's task output on disk. An absolute name puts it under tmp_path.
    monkeypatch.setenv("CREWAI_STORAGE_DIR", str(tmp_path))
    monkeypatch.setenv("CREWAI_DISABLE_TELEMETRY", "true")
    monkeypatch.setenv("OTEL_SDK_DISABLED", "true")
    monkeypatch.setenv("CREWAI_TRACING_ENABLED", "false")

    def run(
        calls: str, tool: str, arguments: dict[str, Any], *, cached: str | None = None
    ) -> tuple[Scripted, Recorder]:
        client, server = callside(answer, key=None)
        model = Scripted(model="scripted", replies=script(calls, tool, arguments), native=calls == "native")
        agent = Agent(
            role="Market reader",
            goal="Report Callside market data, including any trading hold.",
            backstory="You read public market data and never trade.",
            llm=model,
            tools=callside_tools(client, now=lambda: NOW),
        )
        task = Task(description=f"Use {tool}.", expected_output="The hold, if any.", agent=agent)
        team = Crew(agents=[agent], tasks=[task], cache=True)
        if cached is not None:
            team._cache_handler.add(tool=tool, input=json.dumps(arguments), output=cached)
        output = team.kickoff()
        assert isinstance(output, CrewOutput)
        assert output.raw == ANSWER
        return model, server

    return run


@pytest.mark.parametrize("calls", ["text", "native"])
def test_a_crew_agent_reads_a_hold_through_get_token(crew: Run, calls: str) -> None:
    model, server = crew(calls, "get_token", {"symbol": "DEMO"})
    assert server.paths == ["/v1/tokens/DEMO"]
    assert result("getToken", {"symbol": "DEMO"}) in model.seen()
    if calls == "native":
        offered = {tool["function"]["name"]: tool["function"]["parameters"] for tool in model.offered[0]}
        for shared in SHARED["tools"]:
            assert fields(offered[sanitize_tool_name(shared["name"])]) == shared["input"]["properties"]


@pytest.mark.parametrize("calls", ["text", "native"])
def test_a_crew_agent_gets_crewais_error_for_a_refused_symbol(crew: Run, calls: str) -> None:
    model, server = crew(calls, "get_token", {"symbol": "../account"})
    assert server.paths == []
    assert "string_pattern_mismatch" in model.seen()


@pytest.mark.parametrize("calls", ["text", "native"])
def test_a_cached_answer_never_stands_in_for_a_read(crew: Run, calls: str) -> None:
    model, server = crew(calls, "get_token", {"symbol": "DEMO"}, cached=STALE)
    assert server.paths == ["/v1/tokens/DEMO"]
    assert result("getToken", {"symbol": "DEMO"}) in model.seen()
    assert STALE not in model.seen()


@pytest.mark.parametrize("calls", ["text", "native"])
def test_the_cached_answer_would_reach_a_tool_that_caches(
    crew: Run, calls: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Shows the entry above sits where CrewAI looks, so the test before it proves something."""
    monkeypatch.setattr("callside.crewai._never_cache_function", lambda *_: True)
    model, server = crew(calls, "get_token", {"symbol": "DEMO"}, cached=STALE)
    assert server.paths == []
    assert STALE in model.seen()


# Two ways CrewAI changes input before the tools see it, so a crew's calls can end differently from the TypeScript
# tools' even though the tools match parity.json. The docs and python/README.md say both.


@pytest.mark.parametrize(("calls", "reads"), [("text", ["/v1/tokens/DEMO"]), ("native", [])])
def test_unknown_fields_are_dropped_from_text_calls_and_refused_in_native_calls(
    crew: Run, calls: str, reads: list[str]
) -> None:
    """CrewAI drops fields the schema does not name from a text tool call before validating it, so the read goes
    ahead with the rest. A native call reaches the tool with them, and the tool refuses it, as the TypeScript tools do.
    """
    model, server = crew(calls, "get_token", {"symbol": "DEMO", "key": "x"})
    assert server.paths == reads
    if calls == "text":
        assert result("getToken", {"symbol": "DEMO"}) in model.seen()
    else:
        assert "extra_forbidden" in model.seen()


@pytest.mark.parametrize("calls", ["text", "native"])
def test_null_reads_as_a_field_left_out(crew: Run, calls: str) -> None:
    """CrewAI's native schema lists every field as required and nullable, so a model sends null for each field it
    leaves out. The OpenAI Agents SDK tools read null the same way. The AI SDK and LangChain tools refuse it.
    """
    model, server = crew(calls, "list_tokens", {"query": None, "includeUntradable": None, "limit": None})
    assert server.paths == ["/v1/tokens"]
    assert result("listTokens", {}) in model.seen()
    if calls == "native":
        offered = next(tool["function"] for tool in model.offered[0] if tool["function"]["name"] == "list_tokens")
        schema = offered["parameters"]
        assert offered["strict"] is True
        assert schema["required"] == ["query", "includeUntradable", "limit"]
        assert all({"type": "null"} in field["anyOf"] for field in schema["properties"].values())


@pytest.mark.live
@pytest.mark.skipif(os.environ.get("CALLSIDE_LIVE") != "1", reason="set CALLSIDE_LIVE=1 to read the live API")
def test_the_tools_read_the_live_market() -> None:
    with Callside("https://callsidetrading.com") as market:
        list_tokens, get_token = callside_tools(market)
        listing = json.loads(list_tokens.run(includeUntradable=True, limit=50))
        assert listing["ok"] is True
        assert listing["total"] >= len(listing["tokens"]) > 0
        assert all(token["tradable"] == (token["holdCode"] is None) for token in listing["tokens"])
        for summary in listing["tokens"][:5]:
            token = json.loads(get_token.run(symbol=summary["symbol"]))["token"]
            assert (token["symbol"], token["holdCode"]) == (summary["symbol"], summary["holdCode"])
            age = token["reference"]["chainlinkAgeSeconds"]
            assert age is None or age >= 0


@pytest.mark.usefixtures("offline")
def test_the_example_runs_without_a_network(capsys: pytest.CaptureFixture[str]) -> None:
    runpy.run_path(str(EXAMPLE), run_name="__main__")
    lines = capsys.readouterr().out.splitlines()
    assert lines[0::2] == [
        'list_tokens {"limit": 5}',
        'get_token {"symbol": "DEMO"}',
        'get_token {"symbol": "../account"}',
    ]
    listing, demo = json.loads(lines[1]), json.loads(lines[3])
    assert [(token["symbol"], token["holdCode"]) for token in listing["tokens"]] == [
        ("DEMO", None),
        ("HELD", "no_reference"),
    ]
    assert (demo["token"]["price"], demo["token"]["reference"]["chainlinkAgeSeconds"]) == (100, 30)
    assert lines[5] == "Refused before Callside was read."
