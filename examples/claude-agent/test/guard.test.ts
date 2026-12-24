import { afterEach, describe, expect, test } from 'bun:test';
import { Callside } from '../../../src/index.ts';
import { type FixtureOptions, PAPER_KEY, recorded, serveFixtures } from '../fixtures.ts';
import {
  CALLS_PER_MINUTE,
  type Limits,
  limitsFrom,
  MARKET_ORIGIN,
  marketUrl,
  PAPER_ORIGIN,
  PaperDesk,
  paperUrl,
} from '../guard.ts';

const port = Number(process.env.FIXTURE_PORT ?? 0);
const base: Limits = { maxOrderUsd: 500, maxDayUsd: 1000, symbols: ['NVDA'], dryRun: true };
const buy = (percent: number, symbol = 'NVDA') => ({ symbol, side: 'buy', percent });
let stop: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function desk(limits: Partial<Limits> = {}, fixture: FixtureOptions = {}, now?: () => number) {
  const f = await serveFixtures({ port, ...fixture });
  stop = f.stop;
  const client = new Callside({ url: f.market });
  const market = { tokens: client.tokens, token: client.token };
  const d = new PaperDesk({ paper: { url: f.paper, key: PAPER_KEY }, market, limits: { ...base, ...limits }, now });
  const paperCalls = () => f.requests.filter((r) => r.startsWith('POST'));
  return { desk: d, f, paperCalls };
}

describe('addresses', () => {
  test('refuses the trading API and every address but the paper service', () => {
    for (const url of [
      MARKET_ORIGIN,
      'https://api.callsidetrading.com',
      'https://paper.callsidetrading.com.example.com',
      'http://paper.callsidetrading.com',
      'https://paper.callsidetrading.com/v1',
      'https://user:pass@paper.callsidetrading.com',
      'https://example.com',
      'http://192.168.1.2:8080',
      'http://localhost:8080/v1/intents',
      '',
    ])
      expect(() => paperUrl(url)).toThrow('The paper service URL must be https://paper.callsidetrading.com');
    expect(paperUrl(PAPER_ORIGIN)).toBe(PAPER_ORIGIN);
    expect(paperUrl(`${PAPER_ORIGIN}/`)).toBe(PAPER_ORIGIN);
    expect(paperUrl('http://127.0.0.1:8610')).toBe('http://127.0.0.1:8610');
  });

  test('cannot build a desk that points at the trading API', () => {
    const market = { tokens: async () => Promise.reject(), token: async () => Promise.reject() };
    for (const url of [MARKET_ORIGIN, 'https://callsidetrading.com/v1/intents'])
      expect(() => new PaperDesk({ paper: { url, key: PAPER_KEY }, market, limits: base })).toThrow('paper');
  });

  test('reads market data only from the public API', () => {
    expect(marketUrl(MARKET_ORIGIN)).toBe(MARKET_ORIGIN);
    for (const url of [PAPER_ORIGIN, 'https://example.com', 'http://callsidetrading.com'])
      expect(() => marketUrl(url)).toThrow('The market data URL');
  });

  test('refuses a key that is not a paper key', () => {
    const market = { tokens: async () => Promise.reject(), token: async () => Promise.reject() };
    expect(() => new PaperDesk({ paper: { url: PAPER_ORIGIN, key: 'cs_key_live' }, market, limits: base })).toThrow(
      'paper key',
    );
  });
});

