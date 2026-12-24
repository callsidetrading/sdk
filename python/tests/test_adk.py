"""The ADK tools against ../test/parity.json, the file test/parity.test.ts holds the TypeScript tools to.

Every call goes through a real ADK agent turn on ADK's own mock model, so the tools see the arguments as ADK hands
them over and the results are what the model reads next.
"""

import json
import os
import re
import runpy
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from google.adk.agents import Agent
from google.adk.agents.llm_agent import ToolUnion
from google.adk.cli.agent_test_runner import MockModel
from google.adk.runners import InMemoryRunner
from google.adk.tools.function_tool import FunctionTool
from google.genai import types
from helpers import Recorder, async_callside, callside

from callside import AsyncCallside, Callside
from callside.adk import callside_tools

SHARED: dict[str, Any] = json.loads((Path(__file__).parents[2] / "test" / "parity.json").read_text())
NOW = datetime.fromisoformat(SHARED["now"].replace("Z", "+00:00"))
EXAMPLE = Path(__file__).parents[1] / "examples" / "adk_market.py"
ANSWER = "Done."
CLIENTS = ["sync", "async"]


def snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def as_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def answer(request: httpx.Request) -> httpx.Response:
    found = SHARED["answers"].get(request.url.path)
    return httpx.Response(found["status"], json=found["body"]) if found else httpx.Response(404)


def stand_in(kind: str = "sync", handler: Any = answer) -> tuple[list[ToolUnion], Recorder]:
    client: Callside | AsyncCallside
    client, server = callside(handler, key=None) if kind == "sync" else async_callside(handler, key=None)
    return callside_tools(client, now=lambda: NOW), server


async def turn(tools: list[ToolUnion], *calls: tuple[str, Any]) -> tuple[list[Any], MockModel]:
    """One agent turn: the model makes `calls`, under the TypeScript names, in one reply, then answers.

    Returns each call's result as the model reads it, in order, and the model with every request it was sent.
    """
    parts = [types.Part.from_function_call(name=snake(name), args=arguments) for name, arguments in calls]
    model = MockModel.create(
        contents=[
            types.Content(role="model", parts=parts),
            types.Content(role="model", parts=[types.Part.from_text(text=ANSWER)]),
        ]
    )
    runner = InMemoryRunner(agent=Agent(name="reader", model=model, instruction="Read.", tools=tools))
    session = await runner.session_service.create_session(app_name=runner.app_name, user_id="reader")
    question = types.Content(role="user", parts=[types.Part.from_text(text="Go.")])
    events = [event async for event in runner.run_async(user_id="reader", session_id=session.id, new_message=question)]
    found = [part for event in events if event.content and event.content.parts for part in event.content.parts]
    assert [part.text for part in found if part.text] == [ANSWER]
    responses = {part.function_response.id: part.function_response.response for part in found if part.function_response}
    called = [part.function_call.id for part in found if part.function_call]
    return [responses[id] for id in called], model


