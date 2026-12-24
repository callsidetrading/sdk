import { z } from 'zod';
import { PaperClient, type PaperDecision, PaperError } from '../../src/paper.ts';
import type { CallsideReader } from '../../src/tools.ts';

export const PAPER_ORIGIN = 'https://paper.callsidetrading.com';
export const MARKET_ORIGIN = 'https://callsidetrading.com';

/** The competition's own rules: every strategy starts at $10,000 and a buy above 10% of equity stops the run. */
export const STARTING_EQUITY_USD = 10_000;
export const MAX_BUY_PERCENT = 10;
/** Half the paper service's 60 checks and submissions per key per minute. */
export const CALLS_PER_MINUTE = 30;

const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/;

function only(allowed: string, url: string, what: string): string {
  const origin = url.replace(/\/+$/, '');
  if (origin === allowed || loopback.test(origin)) return origin;
  throw new Error(`${what} must be ${allowed}, or a loopback address for local tests.`);
}

/** The paper service or loopback. The trading API and every other address are refused, so no order can go live. */
export const paperUrl = (url: string) => only(PAPER_ORIGIN, url, 'The paper service URL');
/** Public market reads only. The reader gets no key, so it cannot place an order. */
export const marketUrl = (url: string) => only(MARKET_ORIGIN, url, 'The market data URL');

export interface Limits {
  /** The most one decision may move, in USD. */
  maxOrderUsd: number;
  /** The most all decisions in one UTC day may move together, in USD. */
  maxDayUsd: number;
  /** Symbols the agent may decide on. */
  symbols: readonly string[];
  /** Check each decision with the paper service without recording it. */
  dryRun: boolean;
}

const usd = z.coerce.number().positive().max(1_000_000);
const limitsSchema = z.strictObject({
  maxOrderUsd: usd,
  maxDayUsd: usd,
  symbols: z.array(z.string().regex(/^[A-Z]{1,6}$/)).min(1),
  dryRun: z.boolean(),
});

/** Limits from the environment. Only the operator sets them: no tool can change them. */
export function limitsFrom(env: Record<string, string | undefined>): Limits {
  return limitsSchema.parse({
    maxOrderUsd: env.CALLSIDE_MAX_ORDER_USD ?? 500,
    maxDayUsd: env.CALLSIDE_MAX_DAY_USD ?? 1000,
    symbols: (env.CALLSIDE_SYMBOLS ?? 'NVDA').split(',').map((s) => s.trim()),
    dryRun: env.CALLSIDE_PAPER_SUBMIT !== 'yes',
  });
}

export const decisionShape = {
  symbol: z
    .string()
    .regex(/^[A-Z]{1,6}$/)
    .describe("The entry's token symbol, such as NVDA"),
  side: z.enum(['buy', 'sell', 'hold']),
  percent: z
    .number()
    .min(0)
    .max(100)
    .multipleOf(0.01)
    .describe('Buy: percent of the paper account. Sell: percent of the holding. Hold: 0'),
};
const decisionInput = z.strictObject(decisionShape);
export type DecisionInput = z.infer<typeof decisionInput>;

export type RefusalCode =
  | 'bad_input'
  | 'symbol_not_allowed'
  | 'not_this_entry'
  | 'on_hold'
  | 'unchecked'
  | 'over_entry_rule'
  | 'over_order_limit'
  | 'over_day_limit'
  | 'rate_limited'
  | 'paper_refused';

export interface Refusal {
  ok: false;
  error: { code: RefusalCode; message: string };
}

export interface Sizing {
  ok: true;
  symbol: string;
  side: PaperDecision['side'];
  percent: number;
  season: string;
  entrant: string;
  /** Paper account value used for the size. Null for a hold, which moves nothing. */
  equityUsd: number | null;
  /** For a sale, the most it could be: that share of the whole account. */
  notionalUsd: number;
  priceUsd: number | null;
  shares: number | null;
  day: string;
  leftTodayUsd: number;
  dryRun: boolean;
}

const refuse = (code: RefusalCode, message: string): Refusal => ({ ok: false, error: { code, message } });
const cents = (n: number) => Math.round(n * 100) / 100;

