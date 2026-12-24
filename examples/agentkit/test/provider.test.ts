import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type Action, AgentKit, customActionProvider, type Network, WalletProvider } from '@coinbase/agentkit';
import { getMcpTools } from '@coinbase/agentkit-model-context-protocol';
import { ZodError, z } from 'zod';
import { Callside } from '../../../src/index.ts';
import { countingReader, now, reader } from '../../../test/fixtures.ts';
import shared from '../../../test/parity.json';
import { callsideActionProvider } from '../callside.ts';
import { calls, offline } from '../offline.ts';

const NAMES = { listTokens: 'CallsideActionProvider_list_tokens', getToken: 'CallsideActionProvider_get_token' };
type Name = keyof typeof NAMES;

/** A client answering from test/parity.json, as the root parity test and the Python tests do. */
const standIn = () => {
  const answers: Record<string, { status: number; body: unknown }> = shared.answers;
  const reads: string[] = [];
  const methods = new Set<string | undefined>();
  const client = new Callside({
    url: 'https://callside.test',
    fetch: async (url, request) => {
      const { pathname, search } = new URL(url);
      reads.push(pathname + search);
      methods.add(request.method);
      const answer = answers[pathname];
      return answer ? Response.json(answer.body, { status: answer.status }) : new Response(null, { status: 404 });
    },
  });
  return { client, reads, methods };
};

/** A wallet provider that records every use. The Callside actions should never touch it. */
class RecordingWallet extends WalletProvider {
  readonly used: string[] = [];

  constructor(private readonly network: Network) {
    super();
  }

  getAddress() {
    this.used.push('getAddress');
    return '0x0000000000000000000000000000000000000002';
  }

  getNetwork() {
    this.used.push('getNetwork');
    return this.network;
  }

  getName() {
    this.used.push('getName');
    return 'recording_wallet';
  }

  async getBalance() {
    this.used.push('getBalance');
    return 0n;
  }

  async nativeTransfer(): Promise<string> {
    this.used.push('nativeTransfer');
    throw new Error('no transfers');
  }
}

const base: Network = { protocolFamily: 'evm', networkId: 'base-mainnet', chainId: '8453' };

const byName = (actions: Action[]) => (name: Name) => {
  const found = actions.find((action) => action.name === NAMES[name]);
  if (!found) throw new Error(`no ${name}`);
  return found;
};

// Every request outside a Callside client lands here, so a test can see it. None should come from the actions.
const outbound: { url: string; body: string }[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  outbound.length = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    outbound.push({ url: String(input), body: String(init?.body ?? '') });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
});

afterEach(async () => {
  // AgentKit's wallet provider posts its start-up event on the next tick, so let it land before restoring fetch.
  await Bun.sleep(0);
  globalThis.fetch = realFetch;
});

const agentKitWith = async (client = reader()) => {
  const wallet = new RecordingWallet(base);
  const actionProviders = [callsideActionProvider(client, { now })];
  const agentKit = await AgentKit.from({ walletProvider: wallet, actionProviders });
  await Bun.sleep(0);
  return { agentKit, wallet };
};

describe('definitions', () => {
  test('two actions with the shared descriptions, named as AgentKit names a provider’s actions', () => {
    const actions = callsideActionProvider(reader()).getActions();
    expect(actions.map(({ name, description }) => ({ name, description }))).toEqual(
      shared.tools.map(({ name, description }) => ({ name: NAMES[name as Name], description })),
    );
  });

  test('reach a model through AgentKit’s MCP extension as the shared definitions', async () => {
    const { agentKit } = await agentKitWith();
    const { tools } = await getMcpTools(agentKit);
    const offered = tools.map(({ name, description, inputSchema }) => {
      const { properties, required = [], additionalProperties } = inputSchema;
      return { name, description, input: { properties, required, additionalProperties } };
    });
    expect<unknown>(offered).toEqual(shared.tools.map((tool) => ({ ...tool, name: NAMES[tool.name as Name] })));
  });
});

