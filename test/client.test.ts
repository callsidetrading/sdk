import { afterEach, describe, expect, test } from 'bun:test';
import { Callside, CallsideError } from '../src/index.ts';

type Handler = (request: Request, body: Record<string, unknown> | null) => Response | Promise<Response>;

let server: Bun.Server<undefined> | undefined;
afterEach(() => server?.stop(true));

/** A Callside that answers with `handler`, and everything it was sent. */
function callside(handler: Handler, options: { key?: string } = { key: 'cs_key_test' }) {
  const seen: { method: string; path: string; body: Record<string, unknown> | null; headers: Headers }[] = [];
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const text = await request.text();
      const body = text ? JSON.parse(text) : null;
      const { pathname, search } = new URL(request.url);
      seen.push({ method: request.method, path: pathname + search, body, headers: request.headers });
      return handler(request, body);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return { seen, url, client: new Callside({ url, ...options }) };
}
const refusal = (code: string, status: number) =>
  Response.json({ error: { code, message: 'A reason in words.' } }, { status });
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('It went through.');
    },
    (err: CallsideError) => err,
  );
const placed = (clientId: unknown) =>
  Response.json({ order: { id: '1', clientId, status: 'queued' }, repeated: false, toSign: null });

describe('placing', () => {
  test('with a client id, a lost answer is resent under that id and the first order comes back', async () => {
    let tries = 0;
    const { client, seen } = callside((_, body) =>
      ++tries === 1
        ? new Response('<html>', { status: 502 })
        : Response.json({
            order: { id: '1', clientId: body?.clientId, status: 'queued' },
            repeated: true,
            toSign: null,
          }),
    );
    const { order, repeated } = await client.buy('NVDA', 100, { clientId: 'nvda-1' });
    expect([order.id, repeated]).toEqual(['1', true]);
    expect(seen.map((r) => r.body?.clientId)).toEqual(['nvda-1', 'nvda-1']);
    expect(seen[0]?.body).toMatchObject({ symbol: 'NVDA', side: 'buy', amount: { value: 100, unit: 'usd' } });
  });

  test('without a client id, an order is sent once and the error has the id it went under', async () => {
    const { client, seen } = callside(() => new Response(null, { status: 503 }));
    const err = await failure(client.buy('NVDA', 100));
    expect(err).toMatchObject({ code: 'no_answer', status: 503, uncertain: true });
    expect(seen).toHaveLength(1);
    expect(err.clientId).toBe(seen[0]?.body?.clientId as string);
  });

  test('with a client id, a refusal or any reply is never resent', async () => {
    for (const reply of [
      () => refusal('over_trade_limit', 400),
      () => refusal('slow_down', 429),
      () => Response.json({ error: 'request timed out' }, { status: 408 }),
      () => new Response('<html>', { status: 403 }),
      () => Response.json({ order: { id: '1', clientId: 'other', status: 'queued' }, repeated: false, toSign: null }),
    ]) {
      const { client, seen } = callside(reply);
      await failure(client.buy('NVDA', 100, { clientId: 'nvda-1' }));
      expect(seen).toHaveLength(1);
      server?.stop(true);
    }
  });

  test('a malformed reply or a different trade cannot confirm a placement', async () => {
    const replies = [
      Response.json({}),
      placed('another'),
      Response.json({ order: { id: '1', status: 'queued' }, repeated: true, toSign: null }),
    ];
    const { client, seen } = callside(() => replies.shift() ?? new Response(null, { status: 500 }));
    for (let n = 1; n <= 3; n++) {
      const err = await failure(client.buy('NVDA', 100, { clientId: 'nvda-1' }));
      expect(err).toMatchObject({ code: 'unexpected_reply', status: 200, uncertain: true, clientId: 'nvda-1' });
      expect(seen).toHaveLength(n);
    }
  });

  test('owner approval preserves the quoted route and rejects a legacy order-only reply', async () => {
    const route = `0x${'ab'.repeat(32)}`;
    const { client, seen } = callside((_, body) => {
      const current = body?.clientId === 'current';
      return Response.json({
        order: { id: '1', clientId: body?.clientId, status: 'awaiting_approval' },
        repeated: false,
        toSign: {
          hash: `0x${'cd'.repeat(32)}`,
          typedData: {
            primaryType: current ? 'Trade' : 'Order',
            message: current ? { order: { nonce: '2' }, route } : { nonce: '2' },
          },
        },
      });
    });
    const placed = await client.buy('NVDA', 100, { clientId: 'current' });
    expect(placed.toSign?.typedData).toEqual({ primaryType: 'Trade', message: { order: { nonce: '2' }, route } });
    const err = await failure(client.buy('NVDA', 100, { clientId: 'legacy' }));
    expect(err).toMatchObject({ code: 'unexpected_reply', uncertain: true, clientId: 'legacy' });
    expect(seen).toHaveLength(2);
  });

  test('a stop without an id is sent once even when the reply is lost', async () => {
    const { client, seen } = callside(() => new Response(null, { status: 504 }));
    const err = await failure(
      client.placeConditional({
        symbol: 'NVDA',
        side: 'sell',
        amount: { value: 5, unit: 'shares' },
        trigger: { when: 'at_or_below', price: 120 },
      }),
    );
    expect(err).toMatchObject({ code: 'no_answer', status: 504, uncertain: true });
    expect(err.clientId).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).not.toHaveProperty('clientId');
  });

  test('a stop with an id is resent after a lost answer and reports the repeat', async () => {
    let tries = 0;
    const { client, seen } = callside((_, body) =>
      ++tries < 3
        ? new Response(null, { status: tries === 1 ? 504 : 503 })
        : Response.json({ conditional: { id: '2', status: 'open', clientId: body?.clientId }, repeated: true }),
    );
    const { conditional, repeated } = await client.placeConditional({
      clientId: 'nvda-protection',
      symbol: 'NVDA',
      side: 'sell',
      amount: { value: 5, unit: 'shares' },
      trigger: { when: 'at_or_below', price: 120 },
    });
    expect([conditional.id, repeated]).toEqual(['2', true]);
    expect(seen.map((r) => r.body?.clientId)).toEqual(['nvda-protection', 'nvda-protection', 'nvda-protection']);
  });

  test('three lost answers under one id end in an error with that id', async () => {
    const { client, seen } = callside(() => new Response(null, { status: 503 }));
    const err = await failure(client.buy('NVDA', 100, { clientId: 'nvda-1' }));
    expect(err).toMatchObject({ code: 'no_answer', status: 503, uncertain: true, clientId: 'nvda-1' });
    expect(seen).toHaveLength(3);
  });

  test('a refusal after a lost answer still counts as unknown', async () => {
    let tries = 0;
    const { client, seen } = callside(() =>
      ++tries === 1 ? new Response(null, { status: 504 }) : refusal('slow_down', 429),
    );
    const err = await failure(client.buy('NVDA', 100, { clientId: 'nvda-1' }));
    expect(err).toBeInstanceOf(CallsideError);
    expect(err).toMatchObject({ code: 'no_answer', status: 504, uncertain: true, clientId: 'nvda-1' });
    expect(seen).toHaveLength(2);
  });

  test('refusing to sign a resend keeps the id and uncertainty of the first attempt', async () => {
    const { url, seen } = callside(() => new Response(null, { status: 504 }));
    let signed = false;
    const owner = new Callside({
      url,
      wallet: {
        account: '0x1',
        signMessage: async () => {
          if (signed) throw new Error('Rejected');
          signed = true;
          return '0x01';
        },
      },
    });
    const err = await failure(owner.buy('NVDA', 100, { clientId: 'nvda-1' }));
    expect(seen).toHaveLength(1);
    expect(err).toMatchObject({ code: 'no_answer', status: 504, uncertain: true, clientId: 'nvda-1' });
  });

  test('cancels, approvals and quotes are sent once, while reads wait out a lost answer', async () => {
    const lost = () => new Response(null, { status: 503 });
    let reads = 0;
    const { client, seen } = callside((request) =>
      request.method === 'GET' && ++reads === 3 ? Response.json({ holdings: [] }) : lost(),
    );
    await failure(client.cancel('1'));
    await failure(client.cancelConditional('1'));
    await failure(client.approve('1', { hash: '0x01', typedData: {} as never }, '0x02'));
    await failure(client.quote({ symbol: 'NVDA', side: 'buy', amount: { value: 100, unit: 'usd' } }));
    expect(seen.map((r) => r.method)).toEqual(['DELETE', 'DELETE', 'POST', 'POST']);
    expect(await client.portfolio()).toEqual({ holdings: [] } as never);
    expect(seen).toHaveLength(7);
  });

  test('a wallet signs a placement once, and the error keeps its id', async () => {
    const { url, seen } = callside(() => new Response(null, { status: 504 }));
    let signed = 0;
    const owner = new Callside({
      url,
      wallet: {
        account: '0x1',
        signMessage: async () => {
          signed++;
          return '0x01';
        },
      },
    });
    const err = await failure(owner.buy('NVDA', 100));
    expect([seen.length, signed]).toEqual([1, 1]);
    expect(err).toMatchObject({ code: 'no_answer', status: 504, uncertain: true, clientId: seen[0]?.body?.clientId });
  });

  test('a refusal is final, also when there were too many requests', async () => {
    for (const [code, status] of [
      ['over_trade_limit', 400],
      ['slow_down', 429],
    ] as const) {
      const { client, seen } = callside(() => refusal(code, status));
      expect(await failure(client.buy('NVDA', 100))).toMatchObject({ code, status, uncertain: false });
      expect(seen).toHaveLength(1);
      server?.stop(true);
    }
  });

  test('a page in place of a refusal is an unexpected reply, and the order was not taken', async () => {
    const { client, url } = callside(() => new Response('<html>', { status: 403 }));
    const err = await failure(client.buy('NVDA', 100, { clientId: 'nvda-1' }));
    expect(err).toMatchObject({ code: 'unexpected_reply', status: 403, uncertain: false });
    expect(err.message).toBe(`Unexpected reply from ${url} (HTTP 403).`);
  });

  test('extras cannot turn a buy into something else', async () => {
    const { client, seen } = callside((_, body) => placed(body?.clientId));
    await client.buy('NVDA', 100, { reason: 'Earnings', side: 'sell', symbol: 'TSLA' } as never);
    expect(seen[0]?.body).toMatchObject({ symbol: 'NVDA', side: 'buy', reason: 'Earnings' });
  });
});

