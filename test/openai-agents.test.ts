import { describe, expect, test } from 'bun:test';
import { Agent, RunContext, Runner } from '@openai/agents';
import { assistantMessage, functionCall, ScriptedModel } from '@openai/agents/testing';
import { type CallsideReader, callsideTools } from '../src/openai-agents.js';
import { countingReader, detail, held, market, now, reader } from './fixtures.js';

const toolError = 'An error occurred while running the tool.';

const invoke = (tool: { invoke: (context: RunContext, input: string) => Promise<unknown> }, input: string | object) =>
  tool.invoke(new RunContext(), typeof input === 'string' ? input : JSON.stringify(input));

describe('schema', () => {
  const [listTokens, getToken] = callsideTools(reader());

  test('offers two strict function tools', () => {
    expect([listTokens, getToken].map(({ type, name, strict }) => ({ type, name, strict }))).toEqual([
      { type: 'function', name: 'listTokens', strict: true },
      { type: 'function', name: 'getToken', strict: true },
    ]);
  });

  test('requires a symbol pattern for getToken', () => {
    expect(getToken.parameters).toMatchObject({
      type: 'object',
      required: ['symbol'],
      additionalProperties: false,
      properties: { symbol: { type: 'string', pattern: expect.any(String) } },
    });
  });

  test('lists every listTokens field, as strict mode requires, and accepts null for each', () => {
    expect(listTokens.parameters).toMatchObject({
      type: 'object',
      required: ['query', 'includeUntradable', 'limit'],
      additionalProperties: false,
    });
    for (const field of Object.values(listTokens.parameters.properties)) {
      expect(field).toMatchObject({ anyOf: expect.arrayContaining([{ type: 'null' }]) });
    }
  });
});

describe('inputs', () => {
  test.each(['AAPL', 'BRK.B', 'BF-B'])('accepts symbol %s', async (symbol) => {
    const { client, reads } = countingReader();
    const [, getToken] = callsideTools(client, { now });
    expect(await invoke(getToken, { symbol })).toMatchObject({ ok: true, token: { symbol } });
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
    const [, getToken] = callsideTools(client);
    expect(await invoke(getToken, { symbol })).toBe(toolError);
    expect(reads).toEqual([]);
  });

  test('rejects arguments that are not JSON before reading', async () => {
    const { client, reads } = countingReader();
    const [listTokens, getToken] = callsideTools(client);
    expect(await invoke(getToken, '{"symbol":')).toBe(toolError);
    expect(await invoke(listTokens, 'limit=5')).toBe(toolError);
    expect(reads).toEqual([]);
  });

  test('treats null fields from a strict model as left out', async () => {
    const filters: unknown[] = [];
    const [listTokens] = callsideTools(
      reader({
        tokens: async (filter) => {
          filters.push(filter);
          return { market, tokens: Array.from({ length: 25 }, (_, index) => detail({ symbol: `T${index}` })) };
        },
      }),
    );
    const result = await invoke(listTokens, { query: null, includeUntradable: null, limit: null });
    expect(result).toMatchObject({ ok: true, total: 25, truncated: true });
    expect((result as { tokens: unknown[] }).tokens).toHaveLength(20);
    expect(filters).toEqual([{ query: undefined, all: undefined }]);
  });
});

describe('results', () => {
  test('getToken returns hold codes and the Chainlink age, never hold text', async () => {
    const [, getToken] = callsideTools(reader({ token: async () => detail({ price: null, ...held }) }), { now });
    const result = await invoke(getToken, { symbol: 'DEMO' });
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
    const [listTokens, getToken] = callsideTools(reader({ tokens: fail, token: fail }));
    const expected = {
      ok: false,
      error: { code: 'read_failed', message: 'Callside data could not be read.' },
    };
    expect(await invoke(listTokens, {})).toEqual(expected);
    expect(await invoke(getToken, { symbol: 'DEMO' })).toEqual(expected);
  });
});

test('an agent run reads a held token without sending invalid inputs to the client', async () => {
  const symbols: string[] = [];
  const client: CallsideReader = reader({
    token: async (symbol) => {
      symbols.push(symbol);
      return detail({ tradable: false, price: null, ...held });
    },
  });
  const model = new ScriptedModel([
    [
      functionCall('getToken', { symbol: 'DEMO' }, { callId: 'call_0' }),
      functionCall('getToken', { symbol: '../account' }, { callId: 'call_1' }),
    ],
    [assistantMessage('DEMO is on hold.')],
  ]);
  const agent = new Agent({ name: 'Market reader', model, tools: callsideTools(client, { now }) });

  const result = await new Runner({ tracingDisabled: true }).run(agent, 'Check the market for DEMO');

  expect(result.finalOutput).toBe('DEMO is on hold.');
  expect(symbols).toEqual(['DEMO']);
  expect(model.firstCall?.request.tools.map((tool) => tool.name)).toEqual(['listTokens', 'getToken']);
  const sent = model.lastCall?.request.input;
  if (!Array.isArray(sent)) throw new Error('expected the model to receive input items');
  const outputs = Object.fromEntries(
    sent.flatMap((item) =>
      item.type === 'function_call_result' && typeof item.output === 'object' && 'text' in item.output
        ? [[item.callId, item.output.text]]
        : [],
    ),
  );
  expect(outputs.call_1).toBe(toolError);
  expect(JSON.parse(outputs.call_0 ?? '')).toMatchObject({
    ok: true,
    token: { symbol: 'DEMO', tradable: false, price: null, holdCode: 'no_reference' },
  });
});