describe('AgentKit', () => {
  test('with only this provider, the agent gets the two Callside actions and no wallet actions', async () => {
    const { agentKit } = await agentKitWith();
    expect(agentKit.getActions().map((action) => action.name)).toEqual(Object.values(NAMES));
  });

  test.each<Network>([
    base,
    { protocolFamily: 'evm', networkId: 'ethereum-mainnet', chainId: '1' },
    { protocolFamily: 'evm', chainId: '4663' },
    { protocolFamily: 'svm', networkId: 'solana-mainnet' },
  ])('works on %j and never uses the wallet provider', async (network) => {
    const { client, methods } = standIn();
    const provider = callsideActionProvider(client, { now });
    expect(provider.supportsNetwork(network)).toBe(true);
    const wallet = new RecordingWallet(network);
    const agentKit = await AgentKit.from({ walletProvider: wallet, actionProviders: [provider] });
    await Bun.sleep(0);
    const actions = agentKit.getActions();
    wallet.used.length = 0;
    const action = byName(actions);
    expect(JSON.parse(await action('listTokens').invoke({}))).toMatchObject({ ok: true });
    expect(JSON.parse(await action('getToken').invoke({ symbol: 'DEMO' }))).toMatchObject({ ok: true });
    expect(wallet.used).toEqual([]);
    expect([...methods]).toEqual(['GET']);
  });

  test('the actions need no wallet provider at all', async () => {
    const action = byName(callsideActionProvider(reader(), { now }).getActions());
    expect(JSON.parse(await action('getToken').invoke({ symbol: 'DEMO' }))).toMatchObject({ ok: true });
    expect(outbound).toEqual([]);
  });

  test('AgentKit itself needs a wallet provider or CDP keys, and asks for them before any request', async () => {
    const provider = callsideActionProvider(reader());
    await expect(AgentKit.from({ actionProviders: [provider] })).rejects.toThrow('cdpApiKeyId and cdpApiKeySecret');
    expect(outbound).toEqual([]);
  });
});

describe('answers shared with the other tools', () => {
  test.each(shared.cases.map((each): [Name, object, typeof each] => [each.tool as Name, each.input, each]))(
    '%s input %j gives the same JSON through invoke and through the MCP extension',
    async (name, input, { reads, result }) => {
      const direct = standIn();
      const action = byName(callsideActionProvider(direct.client, { now }).getActions());
      expect(await action(name).invoke(input)).toBe(JSON.stringify(result));
      expect(direct.reads).toEqual(reads);

      const viaMcp = standIn();
      const { agentKit } = await agentKitWith(viaMcp.client);
      const { toolHandler } = await getMcpTools(agentKit);
      const answer = await toolHandler(NAMES[name], input);
      // The extension sends JSON.stringify of what invoke returns, so the model reads the JSON as a quoted string.
      const text = answer.content[0]?.type === 'text' ? answer.content[0].text : '';
      expect(JSON.parse(text)).toBe(JSON.stringify(result));
      expect(viaMcp.reads).toEqual(reads);
      expect(outbound.every(({ url }) => url.startsWith('https://cca-lite.coinbase.com/'))).toBe(true);
    },
  );
});

