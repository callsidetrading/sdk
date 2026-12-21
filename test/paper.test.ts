import { afterEach, expect, test } from 'bun:test';
import { PaperClient, type PaperDecision, PaperError } from '../src/paper.ts';

const key = `paper_${'d'.repeat(64)}`;
const input = { side: 'buy', percent: 1.15 } as const;
const entry = { id: 'a', season: 'pilot' };
let server: Bun.Server<undefined> | undefined;
afterEach(() => server?.stop(true));

function paper(fetch: (req: Request) => Response | Promise<Response>) {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch });
  return new PaperClient({ url: `http://127.0.0.1:${server.port}`, key });
}

test('sends only paper decisions and returns only matching receipt fields', async () => {
  const seen: string[] = [];
  const client = paper(async (req) => {
    const path = new URL(req.url).pathname;
    seen.push(path);
    expect(req.headers.get('authorization')).toBe(`Bearer ${key}`);
    expect(req.method).toBe('POST');
    const value = await req.json();
    expect(value).toEqual(input);
    return Response.json(
      path === '/v1/check'
        ? { ...entry, valid: true, accepted: false, debug: key }
        : { ...entry, at: 20, received: 10, value, debug: key },
    );
  });
  expect(await client.check(input)).toEqual({ ...entry, valid: true, accepted: false });
  expect(await client.submit(input)).toEqual({ ...entry, at: 20, received: 10, value: input });
  expect(seen).toEqual(['/v1/check', '/v1/decisions']);
  expect(JSON.stringify(client)).not.toContain(key);
});

test('refuses another type of key, invalid endpoints and malformed decisions locally', async () => {
  for (const url of [
    'https://name:secret@example.invalid',
    'https://example.invalid/api',
    'http://example.invalid',
    'file:///tmp',
    'https://example.invalid?path=orders',
  ])
    expect(() => new PaperClient({ url, key })).toThrow(PaperError);
  expect(() => new PaperClient({ url: 'https://example.invalid', key: 'cs_key_test' })).toThrow(PaperError);
  const client = paper(() => {
    throw new Error('unexpected request');
  });
  for (const value of [
    { side: 'hold', percent: 0.01 },
    { side: 'buy', percent: 0 },
    { side: 'buy', percent: 1.001 },
    { side: 'sell', percent: 100.01 },
    { side: 'buy', percent: NaN },
    { ...input, symbol: 'NVDA' },
    { side: 'other', percent: 5 },
  ])
    await expect(client.submit(value as PaperDecision)).rejects.toMatchObject({ uncertain: false });
});

test('does not follow a redirect, retry a failed submission or accept a mismatched receipt', async () => {
  let requests = 0;
  const client = paper((req) => {
    requests++;
    if (requests === 1) return Response.redirect(new URL('/v1/orders', req.url), 307);
    if (requests === 2) return Response.json({ ...entry, at: 20, received: 10, value: { side: 'hold', percent: 0 } });
    if (requests === 3) return Response.json({ error: key }, { status: 409 });
    return new Response(`Error ${key}`, { status: 503 });
  });
  await expect(client.submit(input)).rejects.toMatchObject({ uncertain: true });
  await expect(client.submit(input)).rejects.toMatchObject({ uncertain: true });
  await expect(client.submit(input)).rejects.toMatchObject({ uncertain: false, status: 409 });
  await expect(client.submit(input)).rejects.toMatchObject({ uncertain: true, status: 503 });
  expect(requests).toBe(4);
});
