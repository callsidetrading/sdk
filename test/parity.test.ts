import { describe, expect, test } from 'bun:test';
import { ToolInputParsingException } from '@langchain/core/tools';
import { Agent } from '@mastra/core/agent';
import { isValidationError } from '@mastra/core/tools';
import { RunContext } from '@openai/agents';
import { asSchema } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { callsideTools as aiTools } from '../src/ai.js';
import { Callside } from '../src/index.js';
import { callsideTools as langchainTools } from '../src/langchain.js';
import { callsideTools as mastraTools } from '../src/mastra.js';
import { callsideTools as agentsTools } from '../src/openai-agents.js';
import { type CallsideReader, marketTools } from '../src/tools.js';
import { countingReader, detail, held, market, now, reader } from './fixtures.js';
import shared from './parity.json';

type Name = 'listTokens' | 'getToken';
type Call = (name: Name, input: unknown) => Promise<unknown>;

/** A client answering from parity.json, which python/tests holds the CrewAI, ADK and LlamaIndex tools to as well. */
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
  const mastra: Record<Name, { execute?: (input: never) => Promise<unknown> }> = mastraTools(client, { now });
  const options = { toolCallId: 'parity', messages: [], context: {} };
  const call: Record<'ai' | 'langchain' | 'agents' | 'mastra', Call> = {
    ai: async (name, input) => ai[name].execute!(input as never, options),
    langchain: (name, input) => langchain[name]!.invoke(input as never),
    agents: (name, input) => agents[name]!.invoke(new RunContext(), JSON.stringify(input)),
    mastra: async (name, input) => mastra[name].execute!(input as never),
  };
  return { ...call, aiAccepts: (name: Name, input: unknown) => accepts(ai[name].inputSchema, input) };
};

describe('definitions', () => {
  const shared = marketTools(reader());
  const ai = aiTools(reader());
  const langchain = langchainTools(reader());
  const agents = agentsTools(reader());
  const mastra = mastraTools(reader());

  test('every adapter offers the same two read tools, in order, with the same descriptions', () => {
    const expected = Object.entries(shared).map(([name, tool]) => [name, tool.description]);
    expect(Object.entries(ai).map(([name, tool]) => [name, tool.description])).toEqual(expected);
    expect(langchain.map((tool) => [tool.name, tool.description])).toEqual(expected);
    expect(agents.map((tool) => [tool.name, tool.description])).toEqual(expected);
    expect(Object.values(mastra).map((tool) => [tool.id, tool.description])).toEqual(expected);
  });

  test('the AI SDK, LangChain and Mastra tools hold the shared schema objects', () => {
    for (const tool of langchain) {
      const name = tool.name as Name;
      expect<unknown>(tool.schema).toBe(shared[name].inputSchema);
      expect<unknown>(ai[name].inputSchema).toBe(shared[name].inputSchema);
      expect<unknown>(mastra[name].inputSchema).toBe(shared[name].inputSchema);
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
    expect(await call.mastra(name, input)).toEqual(expected);
  });

  test.each(shared.refused.map(({ tool, input }): [Name, object] => [tool as Name, input]))(
    '%s input %j is refused by every adapter before Callside is read',
    async (name, input) => {
      const { client, reads } = countingReader();
      const call = adapters(client);
      expect(await call.aiAccepts(name, input)).toBe(false);
      await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
      expect(await call.agents(name, input)).toBe('An error occurred while running the tool.');
      expect(isValidationError(await call.mastra(name, input))).toBe(true);
      expect(reads).toEqual([]);
    },
  );

  // The adapters differ on these, so parity.json keeps them apart from the refusals. The OpenAI Agents SDK and Mastra,
  // like CrewAI, have an OpenAI model send null for each field it leaves out, and read null as left out. The AI SDK and
  // LangChain tools refuse null, and so do the Python ADK and LlamaIndex tools.
  test.each(shared.nulls.map(({ tool, input }): [Name, object] => [tool as Name, input]))(
    '%s input %j is refused by the AI SDK and LangChain tools and read as left out by the Agents and Mastra tools',
    async (name, input) => {
      const { client, reads } = countingReader();
      const call = adapters(client);
      expect(await call.aiAccepts(name, input)).toBe(false);
      await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
      expect(reads).toEqual([]);
      const leftOut = await call.agents(name, {});
      expect(leftOut).toMatchObject({ ok: true });
      expect(await call.agents(name, input)).toEqual(leftOut);
      expect(await call.mastra(name, input)).toEqual(leftOut);
    },
  );

  // Mastra drops every null before it checks the input a second time, so a field the schema does not name passes when
  // it is null, and it reads a missing argument object as {}. The tools cannot see the input before Mastra does. A null
  // carries no value, so each call reads exactly what leaving the field out reads.
  test.each<[Name, unknown, object]>([
    ['listTokens', { url: null }, {}],
    ['getToken', { symbol: 'DEMO', key: null }, { symbol: 'DEMO' }],
    ['listTokens', null, {}],
  ])('%s input %j is refused by the other tools and read by the Mastra tools as %j', async (name, input, leftOut) => {
    const { client, reads } = countingReader();
    const call = adapters(client);
    expect(await call.aiAccepts(name, input)).toBe(false);
    await expect(call.langchain(name, input)).rejects.toBeInstanceOf(ToolInputParsingException);
    expect(await call.agents(name, input)).toBe('An error occurred while running the tool.');
    expect(reads).toEqual([]);
    const expected = await call.mastra(name, leftOut);
    expect(expected).toMatchObject({ ok: true });
    expect(await call.mastra(name, input)).toEqual(expected);
  });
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

  test('reach a model through Mastra unchanged when its provider needs no rewrite', async () => {
    const usage = {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    };
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: 'text', text: 'Done.' }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      },
    });
    const tools = mastraTools(reader());
    await new Agent({ id: 'parity', name: 'Parity', instructions: 'Read', model, tools }).generate('List tokens');
    const offered = (model.doGenerateCalls[0]?.tools ?? []).map((tool) => {
      if (tool.type !== 'function') throw new Error(`unexpected ${tool.type} tool`);
      const { properties, required = [], additionalProperties } = tool.inputSchema;
      return { name: tool.name, description: tool.description, input: { properties, required, additionalProperties } };
    });
    expect<unknown>(offered).toEqual(shared.tools);
  });

  test.each(shared.cases.map((each): [Name, object, typeof each] => [each.tool as Name, each.input, each]))(
    '%s input %j gives the same JSON from every adapter',
    async (name, input, { reads, result }) => {
      for (const adapter of ['ai', 'langchain', 'agents', 'mastra'] as const) {
        const { client, reads: seen } = standIn();
        expect(JSON.stringify(await adapters(client)[adapter](name, input))).toBe(JSON.stringify(result));
        expect(seen).toEqual(reads);
      }
    },
  );
});