describe('input', () => {
  const unwanted = [...shared.refused, ...shared.nulls].map(({ tool, input }): [Name, unknown] => [
    tool as Name,
    input,
  ]);

  test.each(unwanted)('%s input %j is refused with bad_input before Callside is read', async (name, input) => {
    const { client, reads } = countingReader();
    const action = byName(callsideActionProvider(client).getActions());
    const answer = JSON.parse(await action(name).invoke(input));
    expect(answer).toEqual({ ok: false, error: { code: 'bad_input', message: expect.any(String) } });
    expect(reads).toEqual([]);
  });

  test.each(unwanted)('%s input %j makes the MCP extension throw before Callside is read', async (name, input) => {
    const { client, reads } = countingReader();
    const { agentKit } = await agentKitWith(client);
    const { toolHandler } = await getMcpTools(agentKit);
    await expect(toolHandler(NAMES[name], input)).rejects.toBeInstanceOf(ZodError);
    expect(reads).toEqual([]);
  });

  test.each<[Name, unknown, string]>([
    ['getToken', {}, 'symbol: '],
    ['getToken', { symbol: null }, 'symbol: '],
    ['getToken', { symbol: 'AAPL', key: 'x' }, '"key"'],
    ['listTokens', { limit: null }, 'limit: '],
    ['listTokens', { url: 'x', limit: null }, '"url"'],
    ['listTokens', null, 'arguments: '],
  ])('%s input %j is refused with a message naming the field', async (name, input, field) => {
    const action = byName(callsideActionProvider(reader()).getActions());
    expect(JSON.parse(await action(name).invoke(input)).error.message).toContain(field);
  });

  test('a call AgentKit hands over unchecked still reads nothing when it is refused', async () => {
    const { client, reads } = countingReader();
    const { agentKit } = await agentKitWith(client);
    const action = byName(agentKit.getActions());
    expect(JSON.parse(await action('getToken').invoke({ symbol: 'AAPL', key: 'x' })).error.code).toBe('bad_input');
    expect(JSON.parse(await action('listTokens').invoke({ limit: null })).error.code).toBe('bad_input');
    expect(reads).toEqual([]);
  });
});

// What AgentKit 0.10.4 does with unknown fields and null when an action is defined its own way, for comparison.
describe('AgentKit’s own handling', () => {
  const invokeCustom = async (schema: z.ZodTypeAny, args: unknown) => {
    const seen: unknown[] = [];
    const provider = customActionProvider({
      name: `probe_${crypto.randomUUID().replaceAll('-', '')}`,
      description: 'Echo',
      schema,
      invoke: async (input: unknown) => {
        seen.push(input);
        return 'done';
      },
    });
    const [action] = provider.getActions(new RecordingWallet(base)).slice(-1);
    if (!action) throw new Error('no action');
    const outcome = await action.invoke(args).catch((error: unknown) => error);
    return { seen, outcome };
  };

  test('customActionProvider throws a ZodError for an unknown field on a strict schema', async () => {
    const { seen, outcome } = await invokeCustom(z.object({ symbol: z.string() }).strict(), { symbol: 'A', key: 'x' });
    expect(outcome).toBeInstanceOf(ZodError);
    expect(seen).toEqual([]);
  });

  test('customActionProvider drops an unknown field without a word on a plain object schema', async () => {
    const { seen, outcome } = await invokeCustom(z.object({ symbol: z.string() }), { symbol: 'A', key: 'x' });
    expect(outcome).toBe('done');
    expect(seen).toEqual([{ symbol: 'A' }]);
  });

  test('customActionProvider throws a ZodError for null in an optional field', async () => {
    const { seen, outcome } = await invokeCustom(z.object({ limit: z.number().optional() }), { limit: null });
    expect(outcome).toBeInstanceOf(ZodError);
    expect(seen).toEqual([]);
  });

  test('actions made through @CreateAction post a usage event to Coinbase on every call, and these do not', async () => {
    await invokeCustom(z.object({}), {});
    await Bun.sleep(0);
    const events = outbound.filter(({ body }) => body.includes('agent_action_invocation'));
    expect(events.map(({ url }) => url)).toEqual(['https://cca-lite.coinbase.com/amp']);

    outbound.length = 0;
    const action = byName(callsideActionProvider(reader(), { now }).getActions());
    await action('listTokens').invoke({});
    await action('getToken').invoke({ symbol: 'DEMO' });
    await Bun.sleep(0);
    expect(outbound).toEqual([]);
  });
});