describe('what goes over the wire', () => {
  test('refuses insecure or malformed service origins without printing them', () => {
    for (const url of [
      'http://example.test',
      'http://localhost.example.test',
      'https://name:secret@example.test',
      'https://name:secret@example.test/v1',
      'https://example.test/v1?key=secret',
      'https://example.test/?key=secret',
      'https://example.test/#secret',
      'file:///tmp',
      'https://[invalid',
    ]) {
      expect(() => new Callside({ url, key: 'cs_key_test' })).toThrow(
        /^Set the Callside origin\. Use HTTPS or a loopback HTTP address\.$/,
      );
    }
    expect(() => new Callside({ url: undefined as never })).toThrow(TypeError);
  });

  test('an address with a path is refused with the origin to use instead', () => {
    for (const [url, origin] of [
      ['https://example.test/v1', 'https://example.test'],
      ['https://example.test:8443/api/', 'https://example.test:8443'],
      ['http://localhost:8180/v1', 'http://localhost:8180'],
    ]) {
      expect(() => new Callside({ url: url as string })).toThrow(
        `Use just the Callside origin, without a path: ${origin}`,
      );
    }
    expect(() => new Callside({ url: 'http://example.test/v1' })).toThrow(/^Set the Callside origin\./);
  });

  test('a page from a wrong address is an unexpected reply, and reads do not ask again', async () => {
    const { client, url, seen } = callside(() => new Response('<html>Not found</html>', { status: 404 }));
    const err = await failure(client.portfolio());
    expect(err).toMatchObject({ code: 'unexpected_reply', status: 404, uncertain: false });
    expect(err.message).toBe(`Unexpected reply from ${url} (HTTP 404).`);
    expect(seen).toHaveLength(1);
  });

  test('connects at the origin over HTTPS or local HTTP', async () => {
    for (const origin of ['https://example.test', 'http://localhost:8180', 'http://127.0.0.1', 'http://[::1]:8180']) {
      const client = new Callside({
        url: `${origin}/`,
        fetch: async (url) => {
          expect(url).toBe(`${origin}/v1/portfolio`);
          return Response.json({ holdings: [] });
        },
      });
      await client.portfolio();
    }
  });

  test('token filters and positional arguments send the same query', async () => {
    const { client, seen } = callside(() => Response.json({ tokens: [] }));
    await client.tokens({ query: 'A & B', all: true });
    await client.tokens('A & B', true);
    await client.tokens(undefined, true);
    expect(seen.map((r) => r.path)).toEqual([
      '/v1/tokens?query=A+%26+B&all=true',
      '/v1/tokens?query=A+%26+B&all=true',
      '/v1/tokens?all=true',
    ]);
  });

  test('an answer without what was asked for is an unexpected reply', async () => {
    const replies: Record<string, unknown> = {
      '/v1/portfolio': { status: 'ok' },
      '/v1/quotes': { quote: { fillPrice: 1 } },
      '/v1/calls': { calls: null },
    };
    const client = new Callside({
      url: 'https://example.test',
      key: 'cs_key_test',
      fetch: async (url) => Response.json(replies[new URL(url).pathname]),
    });
    const quote = { symbol: 'NVDA', side: 'buy', amount: { value: 1, unit: 'usd' } } as const;
    for (const call of [() => client.portfolio(), () => client.quote(quote), () => client.calls()]) {
      expect(await failure(call())).toMatchObject({ code: 'unexpected_reply', status: 200, uncertain: true });
    }
  });

  test('a redirect is not followed', async () => {
    const { client, seen } = callside(() => Response.redirect('http://127.0.0.1:1/elsewhere', 307));
    expect(await failure(client.cancel('1'))).toMatchObject({ code: 'no_answer', status: 0 });
    expect(seen).toHaveLength(1);
  });

  test('ids stay inside their path', async () => {
    const { client, seen } = callside(() =>
      Response.json({ order: { id: '../conditionals/abc', status: 'cancelled' } }),
    );
    await client.cancel('../conditionals/abc');
    expect(seen[0]?.path).toBe('/v1/intents/..%2Fconditionals%2Fabc');
  });

  test('cancellation requires the right order and a cancelled status', async () => {
    const { client, seen } = callside(() =>
      Response.json({
        order: { id: 'other', status: 'cancelled' },
        conditional: { id: '1', status: 'open' },
      }),
    );
    expect(await failure(client.cancel('1'))).toMatchObject({ code: 'unexpected_reply', uncertain: true });
    expect(await failure(client.cancelConditional('1'))).toMatchObject({ code: 'unexpected_reply', uncertain: true });
    expect(seen).toHaveLength(2);
  });

  test('a malformed error is an unexpected reply, uncertain only where the request may have gone through', async () => {
    const replies = [
      Response.json({ error: 'request timed out' }, { status: 408 }),
      Response.json({ error: { code: 'refused' } }, { status: 400 }),
      Response.json({ error: { code: '', message: 'refused' } }, { status: 400 }),
      refusal('bad_input', 200),
      refusal('timeout', 408),
    ];
    const client = new Callside({
      url: 'https://example.test',
      fetch: async () => replies.shift() ?? Promise.reject(),
    });
    for (const [code, status, uncertain] of [
      ['no_answer', 408, true],
      ['unexpected_reply', 400, false],
      ['unexpected_reply', 400, false],
      ['unexpected_reply', 200, true],
      ['timeout', 408, true],
      ['no_answer', 0, true],
    ] as const) {
      expect(await failure(client.cancel('1'))).toMatchObject({ code, status, uncertain });
    }
  });

  test('only a wallet retries a clock correction, once', async () => {
    let tries = 0;
    const { client, url, seen } = callside(() => {
      const response = refusal('bad_signature', 401);
      if (++tries <= 4) response.headers.set('x-callside-time', String(Date.now() + tries * 90_000));
      return response;
    });
    const owner = new Callside({ url, wallet: { account: '0x1', signMessage: async () => '0x01' } });
    expect(await failure(owner.cancel('1'))).toMatchObject({ code: 'bad_signature', uncertain: false });
    expect(seen).toHaveLength(2);
    expect(await failure(client.cancel('1'))).toMatchObject({ code: 'bad_signature', uncertain: false });
    expect(seen).toHaveLength(3);
  });

  test('an exact lookup rejects a different client id', async () => {
    let tries = 0;
    const { client } = callside(() =>
      Response.json({
        conditionals: [{ id: '1', status: 'open', clientId: ++tries === 1 ? 'other' : 'mine' }],
      }),
    );
    expect(await client.conditionals({ clientId: 'mine' })).toMatchObject([{ clientId: 'mine' }]);
    expect(tries).toBe(2);
  });

  test('something that is no key is refused without repeating it', () => {
    const key = 'cs_key_secret\nx';
    const make = () => new Callside({ url: 'http://127.0.0.1', key });
    expect(make).toThrow('This is not an API key. A key has only letters, digits, - and _. Copy it again.');
    expect(make).not.toThrow(/secret/);
  });

  test('a wallet that refuses is asked once', async () => {
    const { url, seen } = callside((_, body) => placed(body?.clientId));
    let asked = 0;
    const owner = new Callside({
      url,
      wallet: {
        account: '0x1',
        signMessage: async () => {
          asked++;
          throw new Error('User rejected the request.');
        },
      },
    });
    expect((await failure(owner.buy('NVDA', 100))).message).toBe('User rejected the request.');
    expect(asked).toBe(1);
    expect(seen).toHaveLength(0);
  });
});