const seasonSchema = z.looseObject({ id: z.string(), symbol: z.string() });
const tokenSchema = z.object({
  symbol: z.string(),
  tradable: z.boolean(),
  hold: z.object({ code: z.string().min(1) }).nullable(),
  price: z.number().positive().nullable(),
});
const recordsSchema = z
  .looseObject({
    records: z.array(
      z.looseObject({
        id: z.string(),
        strategy: z.looseObject({
          budget: z.number().positive(),
          balance: z.number().nonnegative().nullable(),
          fills: z.number().int().nonnegative(),
        }),
      }),
    ),
  })
  .nullable();

async function readJson(url: string): Promise<unknown> {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** A submission that may have been recorded keeps its place in the day's total. */
const mayBeRecorded = (error: unknown) => !(error instanceof PaperError) || error.uncertain;

function paperRefusal(error: unknown): Refusal {
  if (error instanceof PaperError && error.status === 429) {
    if (error.uncertain)
      return refuse(
        'paper_refused',
        'HTTP 429 on submission. No confirmed receipt. The amount stays reserved. Check the round before retrying.',
      );
    return refuse('rate_limited', 'HTTP 429 on a paper check. Wait before checking again.');
  }
  const message = error instanceof PaperError ? error.message : 'The paper service did not answer.';
  return refuse('paper_refused', message);
}

export interface DeskOptions {
  paper: { url: string; key: string };
  market: CallsideReader;
  limits: Limits;
  now?: () => number;
}

/**
 * Sizes, checks and submits paper decisions inside the operator's limits. Every check runs here, in code, before
 * anything reaches the paper service, whatever the model asks for.
 */
export class PaperDesk {
  readonly limits: Readonly<Limits>;
  readonly #origin: string;
  readonly #paper: PaperClient;
  readonly #market: CallsideReader;
  readonly #now: () => number;
  readonly #spent = new Map<string, number>();
  #calls: number[] = [];
  #entry?: { id: string; season: string };
  #queue: Promise<void> = Promise.resolve();

  constructor({ paper, market, limits, now = Date.now }: DeskOptions) {
    this.#origin = paperUrl(paper.url);
    this.#paper = new PaperClient({ url: this.#origin, key: paper.key });
    this.#market = market;
    this.limits = Object.freeze({ ...limitsSchema.parse(limits), symbols: Object.freeze([...limits.symbols]) });
    this.#now = now;
  }

  /** What a decision would move and how much of today's allowance it would use. Records nothing. */
  quote = async (input: unknown): Promise<Sizing | Refusal> => {
    try {
      return await this.#size(input);
    } catch (error) {
      return paperRefusal(error);
    }
  };

  /** Sizes the decision, then has the paper service validate it. Records nothing. */
  check = async (input: unknown) => {
    const sizing = await this.quote(input);
    if (!sizing.ok) return sizing;
    const limited = this.#count();
    if (limited) return limited;
    try {
      return { ...sizing, check: await this.#paper.check({ side: sizing.side, percent: sizing.percent }) };
    } catch (error) {
      return paperRefusal(error);
    }
  };

  /**
   * Records the decision, or in a dry run checks it and records nothing. Either way it counts toward the day.
   * Submissions run one at a time, so two at once cannot both fit under the same allowance.
   */
  submit = (input: unknown) => {
    const run = this.#queue.then(() => this.#submit(input));
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  async #submit(input: unknown) {
    const sizing = await this.quote(input);
    if (!sizing.ok) return sizing;
    const limited = this.#count();
    if (limited) return limited;
    const { day, notionalUsd, side, percent } = sizing;
    this.#spent.set(day, (this.#spent.get(day) ?? 0) + notionalUsd);
    const decision = { side, percent };
    try {
      if (this.limits.dryRun) {
        const check = await this.#paper.check(decision);
        return { ...sizing, leftTodayUsd: this.#left(day), recorded: false, check };
      }
      const receipt = await this.#paper.submit(decision);
      return { ...sizing, leftTodayUsd: this.#left(day), recorded: true, receipt };
    } catch (error) {
      if (this.limits.dryRun || !mayBeRecorded(error)) this.#spent.set(day, (this.#spent.get(day) ?? 0) - notionalUsd);
      return paperRefusal(error);
    }
  }

  async #size(input: unknown): Promise<Sizing | Refusal> {
    const parsed = decisionInput.safeParse(input);
    if (!parsed.success) return refuse('bad_input', z.prettifyError(parsed.error));
    const { symbol, side, percent } = parsed.data;
    if ((side === 'hold') !== (percent === 0))
      return refuse('bad_input', 'Hold at 0. Buy or sell at 0.01 to 100 percent.');
    if (!this.limits.symbols.includes(symbol))
      return refuse('symbol_not_allowed', `${symbol} is not on this agent's list: ${this.limits.symbols.join(', ')}.`);

    const season = seasonSchema.safeParse(await readJson(`${this.#origin}/v1/season`).catch(() => null));
    if (!season.success) return refuse('unchecked', 'The paper season could not be read.');
    if (season.data.symbol !== symbol)
      return refuse('not_this_entry', `This paper entry trades ${season.data.symbol}, not ${symbol}.`);

    const entry = await this.#whoami();
    if (!entry.ok) return entry;
    if (entry.season !== season.data.id)
      return refuse(
        'not_this_entry',
        `The paper key is for ${entry.season}, not the current season ${season.data.id}.`,
      );

    const day = new Date(this.#now()).toISOString().slice(0, 10);
    const base = { ok: true as const, symbol, side, percent, season: entry.season, entrant: entry.id, day };
    const dryRun = this.limits.dryRun;
    if (side === 'hold') {
      const leftTodayUsd = this.#left(day);
      return { ...base, equityUsd: null, notionalUsd: 0, priceUsd: null, shares: null, leftTodayUsd, dryRun };
    }
    if (side === 'buy' && percent > MAX_BUY_PERCENT)
      return refuse(
        'over_entry_rule',
        `The competition stops any run that buys more than ${MAX_BUY_PERCENT}% at once.`,
      );

    const token = tokenSchema.safeParse(await this.#market.token(symbol).catch(() => null));
    if (!token.success || token.data.symbol !== symbol)
      return refuse('unchecked', `Could not confirm the trading status of ${symbol}.`);
    const { hold, tradable, price: priceUsd } = token.data;
    if (hold !== null)
      return refuse('on_hold', `${symbol} is on hold (${hold.code}). Only a hold decision is allowed.`);
    if (!tradable) return refuse('unchecked', `${symbol} is not marked tradable.`);

    const equityUsd = await this.#equity(entry);
    if (equityUsd === null) return refuse('unchecked', 'The paper account value could not be read.');

    const notionalUsd = cents((equityUsd * percent) / 100);
    if (notionalUsd > this.limits.maxOrderUsd)
      return refuse(
        'over_order_limit',
        `${percent}% is about $${notionalUsd}, over the $${this.limits.maxOrderUsd} limit per decision.`,
      );
    const leftTodayUsd = this.#left(day);
    if (notionalUsd > leftTodayUsd)
      return refuse('over_day_limit', `About $${notionalUsd} is more than the $${leftTodayUsd} left today.`);
    const shares = priceUsd ? Math.round((notionalUsd / priceUsd) * 1e4) / 1e4 : null;
    return { ...base, equityUsd, notionalUsd, priceUsd, shares, leftTodayUsd, dryRun };
  }

  async #whoami(): Promise<{ ok: true; id: string; season: string } | Refusal> {
    if (this.#entry) return { ok: true, ...this.#entry };
    const limited = this.#count();
    if (limited) return limited;
    try {
      const { id, season } = await this.#paper.check({ side: 'hold', percent: 0 });
      this.#entry = { id, season };
      return { ok: true, id, season };
    } catch (error) {
      return paperRefusal(error);
    }
  }

  /** Before the roster is fixed the report is null and every account holds the starting $10,000. */
  async #equity({ id, season }: { id: string; season: string }): Promise<number | null> {
    const report = recordsSchema.safeParse(await readJson(`${this.#origin}/competition/records.json`).catch(() => 0));
    if (!report.success) return null;
    if (report.data === null) return STARTING_EQUITY_USD;
    const strategy = report.data.records.find((r) => r.id === `${season}.${id}`)?.strategy;
    if (!strategy) return null;
    return strategy.balance ?? (strategy.fills === 0 ? strategy.budget : null);
  }

  #left(day: string) {
    return cents(Math.max(0, this.limits.maxDayUsd - (this.#spent.get(day) ?? 0)));
  }

  #count(): Refusal | null {
    const now = this.#now();
    this.#calls = this.#calls.filter((at) => now - at < 60_000);
    if (this.#calls.length >= CALLS_PER_MINUTE)
      return refuse('rate_limited', `Limit of ${CALLS_PER_MINUTE} paper checks and submissions combined per minute.`);
    this.#calls.push(now);
    return null;
  }
}
