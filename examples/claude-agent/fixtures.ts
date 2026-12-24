import { join } from 'node:path';

/** A made-up key in the paper format. The fixtures accept only this one. */
export const PAPER_KEY = `paper_${'0'.repeat(64)}`;
export const ENTRANT = 'offline-agent';

const read = (path: string) => Bun.file(join(import.meta.dir, path)).json();

/** Answers recorded from paper.callsidetrading.com and callsidetrading.com. */
export const recorded = {
  season: () => read('recorded/season.json') as Promise<{ id: string; symbol: string }>,
  records: () => read('recorded/records.json') as Promise<unknown>,
  unauthorised: () => read('recorded/unauthorised.json') as Promise<{ error: string }>,
  token: (symbol: string) => read(`../../test/recorded/token-${symbol.toLowerCase()}.json`),
  tokens: () => read('../../test/recorded/tokens.json'),
  unknown: () => read('../../test/recorded/unknown-token.json'),
};

export interface FixtureOptions {
  /** First of two ports, or 0 for any free ones. */
  port?: number;
  season?: { id: string; symbol: string };
  records?: unknown;
  /** The initial zero-percent check still identifies the entry. */
  paperStatus?: { path: '/v1/check' | '/v1/decisions'; status: number };
  tokenReplies?: Record<string, { status: number; body: unknown }>;
}

const decision = (value: unknown): value is { side: string; percent: number } => {
  const v = value as { side?: unknown; percent?: unknown } | null;
  return (
    !!v &&
    Object.keys(v).length === 2 &&
    ['buy', 'sell', 'hold'].includes(v.side as string) &&
    typeof v.percent === 'number' &&
    (v.side === 'hold') === (v.percent === 0)
  );
};

/**
 * Loopback stand-ins for the public market API and the paper service. Every request is logged, and anything the
 * paper competition does not offer, such as an order to the trading API, is answered 405 and logged.
 */
export async function serveFixtures(options: FixtureOptions = {}) {
  const season = options.season ?? (await recorded.season());
  const records = options.records === undefined ? await recorded.records() : options.records;
  const requests: string[] = [];
  const log = async (req: Request) => {
    const { pathname, search } = new URL(req.url);
    const body = req.method === 'GET' ? '' : ` ${await req.clone().text()}`;
    requests.push(`${req.method} ${pathname}${search}${body}`);
    return pathname;
  };

  const market = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port ?? 0,
    async fetch(req) {
      const path = await log(req);
      if (req.method !== 'GET') return new Response(null, { status: 405 });
      if (path === '/v1/tokens') return Response.json(await recorded.tokens());
      const symbol = /^\/v1\/tokens\/([A-Z]{1,6})$/.exec(path)?.[1];
      if (!symbol) return new Response(null, { status: 404 });
      const reply = options.tokenReplies?.[symbol];
      if (reply) return Response.json(reply.body, { status: reply.status });
      if (!['NVDA', 'SPY'].includes(symbol)) return Response.json(await recorded.unknown(), { status: 404 });
      return Response.json(await recorded.token(symbol));
    },
  });

  const paper = Bun.serve({
    hostname: '127.0.0.1',
    port: options.port ? options.port + 1 : 0,
    async fetch(req) {
      const path = await log(req);
      if (req.method === 'GET' && path === '/v1/season') return Response.json(season);
      if (req.method === 'GET' && path === '/competition/records.json') return Response.json(records);
      if (req.method !== 'POST' || !['/v1/check', '/v1/decisions'].includes(path))
        return new Response(null, { status: path.startsWith('/v1/') ? 405 : 404 });
      if (req.headers.get('authorization') !== `Bearer ${PAPER_KEY}`)
        return Response.json(await recorded.unauthorised(), { status: 401 });
      const value = await req.json().catch(() => null);
      if (!decision(value)) return Response.json({ error: 'Invalid decision' }, { status: 400 });
      if (options.paperStatus?.path === path && value.side !== 'hold')
        return Response.json({ error: 'refused' }, { status: options.paperStatus.status });
      if (path === '/v1/check') return Response.json({ id: ENTRANT, season: season.id, accepted: false, valid: true });
      const received = Date.now();
      const today = Math.floor(received / 86_400_000) * 86_400_000 + 16 * 3_600_000;
      const at = today > received ? today : today + 86_400_000;
      return Response.json({ id: ENTRANT, season: season.id, at, received, value });
    },
  });

  return {
    market: `http://127.0.0.1:${market.port}`,
    paper: `http://127.0.0.1:${paper.port}`,
    requests,
    /** Requests that would have recorded a decision. */
    submitted: () => requests.filter((r) => r.startsWith('POST /v1/decisions')),
    stop: () => Promise.all([market.stop(true), paper.stop(true)]),
  };
}