describe('waiting for an order', () => {
  const at = (status: string) => Response.json({ order: { id: '1', status } });

  test('one still on its way comes back as it stands when time runs out', async () => {
    const { client } = callside(() => at('submitting'));
    expect((await client.settled('1', 300)).status).toBe('submitting');
  });

  test('a late fill for a different order does not replace the last known status', async () => {
    let tries = 0;
    const { client } = callside(() =>
      ++tries === 1 ? at('queued') : Response.json({ order: { id: '2', status: 'filled' } }),
    );
    expect(await client.settled('1', 500)).toMatchObject({ id: '1', status: 'queued' });
    expect(tries).toBe(2);
  });

  test('a fetch ignoring cancellation cannot deliver a fill past a short timeout', async () => {
    const client = new Callside({
      url: 'https://example.test',
      fetch: async () => {
        await Bun.sleep(200);
        return at('filled');
      },
    });
    expect(await failure(client.settled('1', 25))).toMatchObject({ code: 'no_answer', uncertain: true });
  });

  test('a signature returned after timeout is never sent', async () => {
    let sent = false;
    let sign!: () => void;
    const signature = new Promise<'0x01'>((resolve) => {
      sign = () => resolve('0x01');
    });
    const client = new Callside({
      url: 'https://example.test',
      wallet: { account: '0x1', signMessage: () => signature },
      fetch: async () => {
        sent = true;
        return at('filled');
      },
    });
    expect(await failure(client.settled('1', 25))).toMatchObject({ code: 'no_answer', uncertain: true });
    sign();
    await Bun.sleep(0);
    expect(sent).toBe(false);
  });

  test('a short outage is waited out', async () => {
    let tries = 0;
    const { client } = callside(() => {
      tries++;
      return tries === 1 ? at('queued') : tries < 6 ? new Response(null, { status: 502 }) : at('filled');
    });
    expect((await client.settled('1', 20_000)).status).toBe('filled');
  }, 25_000);

  test('a Callside that hangs does not hold it up for longer than asked', async () => {
    const { client } = callside(() => new Promise<Response>(() => {}));
    const started = Date.now();
    expect(await failure(client.settled('1', 1_000))).toMatchObject({ code: 'no_answer', uncertain: true });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test('being asked to slow down is waited out too', async () => {
    let tries = 0;
    const { client } = callside(() => (++tries < 3 ? refusal('slow_down', 429) : at('filled')));
    expect((await client.settled('1', 5_000)).status).toBe('filled');
  });

  test('it waits for the whole time it was given', async () => {
    const { client } = callside(() => at('queued'));
    const started = Date.now();
    expect((await client.settled('1', 2_000)).status).toBe('queued');
    expect(Date.now() - started).toBeWithin(1_900, 2_600);
  });

  test('it can be taken off the client like the other methods', async () => {
    const { settled } = callside(() => at('filled')).client;
    expect((await settled('1')).status).toBe('filled');
  });

  test('a refusal ends it', async () => {
    const { client, seen } = callside(() => refusal('unknown_order', 404));
    expect((await failure(client.settled('1'))).code).toBe('unknown_order');
    expect(seen).toHaveLength(1);
  });
});

test('read responses retain fill metadata and tolerance when the reserved portfolio field is absent', async () => {
  const tx = `0x${'ab'.repeat(32)}`;
  const call = {
    id: `${tx}:1`,
    cursor: 'next-page',
    tx,
    at: '2026-12-23T12:00:00Z',
    agent: { id: 'agent', name: 'Example' },
    symbol: 'NVDA',
    side: 'sell',
    notionalUsd: 100,
    price: 99,
    reference: 100,
    sinceFill: null,
    reason: null,
  };
  const { client } = callside((request) => {
    switch (new URL(request.url).pathname) {
      case '/v1/calls':
        return Response.json({ calls: [call] });
      case '/v1/limits':
        return Response.json({ limits: { maxSlippageBps: 75 } });
      case '/v1/portfolio':
        return Response.json({ holdings: [], totalUsd: 100 });
      default:
        return refusal('unknown_path', 404);
    }
  });
  expect(await client.calls()).toEqual([call]);
  expect((await client.limits()).limits.maxSlippageBps).toBe(75);
  expect((await client.portfolio()).call).toBeUndefined();
});