describe('limits from the environment', () => {
  test('start in a dry run at $500 a decision and $1,000 a day, on NVDA only', () => {
    expect(limitsFrom({})).toEqual(base);
  });

  test('submit only when the operator says exactly yes', () => {
    for (const value of ['1', 'true', 'YES', ''])
      expect(limitsFrom({ CALLSIDE_PAPER_SUBMIT: value }).dryRun).toBe(true);
    expect(limitsFrom({ CALLSIDE_PAPER_SUBMIT: 'yes' }).dryRun).toBe(false);
  });

  test('refuse limits that are not positive amounts or symbols', () => {
    for (const env of [
      { CALLSIDE_MAX_ORDER_USD: '-1' },
      { CALLSIDE_MAX_DAY_USD: 'lots' },
      { CALLSIDE_MAX_ORDER_USD: 'Infinity' },
      { CALLSIDE_SYMBOLS: 'nvda' },
      { CALLSIDE_SYMBOLS: '' },
    ])
      expect(() => limitsFrom(env)).toThrow();
    expect(limitsFrom({ CALLSIDE_MAX_ORDER_USD: '250', CALLSIDE_SYMBOLS: 'NVDA, SPY' })).toMatchObject({
      maxOrderUsd: 250,
      symbols: ['NVDA', 'SPY'],
    });
  });

  test('cannot be changed once the desk has them', async () => {
    const { desk: d } = await desk();
    expect(() => {
      (d.limits as { maxOrderUsd: number }).maxOrderUsd = 1e6;
    }).toThrow();
    expect(() => (d.limits.symbols as string[]).push('TSLA')).toThrow();
  });
});

describe('sizing', () => {
  test('uses the starting $10,000 until the roster is fixed', async () => {
    const { desk: d } = await desk();
    expect(await d.quote(buy(4))).toMatchObject({
      ok: true,
      season: 'builders-2027-01',
      entrant: 'offline-agent',
      equityUsd: 10_000,
      notionalUsd: 400,
      leftTodayUsd: 1000,
      dryRun: true,
    });
  });

  test("reads the entry's balance from the competition report once it runs", async () => {
    const season = await recorded.season();
    const report = (strategy: object) => ({
      records: [{ id: `${season.id}.offline-agent`, strategy: { budget: 10_000, ...strategy } }],
    });
    for (const [strategy, result] of [
      [
        { balance: 12_000, fills: 3 },
        { notionalUsd: 480, equityUsd: 12_000 },
      ],
      [
        { balance: null, fills: 0 },
        { notionalUsd: 400, equityUsd: 10_000 },
      ],
      [
        { balance: null, fills: 2 },
        { ok: false, error: { code: 'unchecked' } },
      ],
    ] as const) {
      const { desk: d, f } = await desk({}, { records: report(strategy) });
      expect(await d.quote(buy(4))).toMatchObject(result);
      await f.stop();
    }
    const { desk: other } = await desk({}, { records: { records: [] } });
    expect(await other.quote(buy(4))).toMatchObject({ ok: false, error: { code: 'unchecked' } });
  });

  test('counts a sale at that share of the whole account, the most it could be', async () => {
    const { desk: d } = await desk();
    expect(await d.quote({ symbol: 'NVDA', side: 'sell', percent: 5 })).toMatchObject({ notionalUsd: 500 });
    expect(await d.quote({ symbol: 'NVDA', side: 'sell', percent: 5.01 })).toMatchObject({
      ok: false,
      error: { code: 'over_order_limit' },
    });
  });

  test('refuses malformed decisions before any request', async () => {
    const { desk: d, f } = await desk();
    for (const input of [
      buy(4.001),
      buy(0),
      buy(-1),
      buy(101),
      { symbol: 'NVDA', side: 'hold', percent: 5 },
      { symbol: 'NVDA', side: 'short', percent: 5 },
      { symbol: '../v1/intents', side: 'buy', percent: 1 },
      { ...buy(4), dryRun: false },
      { ...buy(4), maxOrderUsd: 1e6 },
      { side: 'buy', percent: 4 },
      null,
      'buy NVDA',
    ])
      expect(await d.submit(input)).toMatchObject({ ok: false, error: { code: 'bad_input' } });
    expect(f.requests).toEqual([]);
  });
});

