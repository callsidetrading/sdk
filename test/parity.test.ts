import { describe, expect, test } from 'bun:test';
import { ToolInputParsingException } from '@langchain/core/tools';
import { RunContext } from '@openai/agents';
import { asSchema } from 'ai';
import { callsideTools as aiTools } from '../src/ai.js';
import { callsideTools as langchainTools } from '../src/langchain.js';
import { callsideTools as agentsTools } from '../src/openai-agents.js';
import { type CallsideReader, marketTools } from '../src/tools.js';
import { countingReader, detail, held, market, now, reader } from './fixtures.js';

type Name = 'listTokens' | 'getToken';
type Call = (name: Name, input: object) => Promise<unknown>;

const accepts = async (schema: Parameters<typeof asSchema>[0], value: unknown) =>
  (await asSchema(schema).validate?.(value))?.success === true;

const adapters = (client: CallsideReader) => {
  const ai = aiTools(client, { now });
  const langchain = Object.fromEntries(langchainTools(client, { now }).map((tool) => [tool.name, tool]));
  const agents = Object.fromEntries(agentsTools(client, { now }).map((tool) => [tool.name, tool]));
  const options = { toolCallId: 'parity', messages: [], context: {} };
  const call: Record<'ai' | 'langchain' | 'agents', Call> = {
    ai: async (name, input) => ai[name].execute!(input as never, options),
    langchain: (name, input) => langchain[name]!.invoke(input),
    agents: (name, input) => agents[name]!.invoke(new RunContext(), JSON.stringify(input)),
  };
  return { ...call, aiAccepts: (name: Name, input: object) => accepts(ai[name].inputSchema, input) };
};

describe('definitions', () => {
  const shared = marketTools(reader());
  const ai = aiTools(reader());
  const langchain = langchainTools(reader());
  const agents = agentsTools(reader());

  test('every adapter offers the same two read tools, in order, with the same descriptions', () => {
    const expected = Object.entries(shared).map(([name, tool]) => [name, tool.description]);
    expect(Object.entries(ai).map(([name, tool]) => [name, tool.description])).toEqual(expected);
    expect(langchain.map((tool) => [tool.name, tool.description])).toEqual(expected);
    expect(agents.map((tool) => [tool.name, tool.description])).toEqual(expected);
  });

  test('the AI SDK and LangChain tools hold the shared schema objects', () => {
    for (const tool of langchain) {
      const name = tool.name as Name;
      expect<unknown>(tool.schema).toBe(shared[name].inputSchema);
      expect<unknown>(ai[name].inputSchema).toBe(shared[name].inputSchema);
    }
  });

  test('the OpenAI Agents tools show the model the shared fields and descriptions', () => {
    const descriptions = (fields: Record<string, { description?: string | undefined }>) =>
      Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.description]));
    for (const tool of agents) {
      expect(descriptions(tool.parameters.properties)).toEqual(
        descriptions(shared[tool.name as Name].inputSchema.shape),
      );
      expect(tool.parameters.additionalProperties).toBe(false);
    }
  });
});

describe('behaviour', () => {
  test.each<[Name, object]>([
    ['listTokens', {}],
    ['listTokens', { query: 'demo', includeUntradable: true, limit: 1 }],
    ['getToken', { symbol: 'DEMO' }],
  ])('%s returns the same result from every adapter for %j', async (name, input) => {
    const client = reader({
      tokens: async () => ({ market, tokens: [detail(), detail({ symbol: 'NEXT', ...held })] }),
      token: async () => detail({ price: null, tradable: false, ...held }),
    });
    const call = adapters(client);
    const expected = await call.ai(name, input);
    expect(expected).toMatchObject({ ok: true });
    expect(await call.langchain(name, input)).toEqual(expected);
    expect(await call.agents(name, input)).toEqual(expected);
  });

  test.each<[Name, object]>([
    ['getToken', {}],
    ['getToken', { symbol: '../account' }],
    ['getToken', { symbol: 'AAPL', key: 'x' }],
    ['listTokens', { url: 'x' }],
    ['listTokens', { query: 'https://example.com' }],
    ['listTokens', { limit: 0 }],
    ['listTokens', { limit: 1.5 }],
    ['listTokens', { limit: 51 }],
  ])('%s input %j is refused by every adapter before Callside is read', async (name, input) => {
    const { client, reads } = countingReader();
    const call = adapters(client);
    expect(await call.aiAccepts(name, input)).toBe(false);
    await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
    expect(await call.agents(name, input)).toBe('An error occurred while running the tool.');
    expect(reads).toEqual([]);
  });
});
