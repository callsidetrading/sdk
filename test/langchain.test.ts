import { describe, expect, test } from 'bun:test';
import { AIMessageChunk, ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { FakeStreamingChatModel } from '@langchain/core/utils/testing';
import { callsideTools as aiTools } from '../src/ai.js';
import { type CallsideReader, callsideTools } from '../src/langchain.js';

type Listing = Awaited<ReturnType<CallsideReader['tokens']>>;
type Detail = Awaited<ReturnType<CallsideReader['token']>>;

const session = 'regular';
const now = () => Date.parse('2026-01-05T15:01:30.900Z');

const market: Listing['market'] = {
  at: '2026-01-05T15:01:30.000Z',
  session,
  holiday: false,
  next: { session, at: '2026-01-06T14:30:00.000Z' },
  explorer: null,
};

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  symbol: 'DEMO',
  name: 'Demo Company',
  address: '0x0000000000000000000000000000000000000001',
  logoUrl: null,
  tradable: true,
  price: 100,
  change24h: 0.01,
  hold: null,
  multiplier: 1,
  roundTheClock: false,
  isin: null,
  session,
  reference: {
    price: 100,
    source: 'chainlink',
    chainlink: 100,
    chainlinkAt: '2026-01-05T15:00:00.000Z',
    robinhood: 101,
    pools: 99,
    bandBps: 100,
  },
  issuer: { paused: false, oraclePaused: false },
  nextMultiplier: null,
  pools: [],
  corporateActions: [],
  ...overrides,
});

const reader = (overrides: Partial<CallsideReader> = {}): CallsideReader => ({
  tokens: async () => ({ market, tokens: [detail()] }),
  token: async () => detail(),
  ...overrides,
});

const held = { hold: { code: 'no_reference', message: 'freeform hold text' } };

const named = (client: CallsideReader) => {
  const [listTokens, getToken] = callsideTools(client, { now });
  if (listTokens?.name !== 'listTokens' || getToken?.name !== 'getToken') throw new Error('unexpected tool order');
  return { listTokens, getToken };
};

describe('matches the AI SDK adapter', () => {
  test('offers the same two read tools with the same descriptions and schemas', () => {
    const tools = callsideTools(reader());
    const twins = aiTools(reader());
    expect(tools.map((tool) => tool.name)).toEqual(['listTokens', 'getToken']);
    for (const tool of tools) {
      const twin = twins[tool.name as keyof typeof twins];
      expect<unknown>(tool.description).toBe(twin.description);
      expect<unknown>(tool.schema).toBe(twin.inputSchema);
    }
  });

  test('describes a strict input to the model', () => {
    const { getToken } = named(reader());
    expect(convertToOpenAITool(getToken)).toMatchObject({
      type: 'function',
      function: {
        name: 'getToken',
        parameters: {
          type: 'object',
          required: ['symbol'],
          additionalProperties: false,
          properties: { symbol: { type: 'string', pattern: expect.any(String) } },
        },
      },
    });
  });
});

describe('inputs', () => {
  test.each(['AAPL', 'BRK.B', 'BF-B'])('accepts symbol %s', async (symbol) => {
    const symbols: string[] = [];
    const { getToken } = named(
      reader({
        token: async (value) => {
          symbols.push(value);
          return detail({ symbol });
        },
      }),
    );
    expect(await getToken.invoke({ symbol })).toMatchObject({ ok: true, token: { symbol } });
    expect(symbols).toEqual([symbol]);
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
    let reads = 0;
    const { getToken } = named(
      reader({
        token: async () => {
          reads += 1;
          return detail();
        },
      }),
    );
    await expect(getToken.invoke({ symbol })).rejects.toBeInstanceOf(ToolInputParsingException);
    expect(reads).toBe(0);
  });

  test('rejects missing symbols, unknown keys and out-of-range limits', async () => {
    const { listTokens, getToken } = named(reader());
    const rejects = (call: Promise<unknown>) => expect(call).rejects.toBeInstanceOf(ToolInputParsingException);
    await rejects(getToken.invoke({}));
    await rejects(getToken.invoke({ symbol: 'AAPL', key: 'x' }));
    await rejects(listTokens.invoke({ url: 'x' }));
    await rejects(listTokens.invoke({ query: 'https://example.com' }));
    for (const limit of [0, 1.5, 51]) await rejects(listTokens.invoke({ limit }));
  });
});

