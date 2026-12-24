# Paper trading agent on the Claude Agent SDK

An agent built on Anthropic's [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) that trades a
Callside [paper competition](https://callsidetrading.com/competition/) entry. Every decision is simulated. The Callside tools read public market data and check limits in code before
recording a decision with the paper service.

## Tools

The example registers five tools in an in-process MCP server and disables built-in tools. A hook denies any tool
call outside this list. The session skips user, project and local settings. Managed policies, enforced plugins
and global configuration can still apply. Review [the SDK settings](https://code.claude.com/docs/en/agent-sdk/claude-code-features)
before using credentials.

| Tool                  | What it does                                                               |
| --------------------- | -------------------------------------------------------------------------- |
| `listTokens`          | Public prices, the market session and hold codes                           |
| `getToken`            | One token's reference prices, Chainlink price age and hold code            |
| `quotePaperDecision`  | Sizes a decision in USD and shows what is left of today's allowance        |
| `checkPaperDecision`  | Sizes it, then has the paper service validate it. Records nothing          |
| `submitPaperDecision` | Records it for the open round. In a dry run, checks it and records nothing |

## Limits

The scripted session in `offline.ts` always uses the defaults below. It ignores these environment variables.
When running `agent.ts`, the operator can change them before starting the process. No tool takes them as input.

| Variable                 | Default | Limit                                                |
| ------------------------ | ------- | ---------------------------------------------------- |
| `CALLSIDE_MAX_ORDER_USD` | `500`   | Most one decision may move, in USD                   |
| `CALLSIDE_MAX_DAY_USD`   | `1000`  | Most the decisions of one UTC day may move together  |
| `CALLSIDE_SYMBOLS`       | `NVDA`  | Symbols the agent may decide on, separated by commas |
| `CALLSIDE_PAPER_SUBMIT`  | not set | Dry run. Set it to `yes` to record decisions         |

For a buy or sale, the market response must match the ticker, mark it tradable and explicitly return a null
hold. A held token still allows a hold decision. A buy above 10% of the account is refused because the
competition stops any run that makes one.

The agent makes at most 30 authenticated paper checks and submissions combined per minute, half the service's
limit per entry. This includes the initial identity check and dry runs. A check that returns HTTP 429 uses no
daily allowance. An unconfirmed submission, including HTTP 429, keeps the amount reserved. Check the round
before retrying.

A paper decision is a percentage, so the agent sizes it from the account value: the starting $10,000 until the
roster is fixed, then the entry's balance in the [competition report](https://paper.callsidetrading.com/competition/records.json).
A sale counts as that share of the whole account, the most it could be. Each process tracks its own UTC daily total in memory.
Restarting the process resets that total. Successful dry runs also count toward the limit. The paper service accepts one
decision per entry per round.

The paper service URL must be `https://paper.callsidetrading.com` and market data must come from
`https://callsidetrading.com`. The agent rejects the live order API as a paper destination. Loopback
addresses work for local tests. The market reader gets no key.

## Run it offline

From the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
cd examples/claude-agent
bun install --frozen-lockfile --ignore-scripts
bun offline.ts
```

This runs a whole Agent SDK session without an API key or external network access. The market and paper services are local servers
answering with recorded responses, and a scripted stand-in for Anthropic's Messages API plays the model. It sizes a
buy of 4%, tries 8% and is refused at the $500 limit, then checks 4% in a dry run:

```
> submitPaperDecision {"symbol":"NVDA","side":"buy","percent":8}
< refused over_order_limit: 8% is about $800, over the $500 limit per decision.
```

## Run it with Claude

Running the agent calls Anthropic's API on your own key, and you pay for it. The example requests a maximum of 12 turns and
an estimated $1 of model use per session. You need a paper key from a competition entry.

```sh
export ANTHROPIC_API_KEY=...       # your Anthropic API key
export CALLSIDE_PAPER_KEY=...      # paper_ followed by 64 hex digits
bun agent.ts "Check NVDA and size a buy of 3% of the paper account."
```

The model defaults to `claude-opus-5-6`. Set `CLAUDE_MODEL` to a model available on your account. The Claude Code process the SDK
starts gets no `CALLSIDE_` variables.

## Tests

`bun test` uses recorded responses to check every limit, the allowed addresses, the tools the MCP
server offers and two full sessions. In one session the scripted model asks for a shell, files, the web and
trades over the limits. The two session tests need the Claude Code binary and skip without it.

## Requirements

Bun 1.3.14 and `@anthropic-ai/claude-agent-sdk` 0.3.350. The SDK installs a native Claude Code binary for your
platform as an optional dependency, about 317 MB on Linux x64 and 330 MB on macOS arm64. Install with
`--omit optional` to leave it out; the tests then run without the two session tests.
