import { describe, expect, test } from 'bun:test';
import { Agent } from '@mastra/core/agent';
import { isValidationError } from '@mastra/core/tools';
import { MockLanguageModelV4 } from 'ai/test';
import { type CallsideReader, callsideTools } from '../src/mastra.js';
import { countingReader, detail, held, market, now, reader } from './fixtures.js';

type Content =
  { type: 'tool-call'; toolCallId: string; toolName: string; input: string } | { type: 'text'; text: string };

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

const turn = (content: Content[]) => ({
  content,
  finishReason: content.some(({ type }) => type === 'tool-call')
    ? { unified: 'tool-calls' as const, raw: undefined }
    : { unified: 'stop' as const, raw: undefined },
  usage,
  warnings: [],
});

const call = (toolCallId: string, toolName: string, input: object): Content => ({
  type: 'tool-call',
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

/** Runs one agent turn on the AI SDK's mock model, which plays the given steps in order. */
const run = async (client: CallsideReader, steps: Content[][], provider?: string) => {
  const model = new MockLanguageModelV4({ provider, doGenerate: steps.map(turn) });
  const agent = new Agent({
    id: 'reader',
    name: 'Market reader',
    instructions: 'Read',
    model,
    tools: callsideTools(client, { now }),
  });
  const result = await agent.generate('Check the market for DEMO');
  return { result, requests: model.doGenerateCalls };
};

describe('schema', () => {
  test('offers two read-only tools, keyed and identified by name', () => {
    const tools = callsideTools(reader());
    expect(Object.entries(tools).map(([key, tool]) => [key, tool.id, tool.mcp])).toEqual([
      ['listTokens', 'listTokens', { annotations: { readOnlyHint: true } }],
      ['getToken', 'getToken', { annotations: { readOnlyHint: true } }],
    ]);
  });

  // Mastra rewrites the schema for OpenAI models the way the Agents SDK's strict mode does. A model then sends null for
  // each field it leaves out, which is why Mastra reads null as left out and the tools cannot refuse it.
  test('for an OpenAI model, lists every listTokens field as required and nullable and moves limits into descriptions', async () => {
    const { client, reads } = countingReader();
    const all = { query: null, includeUntradable: null, limit: null };
    const { requests } = await run(
      client,
      [[call('c0', 'listTokens', all)], [{ type: 'text', text: 'Done.' }]],
      'openai.responses',
    );
    const offered = Object.fromEntries((requests[0]?.tools ?? []).map((tool) => [tool.name, tool]));
    const listTokens = offered.listTokens?.type === 'function' ? offered.listTokens.inputSchema : undefined;
    const getToken = offered.getToken?.type === 'function' ? offered.getToken.inputSchema : undefined;
    expect(listTokens).toMatchObject({
      required: ['query', 'includeUntradable', 'limit'],
      additionalProperties: false,
    });
    for (const field of Object.values(listTokens?.properties ?? {})) {
      expect(field).toMatchObject({ anyOf: expect.arrayContaining([{ type: 'null' }]) });
    }
    expect(getToken?.properties?.symbol).not.toHaveProperty('pattern');
    expect(getToken?.properties?.symbol).toMatchObject({ description: expect.stringContaining('^[A-Za-z0-9]{1,12}') });
    expect(reads).toEqual(['tokens {}']);
  });
});

describe('inputs', () => {
  test.each(['AAPL', 'BRK.B', 'BF-B'])('accepts symbol %s', async (symbol) => {
    const { client, reads } = countingReader();
    const { getToken } = callsideTools(client, { now });
    expect(await getToken.execute!({ symbol })).toMatchObject({ ok: true, token: { symbol } });
    expect(reads).toEqual([`token ${symbol}`]);
  });

  test.each([
    '',
    ' AAPL',
    'AAPL\n',
    '../account',
    'AAPL/quote',
    'AAPL?all=true',
    'https://example.com',
    '0x0000000000000000000000000000000000000001',
  ])('rejects malformed symbol %j before reading', async (symbol) => {
    const { client, reads } = countingReader();
    const { getToken } = callsideTools(client);
    expect(isValidationError(await getToken.execute!({ symbol }))).toBe(true);
    expect(reads).toEqual([]);
  });

  test('refuses fields the schema does not name', async () => {
    const { client, reads } = countingReader();
    const { listTokens, getToken } = callsideTools(client);
    expect(isValidationError(await listTokens.execute!({ url: 'x' } as never))).toBe(true);
    expect(isValidationError(await getToken.execute!({ symbol: 'DEMO', key: 'x' } as never))).toBe(true);
    expect(reads).toEqual([]);
  });

  test('treats null fields as left out and refuses a null symbol', async () => {
    const filters: unknown[] = [];
    const { listTokens, getToken } = callsideTools(
      reader({
        tokens: async (filter) => {
          filters.push(filter);
          return { market, tokens: Array.from({ length: 25 }, (_, index) => detail({ symbol: `T${index}` })) };
        },
        token: async () => {
          throw new Error('should not read');
        },
      }),
    );
    const result = await listTokens.execute!({ query: null, includeUntradable: null, limit: null } as never);
    expect(result).toMatchObject({ ok: true, total: 25, truncated: true });
    expect((result as { tokens: unknown[] }).tokens).toHaveLength(20);
    expect(filters).toEqual([{ query: undefined, all: undefined }]);
    expect(isValidationError(await getToken.execute!({ symbol: null } as never))).toBe(true);
  });
});

describe('results', () => {
  test('getToken returns hold codes and the Chainlink age, never hold text', async () => {
    const { getToken } = callsideTools(reader({ token: async () => detail({ price: null, ...held }) }), { now });
    const result = await getToken.execute!({ symbol: 'DEMO' });
    expect(result).toMatchObject({
      ok: true,
      token: { symbol: 'DEMO', price: null, holdCode: 'no_reference', reference: { chainlinkAgeSeconds: 90 } },
      checkedAt: '2026-01-05T15:01:30.900Z',
    });
    expect(JSON.stringify(result)).not.toContain('freeform hold text');
  });

  test('replaces upstream errors with fixed text', async () => {
    const fail = async (): Promise<never> => {
      throw new Error('private upstream text');
    };
    const { listTokens, getToken } = callsideTools(reader({ tokens: fail, token: fail }));
    const expected = {
      ok: false,
      error: { code: 'read_failed', message: 'Callside data could not be read.' },
    };
    expect(await listTokens.execute!({})).toEqual(expected);
    expect(await getToken.execute!({ symbol: 'DEMO' })).toEqual(expected);
  });
});

test('an agent run reads a held token without sending invalid inputs to the client', async () => {
  const symbols: string[] = [];
  const client = reader({
    token: async (symbol) => {
      symbols.push(symbol);
      return detail({ tradable: false, price: null, ...held });
    },
  });
  const { result, requests } = await run(client, [
    [call('call_0', 'getToken', { symbol: 'DEMO' }), call('call_1', 'getToken', { symbol: '../account' })],
    [{ type: 'text', text: 'DEMO is on hold.' }],
  ]);

  expect(result.text).toBe('DEMO is on hold.');
  expect(symbols).toEqual(['DEMO']);
  expect(requests[0]?.tools?.map((tool) => tool.name)).toEqual(['listTokens', 'getToken']);
  const outputs = Object.fromEntries(
    (requests[1]?.prompt ?? []).flatMap((message) =>
      message.role === 'tool'
        ? message.content.flatMap((part) =>
            part.type === 'tool-result' && part.output.type === 'json' ? [[part.toolCallId, part.output.value]] : [],
          )
        : [],
    ),
  );
  expect(outputs.call_0).toMatchObject({
    ok: true,
    token: { symbol: 'DEMO', tradable: false, price: null, holdCode: 'no_reference' },
  });
  expect(outputs.call_1).toMatchObject({
    error: true,
    message: expect.stringContaining('Tool input validation failed for getToken'),
  });
});
