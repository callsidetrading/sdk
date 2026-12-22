import { pathless, serviceOrigin } from './origin.js';

export interface PaperDecision {
  side: 'buy' | 'sell' | 'hold';
  /** Percent of equity for a buy, percent of holdings for a sale, zero for a hold. */
  percent: number;
}

export interface PaperCheck {
  id: string;
  season: string;
  accepted: false;
  valid: true;
}

export interface PaperReceipt {
  id: string;
  season: string;
  /** Scheduled decision and server receipt times, in Unix milliseconds. */
  at: number;
  received: number;
  value: PaperDecision;
}

export class PaperError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly uncertain = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PaperError';
  }
}

function decision(input: PaperDecision): PaperDecision {
  const { side, percent } = input;
  if (
    Object.keys(input).some((k) => k !== 'side' && k !== 'percent') ||
    !['buy', 'sell', 'hold'].includes(side) ||
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    Math.round(percent * 100) / 100 !== percent ||
    (side === 'hold') !== (percent === 0)
  )
    throw new PaperError('Use hold at zero or buy or sell at 0.01 to 100 percent, with at most two decimal places.');
  return { side, percent };
}

const slug = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(v);
const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 8.64e15;

/** Client for the paper competition, which has its own origin and keys. It never retries a submission by itself. */
export class PaperClient {
  readonly #origin: string;
  readonly #key: string;

  constructor({ url, key }: { url: string; key: string }) {
    if (typeof key !== 'string' || !/^paper_[0-9a-f]{64}$/.test(key))
      throw new PaperError('Supply the paper key for this entrant: paper_ followed by 64 lowercase hex digits.');
    const origin = serviceOrigin(url);
    if (!origin) {
      const bare = pathless(url);
      throw new PaperError(
        bare
          ? `Use just the paper service origin, without a path: ${bare}`
          : 'Set the paper service origin. Use HTTPS or a loopback HTTP address.',
      );
    }
    this.#origin = origin;
    this.#key = key;
  }

  async check(input: PaperDecision): Promise<PaperCheck> {
    const { id, season, body } = await this.#post('check', decision(input));
    if (body.accepted !== false || body.valid !== true) throw new PaperError('The paper check was not confirmed.');
    return { id, season, accepted: false, valid: true };
  }

  async submit(input: PaperDecision): Promise<PaperReceipt> {
    const value = decision(input);
    const { id, season, body } = await this.#post('decisions', value);
    const { at, received } = body;
    const echo = body.value as Partial<PaperDecision> | undefined;
    if (!time(at) || !time(received) || received >= at || echo?.side !== value.side || echo.percent !== value.percent)
      throw new PaperError('The paper decision has no matching receipt. Check the record before retrying.', 200, true);
    return { id, season, at, received, value };
  }

  async #post(path: 'check' | 'decisions', value: PaperDecision) {
    const submitting = path === 'decisions';
    let status = 0;
    let cause: unknown;
    try {
      const response = await fetch(`${this.#origin}/v1/${path}`, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${this.#key}`, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
      status = response.status;
      if (status === 401) throw new PaperError('The paper key was rejected.', status);
      if (status === 404) throw new PaperError(`The paper service wasn't found at ${this.#origin}.`, status);
      if (status === 400) throw new PaperError('The paper decision was rejected.', status);
      if (status === 409)
        throw new PaperError('The round is closed or a different decision was already recorded.', status);
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        if (slug(body?.id) && slug(body?.season)) return { id: body.id, season: body.season, body };
      }
    } catch (error) {
      if (error instanceof PaperError) throw error;
      cause = error;
    }
    const message = submitting
      ? 'No confirmed paper receipt. Check the record before retrying.'
      : 'The paper check was not confirmed.';
    throw new PaperError(message, status, submitting, cause === undefined ? undefined : { cause });
  }
}