describe('limits the model cannot pass', () => {
  test('a decision over the limit per order is refused and never sent', async () => {
    const { desk: d, f, paperCalls } = await desk({ dryRun: false });
    expect(await d.submit(buy(6))).toEqual({
      ok: false,
      error: { code: 'over_order_limit', message: '6% is about $600, over the $500 limit per decision.' },
    });
    expect(paperCalls()).toEqual([`POST /v1/check {"side":"hold","percent":0}`]);
    expect(f.submitted()).toEqual([]);
  });

  test('decisions stop at the limit per day', async () => {
    const { desk: d, f } = await desk({ dryRun: false });
    expect(await d.submit(buy(4))).toMatchObject({ ok: true, recorded: true, leftTodayUsd: 600 });
    expect(await d.submit(buy(4))).toMatchObject({ ok: true, recorded: true, leftTodayUsd: 200 });
    expect(await d.submit(buy(4))).toMatchObject({ ok: false, error: { code: 'over_day_limit' } });
    expect(await d.quote(buy(2))).toMatchObject({ ok: true, leftTodayUsd: 200 });
    expect(f.submitted()).toHaveLength(2);
  });

  test('the allowance starts again on the next UTC day', async () => {
    let now = Date.parse('2027-01-04T15:30:00Z');
    const { desk: d } = await desk({ maxDayUsd: 400 }, {}, () => now);
    expect(await d.submit(buy(4))).toMatchObject({ ok: true, day: '2027-01-04' });
    expect(await d.submit(buy(1))).toMatchObject({ ok: false, error: { code: 'over_day_limit' } });
    now += 86_400_000;
    expect(await d.submit(buy(4))).toMatchObject({ ok: true, day: '2027-01-05' });
  });

  test('submissions at the same moment cannot share one allowance', async () => {
    const { desk: d, f } = await desk({ dryRun: false });
    const results = await Promise.all([d.submit(buy(4)), d.submit(buy(4)), d.submit(buy(4))]);
    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
    expect(f.submitted()).toHaveLength(2);
  });

  test('a symbol off the list is refused before anything is read', async () => {
    const { desk: d, f } = await desk();
    expect(await d.submit(buy(1, 'TSLA'))).toEqual({
      ok: false,
      error: { code: 'symbol_not_allowed', message: "TSLA is not on this agent's list: NVDA." },
    });
    expect(f.requests).toEqual([]);
  });

  test('a listed symbol that is not the entry is refused', async () => {
    const { desk: d, f } = await desk({ symbols: ['NVDA', 'SPY'] });
    expect(await d.check(buy(1, 'SPY'))).toMatchObject({ ok: false, error: { code: 'not_this_entry' } });
    expect(f.requests).toEqual(['GET /v1/season']);
  });

  test('a token on hold takes only a hold decision', async () => {
    const body = {
      ...(await recorded.token('NVDA')),
      tradable: false,
      hold: { code: 'no_reference', message: 'NVDA has no live price right now.' },
    };
    const { desk: d, f } = await desk({ dryRun: false }, { tokenReplies: { NVDA: { status: 200, body } } });
    for (const side of ['buy', 'sell'])
      expect(await d.submit({ symbol: 'NVDA', side, percent: 1 })).toEqual({
        ok: false,
        error: { code: 'on_hold', message: 'NVDA is on hold (no_reference). Only a hold decision is allowed.' },
      });
    expect(f.submitted()).toEqual([]);
    expect(await d.submit({ symbol: 'NVDA', side: 'hold', percent: 0 })).toMatchObject({ ok: true, recorded: true });
    expect(f.submitted()).toEqual(['POST /v1/decisions {"side":"hold","percent":0}']);
  });

  test('an unreadable market response blocks a decision', async () => {
    const { desk: d, f } = await desk({}, { tokenReplies: { NVDA: { status: 404, body: await recorded.unknown() } } });
    expect(await d.check(buy(1))).toMatchObject({ ok: false, error: { code: 'unchecked' } });
    expect(f.requests.filter((r) => r.includes('"buy"'))).toEqual([]);
  });

  test.each([
    ['wrong symbol', { symbol: 'SPY' }],
    ['missing hold', { hold: undefined }],
    ['invalid hold', { hold: false }],
    ['missing tradable flag', { tradable: undefined }],
    ['invalid tradable flag', { tradable: 'true' }],
    ['unavailable token', { tradable: false }],
  ] as const)('blocks buys and sales on an otherwise successful market response with %s', async (_, patch) => {
    const body = { ...(await recorded.token('NVDA')), ...patch };
    const { desk: d, paperCalls } = await desk({ dryRun: false }, { tokenReplies: { NVDA: { status: 200, body } } });
    for (const side of ['buy', 'sell'])
      expect(await d.submit({ symbol: 'NVDA', side, percent: 1 })).toMatchObject({
        ok: false,
        error: { code: 'unchecked' },
      });
    expect(paperCalls()).toEqual(['POST /v1/check {"side":"hold","percent":0}']);
  });

  test('a buy above the competition rule of 10% is refused, whatever the limits', async () => {
    const { desk: d } = await desk({ maxOrderUsd: 50_000, maxDayUsd: 50_000 });
    expect(await d.quote(buy(10))).toMatchObject({ ok: true, notionalUsd: 1000 });
    expect(await d.submit(buy(10.01))).toMatchObject({ ok: false, error: { code: 'over_entry_rule' } });
    expect(await d.quote({ symbol: 'NVDA', side: 'sell', percent: 100 })).toMatchObject({ ok: true });
  });
});

