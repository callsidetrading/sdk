import { describe, expect, test } from 'bun:test';
import { asSchema, generateText } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { type CallsideReader, callsideTools } from '../src/ai.js';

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

const options = { toolCallId: 'test', messages: [], context: {} };
const accepts = async (schema: Parameters<typeof asSchema>[0], value: unknown) =>
  (await asSchema(schema).validate?.(value))?.success === true;

describe('inputs', () => {
  const tools = callsideTools(reader(), { now });

  test('exposes only the two read tools', () => {
    expect(Object.keys(tools).sort()).toEqual(['getToken', 'listTokens']);
  });

  test.each(['AAPL', 'BRK.B', 'BF-B'])('accepts symbol %s', async (symbol) => {
    expect(await accepts(tools.getToken.inputSchema, { symbol })).toBe(true);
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
  ])('rejects malformed symbol %j', async (symbol) => {
    expect(await accepts(tools.getToken.inputSchema, { symbol })).toBe(false);
  });

  test('rejects missing symbols and unknown keys', async () => {
    expect(await accepts(tools.getToken.inputSchema, {})).toBe(false);
    expect(await accepts(tools.getToken.inputSchema, { symbol: 'AAPL', key: 'x' })).toBe(false);
    expect(await accepts(tools.listTokens.inputSchema, { url: 'x' })).toBe(false);
  });

  test('bounds the listing input', async () => {
    const schema = tools.listTokens.inputSchema;
    expect(await accepts(schema, {})).toBe(true);
    expect(await accepts(schema, { query: 'Demo Company', limit: 50 })).toBe(true);
    expect(await accepts(schema, { query: 'https://example.com' })).toBe(false);
    for (const limit of [0, 1.5, 51]) expect(await accepts(schema, { limit })).toBe(false);
  });
});

describe('listTokens', () => {
  test('passes the filter through and reports truncation', async () => {
    const filters: unknown[] = [];
    const tools = callsideTools(
      reader({
        tokens: async (filter) => {
          filters.push(filter);
          return { market, tokens: [detail(), detail({ symbol: 'NEXT' })] };
        },
      }),
    );
    const result = await tools.listTokens.execute!(
      {
        query: 'demo',
        includeUntradable: true,
        limit: 1,
      },
      options,
    );
    expect(filters).toEqual([{ query: 'demo', all: true }]);
    expect(result).toEqual({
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
  });

  test('keeps tradable, null prices and hold codes as supplied', async () => {
    const held = {
      price: null,
      change24h: null,
      hold: { code: 'no_reference', message: 'freeform hold text' },
    };
    const tools = callsideTools(
      reader({
        tokens: async () => ({
          market,
          tokens: [detail(held), detail({ ...held, tradable: false })],
        }),
      }),
    );
    const result = await tools.listTokens.execute!({}, options);
    expect(result).toMatchObject({
      market: { session },
      tokens: [
        { tradable: true, price: null, change24h: null, holdCode: 'no_reference' },
        { tradable: false, price: null, change24h: null, holdCode: 'no_reference' },
      ],
      truncated: false,
    });
    expect(JSON.stringify(result)).not.toContain('freeform hold text');
  });
});

describe('getToken', () => {
  test('looks up the symbol and returns the Chainlink age', async () => {
    const symbols: string[] = [];
    const tools = callsideTools(
      reader({
        token: async (symbol) => {
          symbols.push(symbol);
          return detail();
        },
      }),
      { now },
    );
    const result = await tools.getToken.execute!({ symbol: 'DEMO' }, options);
    expect(symbols).toEqual(['DEMO']);
    expect(result).toMatchObject({
      ok: true,
      token: {
        symbol: 'DEMO',
        session,
        reference: {
          price: 100,
          source: 'chainlink',
          chainlinkAt: '2026-01-05T15:00:00.000Z',
          chainlinkAgeSeconds: 90,
        },
      },
      checkedAt: '2026-01-05T15:01:30.900Z',
    });
  });

  test.each([null, 'not a date', '2026-01-05T15:02:00.000Z'])(
    'reports an unknown age for timestamp %p',
    async (chainlinkAt) => {
      const token = detail({ reference: { ...detail().reference, chainlinkAt } });
      const tools = callsideTools(reader({ token: async () => token }), { now });
      expect(await tools.getToken.execute!({ symbol: 'DEMO' }, options)).toMatchObject({
        ok: true,
        token: { reference: { chainlinkAt, chainlinkAgeSeconds: null } },
      });
    },
  );

  test('keeps a hold with no reference price and leaves tradable alone', async () => {
    const token = detail({
      price: null,
      hold: { code: 'no_reference', message: 'freeform hold text' },
      reference: {
        price: null,
        source: null,
        chainlink: null,
        chainlinkAt: null,
        robinhood: null,
        pools: null,
        bandBps: 100,
      },
    });
    const tools = callsideTools(reader({ token: async () => token }), { now });
    const result = await tools.getToken.execute!({ symbol: 'DEMO' }, options);
    expect(result).toMatchObject({
      token: {
        tradable: true,
        price: null,
        session,
        holdCode: 'no_reference',
        reference: { price: null, source: null, chainlinkAgeSeconds: null },
      },
    });
    expect(JSON.stringify(result)).not.toContain('freeform hold text');
  });
});

test('replaces upstream errors with fixed text', async () => {
  const fail = async (): Promise<never> => {
    throw new Error('private upstream text');
  };
  const tools = callsideTools(reader({ tokens: fail, token: fail }), { now });
  const expected = {
    ok: false,
    error: { code: 'read_failed', message: 'Callside data could not be read.' },
  } as const;
  expect(await tools.listTokens.execute!({}, options)).toEqual(expected);
  expect(await tools.getToken.execute!({ symbol: 'DEMO' }, options)).toEqual(expected);
});

test('generateText reads a held token without sending invalid inputs to the client', async () => {
  const calls: string[] = [];
  const client = reader({
    token: async (symbol) => {
      calls.push(symbol);
      return detail({ tradable: false, price: null, hold: { code: 'no_reference', message: 'No price' } });
    },
  });
  const result = await generateText({
    tools: callsideTools(client, { now }),
    prompt: 'Check the market for DEMO',
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        content: ['DEMO', '../account'].map((symbol, index) => ({
          type: 'tool-call' as const,
          toolCallId: String(index),
          toolName: 'getToken',
          input: JSON.stringify({ symbol }),
        })),
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      }),
    }),
  });
  expect(calls).toEqual(['DEMO']);
  expect(result.toolResults).toHaveLength(1);
  expect(result.toolResults[0]?.output).toMatchObject({
    ok: true,
    token: { symbol: 'DEMO', tradable: false, price: null, holdCode: 'no_reference' },
  });
});
