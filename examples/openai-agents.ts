import { Agent, Runner } from '@openai/agents';
import { assistantMessage, functionCall, ScriptedModel } from '@openai/agents/testing';
import { type CallsideReader, callsideTools } from '../src/openai-agents.js';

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

// ScriptedModel stands in for a real model. It makes the tool calls a strict model would make, then answers.
const model = new ScriptedModel([
  [
    functionCall('listTokens', { query: null, includeUntradable: null, limit: 5 }, { callId: 'offline-list' }),
    functionCall('getToken', { symbol: 'DEMO' }, { callId: 'offline-token' }),
  ],
  [assistantMessage('DEMO is 100 USD per share, from a Chainlink price 30 seconds old.')],
]);

const agent = new Agent({
  name: 'Market reader',
  instructions: 'Answer questions about Callside markets using the tools.',
  model,
  tools: callsideTools(client, { now: () => Date.parse('2026-01-05T15:00:30.000Z') }),
});

const result = await new Runner({ tracingDisabled: true }).run(agent, 'What is DEMO trading at?');

for (const item of result.newItems) {
  if (item.type === 'tool_call_output_item') console.log(item.output);
}
console.log(result.finalOutput);
