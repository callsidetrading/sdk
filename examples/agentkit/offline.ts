import type { CallsideReader } from '../../src/tools.ts';
import { callsideActionProvider } from './callside.ts';

type Detail = Awaited<ReturnType<CallsideReader['token']>>;

const session = 'regular';

const demo: Detail = {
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
    robinhood: null,
    pools: null,
    bandBps: 75,
  },
  issuer: { paused: false, oraclePaused: false },
  nextMultiplier: null,
  pools: [],
  corporateActions: [],
};

const held: Detail = {
  ...demo,
  symbol: 'HELD',
  name: 'Held Company',
  address: '0x0000000000000000000000000000000000000002',
  tradable: false,
  price: 40,
  hold: { code: 'no_reference', message: "HELD has no live price right now, so it can't be traded." },
};

// Fictional tokens and a fixed clock stand in for Callside, so nothing leaves the machine and no key is needed.
const client: CallsideReader = {
  tokens: async () => ({
    market: {
      at: '2026-01-05T15:00:30.000Z',
      session,
      holiday: false,
      next: { session: 'extended', at: '2026-01-05T21:00:00.000Z' },
      explorer: null,
    },
    tokens: [demo, held],
  }),
  token: async (symbol) => {
    const found = [demo, held].find((token) => token.symbol === symbol);
    if (!found) throw new Error(`no token ${symbol}`);
    return found;
  },
};

export const calls: [string, object][] = [
  ['CallsideActionProvider_list_tokens', { limit: 5 }],
  ['CallsideActionProvider_get_token', { symbol: 'DEMO' }],
  ['CallsideActionProvider_get_token', { symbol: '../account' }],
];

/** Each call, then the JSON the action answers with. */
export async function offline(): Promise<string[]> {
  const actions = callsideActionProvider(client, { now: () => Date.parse('2026-01-05T15:00:30.000Z') }).getActions();
  const lines: string[] = [];
  for (const [name, args] of calls) {
    const action = actions.find((each) => each.name === name);
    if (!action) throw new Error(`no action ${name}`);
    lines.push(`${name} ${JSON.stringify(args)}`, await action.invoke(args));
  }
  return lines;
}

if (import.meta.main) {
  for (const line of await offline()) console.log(line);
}