def refused(problem: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": "bad_input", "message": problem}}


@pytest.mark.anyio
async def test_the_model_sees_the_typescript_definitions_under_snake_case_names() -> None:
    tools, _ = stand_in()
    _, model = await turn(tools, ("listTokens", {}))
    config = model.requests[0].config
    assert config is not None
    assert config.tools is not None
    assert isinstance(config.tools[0], types.Tool)
    offered = config.tools[0].function_declarations
    assert offered is not None
    assert [declaration.name for declaration in offered] == [snake(shared["name"]) for shared in SHARED["tools"]]
    for declaration, shared in zip(offered, SHARED["tools"], strict=True):
        schema = declaration.parameters_json_schema
        assert isinstance(schema, dict)
        assert declaration.description == shared["description"]
        assert schema["type"] == "object"
        assert schema["properties"] == shared["input"]["properties"]
        assert schema.get("required", []) == shared["input"]["required"]
        assert schema["additionalProperties"] is shared["input"]["additionalProperties"]


@pytest.mark.anyio
@pytest.mark.parametrize("kind", CLIENTS)
@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_each_answer_gives_the_same_json_as_the_typescript_tools(kind: str, case: dict[str, Any]) -> None:
    tools, server = stand_in(kind)
    (result,), model = await turn(tools, (case["tool"], case["input"]))
    assert as_json(result) == as_json(case["result"])
    assert server.paths == case["reads"]
    sent = model.requests[1].contents[-1].parts
    assert sent is not None
    assert sent[0].function_response is not None
    assert sent[0].function_response.response == result


@pytest.mark.anyio
@pytest.mark.parametrize("case", SHARED["refused"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_refused_input_never_reaches_callside(case: dict[str, Any]) -> None:
    tools, server = stand_in()
    (result,), _ = await turn(tools, (case["tool"], case["input"]))
    assert result["ok"] is False
    assert result["error"]["code"] == "bad_input"
    assert server.paths == []


# ADK hands a tool the model's arguments as they came: it neither drops fields nor turns null into a field left out.
# The tools refuse both, as the AI SDK and LangChain tools do. The OpenAI Agents, Mastra and CrewAI tools read null as
# left out, because their schemas have the model send null for every field it skips. Nothing in ADK asks for null.


@pytest.mark.anyio
@pytest.mark.parametrize("case", SHARED["nulls"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_null_is_refused(case: dict[str, Any]) -> None:
    tools, server = stand_in()
    (result,), _ = await turn(tools, (case["tool"], case["input"]))
    assert result["error"]["code"] == "bad_input"
    assert "Input should be a valid" in result["error"]["message"]
    assert server.paths == []


@pytest.mark.anyio
async def test_the_model_learns_which_field_was_refused_and_why() -> None:
    tools, server = stand_in()
    results, _ = await turn(
        tools,
        ("getToken", {"symbol": "DEMO", "key": "x"}),
        ("getToken", {"symbol": "DEMO", "key": None}),
        ("getToken", {}),
        ("listTokens", {"limit": 51}),
    )
    assert results == [
        refused("key: Extra inputs are not permitted"),
        refused("key: Extra inputs are not permitted"),
        refused("symbol: Field required"),
        refused("limit: Input should be less than or equal to 50"),
    ]
    assert server.paths == []


@pytest.mark.anyio
async def test_a_plain_function_tool_would_drop_unknown_fields_and_pass_null_and_wrong_types() -> None:
    """Why the tools subclass `BaseTool`. ADK's `FunctionTool` keeps only the fields its function names, and checks
    no types while FUNCTION_TOOL_ARG_VALIDATION is off, as it is by default, so these calls would reach Callside.
    """
    seen: list[Any] = []

    def get_token(symbol: str) -> dict[str, Any]:
        """Stands in for a tool built from a plain function."""
        seen.append(symbol)
        return {"ok": True}

    plain: list[ToolUnion] = [FunctionTool(get_token)]
    for arguments in ({"symbol": "DEMO", "key": "x"}, {"symbol": None}, {"symbol": 7}):
        await turn(plain, ("getToken", arguments))
    assert seen == ["DEMO", None, 7]


@pytest.mark.anyio
@pytest.mark.parametrize("kind", CLIENTS)
async def test_a_failed_read_keeps_the_upstream_message_from_the_model(kind: str) -> None:
    def broken(request: httpx.Request) -> httpx.Response:
        raise RuntimeError("upstream detail for the operator")

    tools, _ = stand_in(kind, broken)
    (result,), _ = await turn(tools, ("getToken", {"symbol": "DEMO"}))
    assert result == {"ok": False, "error": {"code": "read_failed", "message": "Callside data could not be read."}}


@pytest.mark.anyio
async def test_a_sync_client_reads_off_the_event_loop() -> None:
    threads: list[int] = []

    def watched(request: httpx.Request) -> httpx.Response:
        threads.append(threading.get_ident())
        return answer(request)

    tools, _ = stand_in("sync", watched)
    await turn(tools, ("listTokens", {}), ("getToken", {"symbol": "DEMO"}))
    assert len(threads) == 2
    assert threading.get_ident() not in threads


@pytest.mark.anyio
@pytest.mark.live
@pytest.mark.skipif(os.environ.get("CALLSIDE_LIVE") != "1", reason="set CALLSIDE_LIVE=1 to read the live API")
async def test_the_tools_read_the_live_market() -> None:
    async with AsyncCallside("https://callsidetrading.com") as market:
        tools = callside_tools(market)
        (listing,), _ = await turn(tools, ("listTokens", {"includeUntradable": True, "limit": 50}))
        assert listing["ok"] is True
        assert listing["total"] >= len(listing["tokens"]) > 0
        assert all(token["tradable"] == (token["holdCode"] is None) for token in listing["tokens"])
        summaries = listing["tokens"][:5]
        found, _ = await turn(tools, *[("getToken", {"symbol": summary["symbol"]}) for summary in summaries])
        for summary, result in zip(summaries, found, strict=True):
            token = result["token"]
            assert (token["symbol"], token["holdCode"]) == (summary["symbol"], summary["holdCode"])
            age = token["reference"]["chainlinkAgeSeconds"]
            assert age is None or age >= 0


@pytest.mark.usefixtures("offline")
def test_the_example_runs_an_agent_turn_without_a_network(capsys: pytest.CaptureFixture[str]) -> None:
    runpy.run_path(str(EXAMPLE), run_name="__main__")
    lines = capsys.readouterr().out.splitlines()
    assert lines[0:6:2] == [
        'list_tokens {"limit": 5}',
        'get_token {"symbol": "DEMO"}',
        'get_token {"symbol": "../account"}',
    ]
    listing, demo, refusal = (json.loads(line) for line in lines[1:6:2])
    assert [(token["symbol"], token["holdCode"]) for token in listing["tokens"]] == [
        ("DEMO", None),
        ("HELD", "no_reference"),
    ]
    assert (demo["token"]["price"], demo["token"]["reference"]["chainlinkAgeSeconds"]) == (100, 30)
    assert refusal["error"]["code"] == "bad_input"
    assert lines[6:] == ["DEMO is 100 USD per share, from a Chainlink price 30 seconds old."]
