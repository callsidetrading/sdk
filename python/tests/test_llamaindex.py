"""The LlamaIndex tools against ../test/parity.json, the file test/parity.test.ts holds the TypeScript tools to.

Every call goes through a real `FunctionAgent` turn on LlamaIndex's own mock function-calling model, so the tools see
the arguments as LlamaIndex hands them over and the results are the text the model reads next.
"""

import json
import os
import re
import runpy
import threading
from collections.abc import Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from helpers import Recorder, async_callside, callside
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.base.llms.types import ChatMessage, MessageRole, ToolCallBlock
from llama_index.core.llms.mock import MockFunctionCallingLLM
from llama_index.core.tools import BaseTool, FunctionTool, ToolOutput

from callside import AsyncCallside, Callside
from callside.llamaindex import callside_tools

SHARED: dict[str, Any] = json.loads((Path(__file__).parents[2] / "test" / "parity.json").read_text())
NOW = datetime.fromisoformat(SHARED["now"].replace("Z", "+00:00"))
EXAMPLE = Path(__file__).parents[1] / "examples" / "llamaindex_market.py"
ANSWER = "Done."
CLIENTS = ["sync", "async"]

# LlamaIndex finds an agent's steps with inspect.getmembers, and the agent is a pydantic model that warns about every
# deprecated attribute it is asked for.
pytestmark = pytest.mark.filterwarnings("ignore::DeprecationWarning:inspect")


def snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def as_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def answer(request: httpx.Request) -> httpx.Response:
    found = SHARED["answers"].get(request.url.path)
    return httpx.Response(found["status"], json=found["body"]) if found else httpx.Response(404)


def stand_in(kind: str = "sync", handler: Any = answer) -> tuple[list[Any], Recorder]:
    client: Callside | AsyncCallside
    client, server = callside(handler, key=None) if kind == "sync" else async_callside(handler, key=None)
    return callside_tools(client, now=lambda: NOW), server


def by_name(tools: list[Any], name: str) -> FunctionTool:
    (found,) = [tool for tool in tools if isinstance(tool, FunctionTool) and tool.metadata.name == name]
    return found


async def turn(tools: list[Any], *calls: tuple[str, Any]) -> tuple[list[str], list[Sequence[BaseTool]]]:
    """One agent turn: the model makes `calls`, under the TypeScript names, in one reply, then answers.

    Returns the text the model reads back for each call, in order, and the tools it was offered at each step.
    """
    ids = [f"call_{n}" for n in range(len(calls))]
    offered: list[Sequence[BaseTool]] = []
    read: dict[str, str] = {}

    def model(messages: Sequence[ChatMessage], **kwargs: Any) -> ChatMessage:
        offered.append(kwargs["tools"])
        results = {m.additional_kwargs["tool_call_id"]: m.content for m in messages if m.role == MessageRole.TOOL}
        if results:
            read.update(results)
            return ChatMessage(role=MessageRole.ASSISTANT, content=ANSWER)
        blocks = [
            ToolCallBlock(tool_call_id=id, tool_name=snake(name), tool_kwargs=arguments)
            for id, (name, arguments) in zip(ids, calls, strict=True)
        ]
        return ChatMessage(role=MessageRole.ASSISTANT, blocks=blocks)

    agent = FunctionAgent(tools=tools, llm=MockFunctionCallingLLM(response_generator=model))
    output = await agent.run(user_msg="Go.")
    assert str(output) == ANSWER
    return [read[id] for id in ids], offered


def refused(problem: str) -> str:
    return as_json({"ok": False, "error": {"code": "bad_input", "message": problem}})


@pytest.mark.anyio
async def test_the_model_sees_the_typescript_definitions_under_snake_case_names() -> None:
    tools, _ = stand_in()
    _, offered = await turn(tools, ("listTokens", {}))
    assert [tool.metadata.name for tool in offered[0]] == [snake(shared["name"]) for shared in SHARED["tools"]]
    for tool, shared in zip(offered[0], SHARED["tools"], strict=True):
        definition = {"type": "object", **shared["input"]}
        # What the OpenAI, Ollama, Anthropic and Bedrock integrations send. An empty required list is left out.
        sent = tool.metadata.to_openai_tool()["function"]
        assert sent["description"] == shared["description"]
        assert {**sent["parameters"], "required": sent["parameters"].get("required", [])} == definition
        # What the ReAct agent writes into its prompt, and what the Gemini integration reads from fn_schema.
        assert json.loads(tool.metadata.fn_schema_str) == sent["parameters"]
        assert tool.metadata.fn_schema is not None
        assert tool.metadata.fn_schema.model_json_schema() == sent["parameters"]


