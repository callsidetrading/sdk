import { describe, expect, test } from 'bun:test';
import { ToolInputParsingException } from '@langchain/core/tools';
import { RunContext } from '@openai/agents';
import { asSchema } from 'ai';
import { z } from 'zod';
import { callsideTools as aiTools } from '../src/ai.js';
import { Callside } from '../src/index.js';
import { callsideTools as langchainTools } from '../src/langchain.js';
import { callsideTools as agentsTools } from '../src/openai-agents.js';
import { type CallsideReader, marketTools } from '../src/tools.js';
import { countingReader, detail, held, market, now, reader } from './fixtures.js';
import shared from './parity.json';

type Name = 'listTokens' | 'getToken';
type Call = (name: Name, input: object) => Promise<unknown>;

/** A client answering from parity.json, which python/tests/test_crewai.py holds the CrewAI tools to as well. */
const standIn = () => {
  const answers: Record<string, { status: number; body: unknown }> = shared.answers;
  const reads: string[] = [];
  const client = new Callside({
    url: 'https://callside.test',
    fetch: async (url) => {
      const { pathname, search } = new URL(url);
      reads.push(pathname + search);
      const answer = answers[pathname];
      return answer ? Response.json(answer.body, { status: answer.status }) : new Response(null, { status: 404 });
    },
  });
  return { client, reads };
};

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

  test.each(shared.refused.map(({ tool, input }): [Name, object] => [tool as Name, input]))(
    '%s input %j is refused by every adapter before Callside is read',
    async (name, input) => {
      const { client, reads } = countingReader();
      const call = adapters(client);
      expect(await call.aiAccepts(name, input)).toBe(false);
      await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
      expect(await call.agents(name, input)).toBe('An error occurred while running the tool.');
      expect(reads).toEqual([]);
    },
  );

  // Kept out of parity.json because the adapters differ. The OpenAI Agents SDK, like CrewAI, has the model send null
  // for each field it leaves out, and reads null as left out.
  test.each<[Name, object]>([
    ['listTokens', { limit: null }],
    ['listTokens', { query: null, includeUntradable: null, limit: null }],
  ])(
    '%s input %j is refused by the AI SDK and LangChain tools and read as left out by the Agents tools',
    async (name, input) => {
      const { client, reads } = countingReader();
      const call = adapters(client);
      expect(await call.aiAccepts(name, input)).toBe(false);
      await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
      expect(reads).toEqual([]);
      const leftOut = await call.agents(name, {});
      expect(leftOut).toMatchObject({ ok: true });
      expect(await call.agents(name, input)).toEqual(leftOut);
    },
  );
});

describe('answers shared with the Python tools', () => {
  test('are built from the shared fixtures', () => {
    const { answers } = shared;
    expect(Date.parse(shared.now)).toBe(now());
    expect(answers['/v1/tokens'].body).toEqual({ market, tokens: [detail(), detail({ symbol: 'NEXT', ...held })] });
    expect(answers['/v1/tokens/DEMO'].body).toEqual(detail({ price: null, tradable: false, ...held }));
    expect(answers['/v1/tokens/BRK.B'].body).toEqual(
      detail({ symbol: 'BRK.B', reference: { ...detail().reference, chainlinkAt: '2026-01-05T15:02:00.000Z' } }),
    );
  });

  test('name, describe and bound the inputs as the shared definitions do', () => {
    const definitions = Object.entries(marketTools(reader())).map(([name, tool]) => {
      const { properties, required = [], additionalProperties } = z.toJSONSchema(tool.inputSchema);
      return { name, description: tool.description, input: { properties, required, additionalProperties } };
    });
    expect(definitions).toEqual(shared.tools);
  });

  test.each(shared.cases.map((each): [Name, object, typeof each] => [each.tool as Name, each.input, each]))(
    '%s input %j gives the same JSON from every adapter',
    async (name, input, { reads, result }) => {
      for (const adapter of ['ai', 'langchain', 'agents'] as const) {
        const { client, reads: seen } = standIn();
        expect(JSON.stringify(await adapters(client)[adapter](name, input))).toBe(JSON.stringify(result));
        expect(seen).toEqual(reads);
      }
    },
  );
});
