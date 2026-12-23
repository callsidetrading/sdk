import { type CallsideReader, callsideTools } from '../src/langchain.js';

type Detail = Awaited<ReturnType<CallsideReader['token']>>;

const session = 'regular';

const token: Detail = {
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
    bandBps: 100,
  },
  issuer: { paused: false, oraclePaused: false },
  nextMultiplier: null,
  pools: [],
  corporateActions: [],
};

const client: CallsideReader = {
  tokens: async () => ({
    market: {
      at: '2026-01-05T15:00:30.000Z',
      session,
      holiday: false,
      next: { session, at: '2026-01-06T14:30:00.000Z' },
      explorer: null,
    },
    tokens: [token],
  }),
  token: async () => token,
};

const tools = callsideTools(client, {
  now: () => Date.parse('2026-01-05T15:00:30.000Z'),
});
const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

console.log(await byName.listTokens?.invoke({ limit: 5 }));

// An agent passes the model's tool call and gets back a ToolMessage for the next model turn.
const reply = await byName.getToken?.invoke({
  id: 'offline-example',
  name: 'getToken',
  args: { symbol: 'DEMO' },
  type: 'tool_call',
});
console.log(reply?.content);