describe('results', () => {
  test('listTokens passes the filter through and reports truncation', async () => {
    const filters: unknown[] = [];
    const { listTokens } = named(
      reader({
        tokens: async (filter) => {
          filters.push(filter);
          return { market, tokens: [detail(), detail({ symbol: 'NEXT' })] };
        },
      }),
    );
    expect(await listTokens.invoke({ query: 'demo', includeUntradable: true, limit: 1 })).toEqual({
      ok: true,
      market: { at: market.at, session, holiday: false, next: market.next },
      tokens: [
        {
          symbol: 'DEMO',
          name: 'Demo Company',
          tradable: true,
          price: 100,
          change24h: 0.01,
          holdCode: null,
          roundTheClock: false,
        },
      ],
      total: 2,
      truncated: true,
    });
    expect(filters).toEqual([{ query: 'demo', all: true }]);
  });

  test('a tool call returns a ToolMessage with the JSON result and the call id', async () => {
    const { getToken } = named(reader({ token: async () => detail({ price: null, ...held }) }));
    const message = await getToken.invoke({
      id: 'call_1',
      name: 'getToken',
      args: { symbol: 'DEMO' },
      type: 'tool_call',
    });
    expect(message).toBeInstanceOf(ToolMessage);
    expect(message).toMatchObject({ tool_call_id: 'call_1', name: 'getToken', status: 'success' });
    expect(typeof message.content).toBe('string');
    expect(JSON.parse(message.content as string)).toMatchObject({
      ok: true,
      token: { symbol: 'DEMO', price: null, holdCode: 'no_reference', reference: { chainlinkAgeSeconds: 90 } },
      checkedAt: '2026-01-05T15:01:30.900Z',
    });
    expect(message.content).not.toContain('freeform hold text');
  });

  test('replaces upstream errors with fixed text', async () => {
    const fail = async (): Promise<never> => {
      throw new Error('private upstream text');
    };
    const { listTokens, getToken } = named(reader({ tokens: fail, token: fail }));
    const expected = {
      ok: false,
      error: { code: 'read_failed', message: 'Callside data could not be read.' },
    } as const;
    expect(await listTokens.invoke({})).toEqual(expected);
    expect(await getToken.invoke({ symbol: 'DEMO' })).toEqual(expected);
  });
});

test('a bound model reads a held token without sending invalid inputs to the client', async () => {
  const calls: string[] = [];
  const tools = callsideTools(
    reader({
      token: async (symbol) => {
        calls.push(symbol);
        return detail({ tradable: false, price: null, ...held });
      },
    }),
    { now },
  );
  const model = new FakeStreamingChatModel({
    chunks: [
      new AIMessageChunk({
        content: '',
        tool_calls: ['DEMO', '../account'].map((symbol, index) => ({
          id: String(index),
          name: 'getToken',
          args: { symbol },
          type: 'tool_call' as const,
        })),
      }),
    ],
  });
  const reply = await model.bindTools(tools).invoke('Check the market for DEMO');
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const results = await Promise.allSettled((reply.tool_calls ?? []).map((call) => byName[call.name]?.invoke(call)));

  expect(calls).toEqual(['DEMO']);
  expect(results[1]).toMatchObject({ status: 'rejected', reason: expect.any(ToolInputParsingException) });
  const [first] = results;
  if (first?.status !== 'fulfilled' || !(first.value instanceof ToolMessage)) throw new Error('expected a ToolMessage');
  expect(first.value.tool_call_id).toBe('0');
  expect(JSON.parse(first.value.content as string)).toMatchObject({
    ok: true,
    token: { symbol: 'DEMO', tradable: false, price: null, holdCode: 'no_reference' },
  });
});