@pytest.mark.anyio
@pytest.mark.parametrize("kind", CLIENTS)
@pytest.mark.parametrize("case", SHARED["cases"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_each_answer_gives_the_same_json_as_the_typescript_tools(kind: str, case: dict[str, Any]) -> None:
    tools, server = stand_in(kind)
    (result,), _ = await turn(tools, (case["tool"], case["input"]))
    assert result == as_json(case["result"])
    assert server.paths == case["reads"]


@pytest.mark.anyio
@pytest.mark.parametrize("case", SHARED["refused"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_refused_input_never_reaches_callside(case: dict[str, Any]) -> None:
    tools, server = stand_in()
    (result,), _ = await turn(tools, (case["tool"], case["input"]))
    assert json.loads(result)["ok"] is False
    assert json.loads(result)["error"]["code"] == "bad_input"
    assert server.paths == []


# LlamaIndex hands a tool the model's arguments as they came: it neither drops fields nor turns null into a field left
# out. The tools refuse both, as the ADK, AI SDK and LangChain tools do. The OpenAI Agents, Mastra and CrewAI tools read
# null as left out, because their schemas have the model send null for every field it skips. Nothing in LlamaIndex
# asks for null.


@pytest.mark.anyio
@pytest.mark.parametrize("case", SHARED["nulls"], ids=lambda case: f"{case['tool']} {as_json(case['input'])}")
async def test_null_is_refused(case: dict[str, Any]) -> None:
    tools, server = stand_in()
    (result,), _ = await turn(tools, (case["tool"], case["input"]))
    assert json.loads(result)["error"]["code"] == "bad_input"
    assert "Input should be a valid" in json.loads(result)["error"]["message"]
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
async def test_a_plain_function_tool_would_pass_null_and_wrong_types_and_fail_on_unknown_fields() -> None:
    """Why the tools check their own arguments. LlamaIndex's `FunctionTool` checks nothing against its schema: null
    and wrong types reach the function, and an unknown field makes the call raise. The agent then shows the model
    Python's error text, and it sees each result as the Python repr of a dict.
    """
    seen: list[Any] = []

    def get_token(symbol: str) -> dict[str, Any]:
        """Stands in for a tool built from a plain function."""
        seen.append(symbol)
        return {"ok": True, "price": None}

    plain = [FunctionTool.from_defaults(get_token)]
    results = [(await turn(plain, ("getToken", arguments)))[0][0] for arguments in ({"symbol": None}, {"symbol": 7})]
    assert seen == [None, 7]
    assert results == ["{'ok': True, 'price': None}"] * 2
    (unknown,), _ = await turn(plain, ("getToken", {"symbol": "DEMO", "key": "x"}))
    assert unknown.endswith("get_token() got an unexpected keyword argument 'key'")


@pytest.mark.anyio
@pytest.mark.parametrize("kind", CLIENTS)
async def test_a_failed_read_keeps_the_upstream_message_from_the_model(kind: str) -> None:
    def broken(request: httpx.Request) -> httpx.Response:
        raise RuntimeError("upstream detail for the operator")

    tools, _ = stand_in(kind, broken)
    (result,), _ = await turn(tools, ("getToken", {"symbol": "DEMO"}))
    assert result == as_json(
        {"ok": False, "error": {"code": "read_failed", "message": "Callside data could not be read."}}
    )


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


def test_a_direct_call_returns_the_result_as_a_dict_and_as_json() -> None:
    tools, server = stand_in()
    (case,) = [case for case in SHARED["cases"] if case["input"] == {"symbol": "DEMO"}]
    output = by_name(tools, "get_token").call(symbol="DEMO")
    assert isinstance(output, ToolOutput)
    assert (output.raw_output, output.content, output.is_error) == (case["result"], as_json(case["result"]), False)
    assert by_name(tools, "get_token").call(symbol=None).raw_output["error"]["code"] == "bad_input"
    assert server.paths == case["reads"]


@pytest.mark.anyio
async def test_an_awaited_call_returns_the_same() -> None:
    tools, _ = stand_in("async")
    (case,) = [case for case in SHARED["cases"] if case["input"] == {}]
    output = await by_name(tools, "list_tokens").acall()
    assert (output.raw_output, output.content) == (case["result"], as_json(case["result"]))


@pytest.mark.anyio
@pytest.mark.live
@pytest.mark.skipif(os.environ.get("CALLSIDE_LIVE") != "1", reason="set CALLSIDE_LIVE=1 to read the live API")
async def test_the_tools_read_the_live_market() -> None:
    async with AsyncCallside("https://callsidetrading.com") as market:
        tools = callside_tools(market)
        (text,), _ = await turn(tools, ("listTokens", {"includeUntradable": True, "limit": 50}))
        listing = json.loads(text)
        assert listing["ok"] is True
        assert listing["total"] >= len(listing["tokens"]) > 0
        assert all(token["tradable"] == (token["holdCode"] is None) for token in listing["tokens"])
        summaries = listing["tokens"][:5]
        found, _ = await turn(tools, *[("getToken", {"symbol": summary["symbol"]}) for summary in summaries])
        for summary, result in zip(summaries, found, strict=True):
            token = json.loads(result)["token"]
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
