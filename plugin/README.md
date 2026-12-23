# Callside plugin for Claude Code

Write code against the Callside TypeScript SDK and REST API from inside Claude Code. The plugin adds one skill,
`/callside:build`, which finds the right handbook page for your task and then explains or scaffolds the code. It covers
the Vercel AI SDK, LangChain.js and OpenAI Agents SDK tools, the REST API and its OpenAPI spec, and trading holds.

```
/plugin marketplace add callsidetrading/sdk
/plugin install callside@callsidetrading
```

Run `/reload-plugins` or start a new session, then try `/callside:build langchain`. Claude also uses the skill when you
ask about Callside without naming it.

The plugin is a skill written in Markdown plus a manifest, so nothing in it runs on its own. It has no MCP server and
holds no key. The skill may read pages on docs.callsidetrading.com without asking each time. The plugin includes no
trading tools and instructs Claude to run only public market reads. Other actions follow your Claude Code
permission settings, which may allow some without a prompt.

See the [handbook page](https://docs.callsidetrading.com/developers/claude-code/) for details.