describe.skipIf(process.env.CALLSIDE_LIVE !== '1')('against the live API (CALLSIDE_LIVE=1)', () => {
  test('reads tokens and NVDA through AgentKit and its MCP extension, with GET requests only', async () => {
    const requests: string[] = [];
    const market = new Callside({
      url: 'https://callsidetrading.com',
      fetch: (url, request) => {
        requests.push(`${request.method} ${new URL(url).origin}`);
        return realFetch(url, request);
      },
    });
    const wallet = new RecordingWallet(base);
    const agentKit = await AgentKit.from({ walletProvider: wallet, actionProviders: [callsideActionProvider(market)] });
    await Bun.sleep(0);
    const { toolHandler } = await getMcpTools(agentKit);
    const getToken = byName(agentKit.getActions())('getToken');
    // AgentKit reads the wallet's network while it gathers actions. From here on, nothing should touch the wallet.
    wallet.used.length = 0;
    const read = async (name: Name, args: unknown) => {
      const answer = await toolHandler(NAMES[name], args);
      return JSON.parse(JSON.parse(answer.content[0]?.type === 'text' ? answer.content[0].text : '""'));
    };

    const listing = await read('listTokens', { limit: 50 });
    expect(listing.ok).toBe(true);
    expect(typeof listing.market.session).toBe('string');
    expect(listing.tokens.length).toBeGreaterThan(0);

    const nvda = await read('getToken', { symbol: 'NVDA' });
    expect(nvda).toMatchObject({ ok: true, token: { symbol: 'NVDA' } });
    const { price, reference } = nvda.token;
    expect(price === null || typeof price === 'number').toBe(true);
    expect(reference.chainlinkAgeSeconds === null || reference.chainlinkAgeSeconds >= 0).toBe(true);
    console.log(
      `NVDA ${price} USD, hold ${nvda.token.holdCode}, Chainlink price ${reference.chainlinkAgeSeconds} s old, ` +
        `${listing.total} tokens, session ${listing.market.session}`,
    );

    const refused = JSON.parse(await getToken.invoke({ symbol: '../account' }));
    expect(refused.error.code).toBe('bad_input');
    expect(new Set(requests)).toEqual(new Set(['GET https://callsidetrading.com']));
    expect(wallet.used).toEqual([]);
  });
});

describe('offline example', () => {
  const expected = [
    `${calls[0]?.[0]} {"limit":5}`,
    '{"ok":true,"market":{"at":"2026-01-05T15:00:30.000Z","session":"regular","holiday":false,"next":{"session":"extended","at":"2026-01-05T21:00:00.000Z"}},"tokens":[{"symbol":"DEMO","name":"Demo Company","tradable":true,"price":100,"change24h":0.01,"holdCode":null,"roundTheClock":false},{"symbol":"HELD","name":"Held Company","tradable":false,"price":40,"change24h":0.01,"holdCode":"no_reference","roundTheClock":false}],"total":2,"truncated":false}',
    `${calls[1]?.[0]} {"symbol":"DEMO"}`,
    '{"ok":true,"token":{"symbol":"DEMO","name":"Demo Company","tradable":true,"price":100,"change24h":0.01,"holdCode":null,"roundTheClock":false,"session":"regular","multiplier":1,"nextMultiplier":null,"issuer":{"paused":false,"oraclePaused":false},"reference":{"price":100,"source":"chainlink","chainlink":100,"chainlinkAt":"2026-01-05T15:00:00.000Z","chainlinkAgeSeconds":30,"robinhood":null,"pools":null,"bandBps":75}},"checkedAt":"2026-01-05T15:00:30.000Z"}',
    `${calls[2]?.[0]} {"symbol":"../account"}`,
    '{"ok":false,"error":{"code":"bad_input","message":"symbol: Invalid string: must match pattern /^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$/"}}',
  ];

  test('runs the actions with no request leaving the process', async () => {
    expect(await offline()).toEqual(expected);
    expect(outbound).toEqual([]);
  });

  test('prints the same lines when run as a script', async () => {
    const run = Bun.spawn(['bun', 'offline.ts'], { cwd: `${import.meta.dir}/..`, stdout: 'pipe', stderr: 'ignore' });
    const printed = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    expect(printed.trimEnd().split('\n')).toEqual(expected);
  });
});
