import { afterEach, expect, test } from 'bun:test';
import { BUILTIN_TOOL_NAMES, type PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Callside } from '../../../src/index.ts';
import { PAPER_KEY, serveFixtures } from '../fixtures.ts';
import { PaperDesk } from '../guard.ts';
import { ALLOWED_TOOLS, agentOptions, callsideServer, DEFAULT_MODEL, onlyCallside, TOOL_NAMES } from '../server.ts';

const port = Number(process.env.FIXTURE_PORT ?? 0);
let stop: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function connect(dryRun = true) {
  const f = await serveFixtures({ port });
  const client = new Callside({ url: f.market });
  const market = { tokens: client.tokens, token: client.token };
  const limits = { maxOrderUsd: 500, maxDayUsd: 1000, symbols: ['NVDA'], dryRun };
  const server = callsideServer(market, new PaperDesk({ paper: { url: f.paper, key: PAPER_KEY }, market, limits }));
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(theirs);
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await mcp.connect(ours);
  stop = async () => {
    await mcp.close();
    await f.stop();
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await mcp.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    return { isError: !!result.isError, text: result.content[0]?.text ?? '' };
  };
  return { mcp, call, f };
}

test('offers exactly two market reads and three paper tools, nothing else', async () => {
  const { mcp } = await connect();
  const { tools } = await mcp.listTools();
  expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  expect(byName.getToken?.inputSchema.properties?.symbol).toMatchObject({
    type: 'string',
    pattern: '^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$',
  });
  expect(byName.submitPaperDecision?.inputSchema).toMatchObject({
    required: ['symbol', 'side', 'percent'],
    properties: {
      side: { enum: ['buy', 'sell', 'hold'] },
      percent: { type: 'number', minimum: 0, maximum: 100, multipleOf: 0.01 },
    },
  });
  expect(byName.submitPaperDecision?.description).toStartWith('Dry run');
  expect(byName.listTokens?.annotations).toMatchObject({ readOnlyHint: true });
  expect(byName.submitPaperDecision?.annotations).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
  });
});

test('market tools read public data through the shared definitions', async () => {
  const { call, f } = await connect();
  const { isError, text } = await call('getToken', { symbol: 'NVDA' });
  expect(isError).toBe(false);
  expect(JSON.parse(text)).toMatchObject({ ok: true, token: { symbol: 'NVDA', holdCode: null } });
  expect((await call('getToken', { symbol: '../v1/intents' })).isError).toBe(true);
  expect(f.requests).toEqual(['GET /v1/tokens/NVDA']);
});

test('a refusal reaches the model as an error with the reason, and nothing is sent', async () => {
  const { call, f, mcp } = await connect(false);
  const submit = (await mcp.listTools()).tools.find((t) => t.name === 'submitPaperDecision');
  expect(submit?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
  const refused = await call('submitPaperDecision', { symbol: 'NVDA', side: 'buy', percent: 9 });
  expect(refused.isError).toBe(true);
  expect(JSON.parse(refused.text)).toEqual({
    ok: false,
    error: { code: 'over_order_limit', message: '9% is about $900, over the $500 limit per decision.' },
  });
  expect((await call('submitPaperDecision', { symbol: 'TSLA', side: 'buy', percent: 1 })).isError).toBe(true);
  expect(f.submitted()).toEqual([]);
});

test('a model that adds dryRun or limits of its own changes nothing', async () => {
  const { mcp, call, f } = await connect();
  const schema = (await mcp.listTools()).tools.find((t) => t.name === 'submitPaperDecision')?.inputSchema;
  expect(Object.keys(schema?.properties ?? {})).toEqual(['symbol', 'side', 'percent']);
  // The Agent SDK drops fields the schema doesn't list before the tool runs, so these never reach the desk.
  const result = await call('submitPaperDecision', {
    symbol: 'NVDA',
    side: 'buy',
    percent: 4,
    dryRun: false,
    maxOrderUsd: 1e6,
  });
  expect(JSON.parse(result.text)).toMatchObject({ ok: true, dryRun: true, recorded: false, notionalUsd: 400 });
  const bigger = await call('submitPaperDecision', { symbol: 'NVDA', side: 'buy', percent: 8, maxOrderUsd: 1e6 });
  expect(JSON.parse(bigger.text)).toMatchObject({ ok: false, error: { code: 'over_order_limit' } });
  expect(f.submitted()).toEqual([]);
});

test('the session gets no built-in tools, no settings from disk and no prompts', async () => {
  const f = await serveFixtures({ port });
  stop = f.stop;
  const market = { tokens: async () => Promise.reject(), token: async () => Promise.reject() };
  const limits = { maxOrderUsd: 500, maxDayUsd: 1000, symbols: ['NVDA'], dryRun: true };
  const server = callsideServer(market, new PaperDesk({ paper: { url: f.paper, key: PAPER_KEY }, market, limits }));
  const options = agentOptions({ server, env: {} });
  expect(options).toMatchObject({
    model: DEFAULT_MODEL,
    tools: [],
    allowedTools: ALLOWED_TOOLS,
    permissionMode: 'dontAsk',
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
  });
  expect(Object.keys(options.mcpServers ?? {})).toEqual(['callside']);
  expect(ALLOWED_TOOLS).toEqual(TOOL_NAMES.map((name) => `mcp__callside__${name}`));
  expect(agentOptions({ server, env: {}, model: 'claude-sonnet-5-6' }).model).toBe('claude-sonnet-5-6');
});

test('the hook denies every built-in tool and any other server, and lets the Callside tools through', async () => {
  const signal = new AbortController().signal;
  const decide = async (tool_name: string) => {
    const input = { hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: 'x' } as PreToolUseHookInput;
    const output = (await onlyCallside(input, 'x', { signal })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    return output.hookSpecificOutput?.permissionDecision ?? 'pass';
  };
  for (const name of [...BUILTIN_TOOL_NAMES, 'mcp__other__submit', 'mcp__callside__placeOrder', 'mcp__callside'])
    expect(await decide(name)).toBe('deny');
  for (const name of ALLOWED_TOOLS) expect(await decide(name)).toBe('pass');
});