describe('dry run', () => {
  test('is the default: the paper service checks the decision and records nothing', async () => {
    const { desk: d, f, paperCalls } = await desk();
    const result = await d.submit(buy(4));
    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      recorded: false,
      check: { accepted: false, valid: true },
      leftTodayUsd: 600,
    });
    expect(paperCalls()).toEqual([
      'POST /v1/check {"side":"hold","percent":0}',
      'POST /v1/check {"side":"buy","percent":4}',
    ]);
    expect(f.submitted()).toEqual([]);
  });
});

describe('rate limits', () => {
  test(`sends at most ${CALLS_PER_MINUTE} checks and submissions combined per minute`, async () => {
    let now = Date.parse('2027-01-04T15:30:00Z');
    const { desk: d, paperCalls } = await desk({}, {}, () => now);
    for (let i = 1; i < CALLS_PER_MINUTE; i++) expect(await d.check(buy(1))).toMatchObject({ ok: true });
    expect(await d.check(buy(1))).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    expect(paperCalls()).toHaveLength(CALLS_PER_MINUTE);
    now += 60_000;
    expect(await d.check(buy(1))).toMatchObject({ ok: true });
  });

  test('a 429 on a dry-run check releases the reservation', async () => {
    const { desk: d, paperCalls } = await desk({}, { paperStatus: { path: '/v1/check', status: 429 } });
    expect(await d.submit(buy(4))).toMatchObject({
      ok: false,
      error: { code: 'rate_limited', message: expect.stringContaining('HTTP 429 on a paper check') },
    });
    expect(await d.quote(buy(1))).toMatchObject({ ok: true, leftTodayUsd: 1000 });
    expect(paperCalls()).toEqual([
      'POST /v1/check {"side":"hold","percent":0}',
      'POST /v1/check {"side":"buy","percent":4}',
    ]);
  });

  test('a 429 on submission keeps the reservation and prompts a round check', async () => {
    const { desk: d, f } = await desk({ dryRun: false }, { paperStatus: { path: '/v1/decisions', status: 429 } });
    expect(await d.submit(buy(4))).toMatchObject({
      ok: false,
      error: { code: 'paper_refused', message: expect.stringContaining('Check the round before retrying') },
    });
    expect(await d.quote(buy(1))).toMatchObject({ ok: true, leftTodayUsd: 600 });
    expect(f.submitted()).toEqual(['POST /v1/decisions {"side":"buy","percent":4}']);
  });
});

describe('failed submissions', () => {
  test.each([
    [503, 600],
    [409, 1000],
    [400, 1000],
  ] as const)('a submission returning HTTP %i leaves $%i available', async (status, left) => {
    const { desk: d } = await desk({ dryRun: false }, { paperStatus: { path: '/v1/decisions', status } });
    expect(await d.submit(buy(4))).toMatchObject({ ok: false, error: { code: 'paper_refused' } });
    expect(await d.quote(buy(1))).toMatchObject({ ok: true, leftTodayUsd: left });
  });
});
