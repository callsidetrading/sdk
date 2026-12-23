import type { CallsideReader } from '../src/tools.js';

type Listing = Awaited<ReturnType<CallsideReader['tokens']>>;
type Detail = Awaited<ReturnType<CallsideReader['token']>>;

const session = 'regular';

export const now = () => Date.parse('2026-01-05T15:01:30.900Z');

export const market: Listing['market'] = {
  at: '2026-01-05T15:01:30.000Z',
  session,
  holiday: false,
  next: { session, at: '2026-01-06T14:30:00.000Z' },
  explorer: null,
};

export const detail = (overrides: Partial<Detail> = {}): Detail => ({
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

export const reader = (overrides: Partial<CallsideReader> = {}): CallsideReader => ({
  tokens: async () => ({ market, tokens: [detail()] }),
  token: async () => detail(),
  ...overrides,
});

export const held = { hold: { code: 'no_reference', message: 'freeform hold text' } };

/** A reader that counts every call, for checking that rejected input never reaches Callside. */
export const countingReader = () => {
  const reads: string[] = [];
  const client = reader({
    tokens: async (filter) => {
      reads.push(`tokens ${JSON.stringify(filter)}`);
      return { market, tokens: [detail()] };
    },
    token: async (symbol) => {
      reads.push(`token ${symbol}`);
      return detail({ symbol });
    },
  });
  return { client, reads };
};
