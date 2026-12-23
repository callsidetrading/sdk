import { z } from 'zod';
import type { Callside } from './index.js';

export type CallsideReader = Pick<Callside, 'tokens' | 'token'>;

type Listing = Awaited<ReturnType<CallsideReader['tokens']>>;
type Detail = Awaited<ReturnType<CallsideReader['token']>>;

export interface ListTokensInput {
  query?: string | undefined;
  includeUntradable?: boolean | undefined;
  limit?: number | undefined;
}

export interface GetTokenInput {
  symbol: string;
}

/** Fixed text only, so upstream error messages never reach the model. */
export interface ReadFailure {
  ok: false;
  error: { code: 'read_failed'; message: string };
}

export type TokenSummary = Pick<Detail, 'symbol' | 'name' | 'tradable' | 'price' | 'change24h' | 'roundTheClock'> & {
  holdCode: string | null;
};

export interface TokenListing {
  ok: true;
  market: Pick<Listing['market'], 'at' | 'session' | 'holiday' | 'next'>;
  tokens: TokenSummary[];
  /** Matches before the limit was applied. */
  total: number;
  truncated: boolean;
}

export interface TokenLookup {
  ok: true;
  token: TokenSummary & {
    session: Detail['session'];
    multiplier: number;
    nextMultiplier: Detail['nextMultiplier'];
    issuer: Detail['issuer'];
    reference: Detail['reference'] & {
      /** Age of the Chainlink price only. Null when it cannot be worked out. */
      chainlinkAgeSeconds: number | null;
    };
  };
  /** When the age was calculated. */
  checkedAt: string;
}

export interface CallsideToolOptions {
  /** Milliseconds since the Unix epoch. Defaults to Date.now. */
  now?: () => number;
}

const DEFAULT_LIMIT = 20;

const listTokensInput = z.strictObject({
  query: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$/)
    .optional()
    .describe('Company name or symbol to search for'),
  includeUntradable: z.boolean().optional().describe('Also list tokens that cannot be traded on Callside'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum tokens to return. Defaults to 20'),
});

const getTokenInput = z.strictObject({
  symbol: z
    .string()
    .regex(/^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$/)
    .describe('Token symbol exactly as listed, such as NVDA'),
});

const readFailure = (): ReadFailure => ({
  ok: false,
  error: { code: 'read_failed', message: 'Callside data could not be read.' },
});

const summarise = (token: Listing['tokens'][number]): TokenSummary => ({
  symbol: token.symbol,
  name: token.name,
  tradable: token.tradable,
  price: token.price,
  change24h: token.change24h,
  holdCode: token.hold?.code ?? null,
  roundTheClock: token.roundTheClock,
});

const ageInSeconds = (at: string | null, now: number): number | null => {
  if (at === null) return null;
  const age = now - Date.parse(at);
  return Number.isFinite(age) && age >= 0 ? Math.floor(age / 1000) : null;
};

/**
 * The read-only tools every framework adapter offers, keyed by tool name. Adapters only wrap these, so names,
 * descriptions, input schemas and results stay identical across frameworks.
 */
export function marketTools(client: CallsideReader, { now = Date.now }: CallsideToolOptions = {}) {
  return {
    listTokens: {
      description:
        'List tokens on Callside with prices in USD per share, the market session and any hold code. ' +
        'A null price means unavailable. A token can be on hold in any session. ' +
        'Results do not show whether a person is eligible to trade.',
      inputSchema: listTokensInput,
      execute: async ({
        query,
        includeUntradable,
        limit = DEFAULT_LIMIT,
      }: ListTokensInput): Promise<TokenListing | ReadFailure> => {
        try {
          const { market, tokens } = await client.tokens({
            query,
            all: includeUntradable || undefined,
          });
          return {
            ok: true,
            market: {
              at: market.at,
              session: market.session,
              holiday: market.holiday,
              next: market.next,
            },
            tokens: tokens.slice(0, limit).map(summarise),
            total: tokens.length,
            truncated: tokens.length > limit,
          };
        } catch {
          return readFailure();
        }
      },
    },

    getToken: {
      description:
        'Get one Callside token by symbol, with its hold code, issuer pauses and reference prices in USD per share. ' +
        'chainlinkAgeSeconds is the age of the Chainlink price only, and null means unknown. ' +
        'Results do not show whether a person is eligible to trade.',
      inputSchema: getTokenInput,
      execute: async ({ symbol }: GetTokenInput): Promise<TokenLookup | ReadFailure> => {
        try {
          const token = await client.token(symbol);
          const checked = now();
          const { reference, issuer } = token;
          return {
            ok: true,
            token: {
              ...summarise(token),
              session: token.session,
              multiplier: token.multiplier,
              nextMultiplier: token.nextMultiplier,
              issuer: { paused: issuer.paused, oraclePaused: issuer.oraclePaused },
              reference: {
                price: reference.price,
                source: reference.source,
                chainlink: reference.chainlink,
                chainlinkAt: reference.chainlinkAt,
                chainlinkAgeSeconds: ageInSeconds(reference.chainlinkAt, checked),
                robinhood: reference.robinhood,
                pools: reference.pools,
                bandBps: reference.bandBps,
              },
            },
            checkedAt: new Date(checked).toISOString(),
          };
        } catch {
          return readFailure();
        }
      },
    },
  };
}
