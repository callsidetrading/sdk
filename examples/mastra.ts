import { Agent } from '@mastra/core/agent';
import { MockLanguageModelV4 } from 'ai/test';
import { type CallsideReader, callsideTools } from '../src/mastra.js';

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

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

// The AI SDK's mock model stands in for a real one. It makes two tool calls, then answers.
const model = new MockLanguageModelV4({
  doGenerate: [
    {
      content: [
        { type: 'tool-call', toolCallId: 'offline-list', toolName: 'listTokens', input: '{"limit":5}' },
        { type: 'tool-call', toolCallId: 'offline-token', toolName: 'getToken', input: '{"symbol":"DEMO"}' },
      ],
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
      warnings: [],
    },
    {
      content: [{ type: 'text', text: 'DEMO is 100 USD per share, from a Chainlink price 30 seconds old.' }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    },
  ],
});

const agent = new Agent({
  id: 'market-reader',
  name: 'Market reader',
  instructions: 'Answer questions about Callside markets using the tools.',
  model,
  tools: callsideTools(client, { now: () => Date.parse('2026-01-05T15:00:30.000Z') }),
});

const result = await agent.generate('What is DEMO trading at?');

for (const { payload } of result.toolResults) console.log(payload.result);
console.log(result.text);
