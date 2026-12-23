import { pathless, serviceOrigin } from './origin.js';

export type Side = 'buy' | 'sell';
export type Session = 'regular' | 'extended' | 'overnight' | 'closed';
export type Cash = 'USDG' | 'ETH';
export type Hex = `0x${string}`;

/** `usd` is dollars, `shares` is shares of the stock, `percent` is a part of the holding when you sell. */
export interface Amount {
  value: number;
  unit: 'usd' | 'shares' | 'percent';
}

interface Trade {
  symbol: string;
  side: Side;
  amount: Amount;
}

export interface QuoteRequest extends Trade {
  /** What to pay with or receive. USDG unless you say otherwise or only ETH covers the trade. */
  cash?: Cash | undefined;
}

interface OrderOptions {
  /** Kept with the trade, up to 280 characters. Public if the agent's record is. */
  reason?: string | undefined;
  /** Sending the same id again returns the first order instead of placing another. `place` makes one up if you don't. */
  clientId?: string | undefined;
}

export interface NewOrder extends QuoteRequest, OrderOptions {}

/**
 * Waits for a price, then places an order. A limit fills at its price or better after the fee. A stop fills at the price
 * of that moment.
 */
export interface NewConditional extends Trade, OrderOptions {
  /** `price` is in USD per share. */
  trigger: Trigger;
  /** How long to wait, from 1 to 90 days. 30 unless you say otherwise. */
  days?: number | undefined;
}

export interface Trigger {
  when: 'at_or_below' | 'at_or_above';
  price: number;
}

export type ConditionalStatus = 'open' | 'fired' | 'cancelled' | 'expired' | 'failed';

export interface Conditional {
  id: string;
  symbol: string;
  side: Side;
  amount: Amount;
  trigger: Trigger;
  reason: string;
  status: ConditionalStatus;
  detail: string | null;
  code: string | null;
  connectionId: number;
  /**
   * The order it has in the market. The latest one, when a holding is sold in parts. Null while it waits, also for another
   * try.
   */
  orderId: string | null;
  orderStatus: OrderStatus | null;
  approvalUrl: string | null;
  /** When it came to its end. Null while anything can still happen. */
  doneAt: string | null;
  /** Its order waits for the owner's approval, for 15 minutes from the moment the price is reached. */
  asksOwner: boolean;
  clientId: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface PlacedConditional {
  conditional: Conditional;
  /** It was already there. With a `clientId` it may have ended since, so look at its `status`. */
  repeated: boolean;
}

export interface Market {
  at: string;
  session: Session;
  holiday: boolean;
  next: { session: Session; at: string };
  /** The block explorer of the chain Callside runs on. */
  explorer: string | null;
}

export interface Token {
  symbol: string;
  name: string;
  address: string;
  logoUrl: string | null;
  tradable: boolean;
  /** USD per share. */
  price: number | null;
  /** 0.01 is 1% up. */
  change24h: number | null;
  hold: { code: string; message: string } | null;
  /** Shares one token stands for. */
  multiplier: number;
  roundTheClock: boolean;
}

/** Prices here are in USD per share too. */
export interface TokenDetail extends Token {
  isin: string | null;
  session: Session;
  reference: {
    price: number | null;
    source: string | null;
    chainlink: number | null;
    chainlinkAt: string | null;
    robinhood: number | null;
    pools: number | null;
    /** How far from the reference a fill may be, before pool fees. */
    bandBps: number;
  };
  issuer: { paused: boolean; oraclePaused: boolean };
  nextMultiplier: { value: number; at: string } | null;
  pools: { id: string; venue: string; cash: Cash; feeBps: number; price: number | null; depthUsd: number }[];
  /** Dividends, splits and the like, from today on. */
  corporateActions: CorporateAction[];
}

export interface CorporateAction {
  type: string;
  status: string | null;
  exDate: string | null;
  processDate: string | null;
}

export interface Quote {
  side: Side;
  symbol: string;
  cash: Cash;
  notionalUsd: number;
  shares: number;
  /** USD per share, after every fee. */
  fillPrice: number;
  refPrice: number;
  /** The pool's price against the reference, in hundredths of a percent. Below zero is worse for you. */
  gapBps: number;
  /** The furthest it may fill from the reference, before pool fees. */
  bandBps: number;
  feeUsd: number;
  feeBps: number;
  /** What you pay or receive, in `cash`. */
  cashAmount: number;
  session: Session;
  /** Address of the token. */
  token: string;
  /** Which kinds of pool the routes use, by number. */
  venues: number[];
  /** Routes the order is divided over. */
  splits: number;
  at: string;
}

export interface Preview extends Quote {
  readiness: {
    status: 'ready' | 'approval_required' | 'blocked';
    code: string | null;
    detail: string | null;
    /** Before this trade, including pending orders. Null for a wallet without a connection. */
    leftTodayUsd: number | null;
  };
}

export type OrderStatus =
  'awaiting_approval' | 'queued' | 'submitting' | 'held' | 'filled' | 'failed' | 'expired' | 'cancelled';

export interface Order {
  id: string;
  /** The id you gave it. Null for copied trades and for orders placed by a stop or limit order. */
  clientId: string | null;
  symbol: string;
  name: string;
  side: Side;
  status: OrderStatus;
  /** Why it was held, or didn't fill. `code` stays the same between versions. */
  detail: string | null;
  code: string | null;
  requested: { value: number; unit: string };
  /** What this order sells, when an assistant sells a whole holding in parts. `requested` is then the whole sale. */
  part: { value: number; unit: string } | null;
  reason: string;
  /** What placed it: `api`, an assistant such as `claude`, `web`, `conditional` for a stop or limit order, or `follow`. */
  source: string;
  connection: { id: number; label: string; surface: string } | null;
  /** The owner approves it, as opposed to its connection trading by itself. */
  asksOwner: boolean;
  quote: Quote | null;
  quoteExpiresAt: string | null;
  filled: { shares: number; usd: number; price: number; feeUsd: number } | null;
  tx: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Where the owner approves the order, while it is waiting for that. */
  approvalUrl: string | null;
}

export interface ToSign {
  hash: string;
  typedData: {
    domain: Record<string, unknown>;
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  };
}

export interface Placed {
  order: Order;
  repeated: boolean;
  /** What the owner signs. Null unless the order waits for that. */
  toSign: ToSign | null;
}

export interface Holding {
  symbol: string;
  name: string;
  address: string;
  shares: number;
  /** Null while Callside has no price for it. */
  sharePrice: number | null;
  /** 0 while there is no price. The holding is then left out of `totalUsd`. */
  valueUsd: number;
  /** Cost, average cost per share and profit of the part bought through Callside. */
  costUsd: number | null;
  averageCost: number | null;
  profitUsd: number | null;
  /** Whether Callside lists it for trading. */
  inUniverse: boolean;
  hold: string | null;
}

export interface Portfolio {
  account: string;
  /** Cash and every holding with a price. */
  totalUsd: number;
  /** How many holdings have no price right now, and so are left out of `totalUsd`. */
  unpricedHoldings: number;
  /** On what the account holds now. What earlier sales made or lost isn't in it. */
  profitUsd: number;
  cash: { usdg: number; usdgUsd: number; eth: number; ethUsd: number };
  /** Reserved. Excluded from `totalUsd`. */
  call?: number;
  holdings: Holding[];
}

export interface Limits {
  limits: {
    approveEach: boolean;
    maxTradeUsd: number;
    /** Buys and sells together, in one trading day. */
    maxDayUsd: number;
    /** The most one token may be of the account, in hundredths of a percent. */
    maxTokenBps: number;
    /** How far from the reference price a trade may fill, pool fees included, in hundredths of a percent: 10 to 200. */
    maxSlippageBps: number;
    sessions: Session[];
    expiresInDays: number;
    /** Addresses of the tokens it may trade. Empty when it may trade them all. */
    tokens: string[];
  };
  /** A trading day starts at 20:00 in New York. */
  leftTodayUsd: number;
  expiresAt: string;
}

export interface Call {
  id: string;
  /** Pass it as `before` for the calls after this one. */
  cursor: string;
  tx: string;
  at: string;
  agent: { id: string; name: string };
  symbol: string;
  side: Side;
  notionalUsd: number;
  price: number;
  reference: number;
  /** How far the price has moved since. 0.01 is 1% up. */
  sinceFill: number | null;
  reason: string | null;
}

export interface CallFilter {
  /** Id or listed name. */
  agent?: string | undefined;
  symbol?: string | undefined;
  /** The `cursor` of the last call you have. A time in UTC also works, for calls strictly before it. */
  before?: string | undefined;
  /** 50 unless you say otherwise, 200 at most. */
  limit?: number | undefined;
}

export interface ListFilter<Status> {
  /** The id you gave it. */
  clientId?: string | undefined;
  status?: Status | undefined;
  /** 50 unless you say otherwise, 200 at most. */
  limit?: number | undefined;
}

/**
 * A refusal, no answer, or an `unexpected_reply` that Callside's API wouldn't send. `code` stays the same between
 * versions and `message` is written for people.
 */
export class CallsideError extends Error {
  readonly code: string;
  /** The HTTP status, or 0 when there was no answer. */
  readonly status: number;
  /** The id of the order this is about. */
  clientId?: string;

  constructor(code: string, message: string, status: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CallsideError';
    this.code = code;
    this.status = status;
  }

  /** The request may have gone through. Look the order up by its `clientId`, or send it again with the same one. */
  get uncertain(): boolean {
    // Whatever answered with a success status may have passed the request on.
    const passed = this.code === 'unexpected_reply' && this.status < 300;
    return passed || this.code === 'no_answer' || this.status === 408 || this.status >= 500;
  }
}

type Fetch = (url: string, request: RequestInit) => Promise<Response>;

interface Wallet {
  /** The Callside account, as shown on the account page. */
  account: string;
  /** Signs a plain text message with the wallet that owns the account. */
  signMessage: (message: string) => Promise<Hex>;
}

export interface Options {
  /** Verified service origin. Confirm the network before supplying a key. */
  url: string;
  /** An API key from one of your connections. Orders stay inside that connection's limits. */
  key?: string | undefined;
  /** Or sign each request as the account's owner. Every order then needs `approve`. */
  wallet?: Wallet | undefined;
  fetch?: Fetch | undefined;
}

const SETTLED = new Set(['filled', 'failed', 'expired', 'cancelled']);
const ORDER_STATES = new Set(['awaiting_approval', 'queued', 'submitting', 'held', ...SETTLED]);
const CONDITIONAL_STATES = new Set(['open', 'fired', 'cancelled', 'expired', 'failed']);
const TRIES = 3;
const ANSWER_MS = 20_000;
/** An order expires two minutes after it was sent. The third covers a late answer. */
const SETTLES_MS = 180_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const PATHS = { order: '/v1/intents', conditional: '/v1/conditionals' };
interface Expected {
  kind: keyof typeof PATHS;
  id?: string;
  clientId?: string;
}

type Reply = Partial<Placed & PlacedConditional> & {
  orders?: Order[];
  conditionals?: Conditional[];
  error?: { code: string; message: string };
};
/** Whether a reply with a success status is the answer that was asked for. */
type Check = (data: Reply) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const field =
  (name: string, test: (value: unknown) => boolean): Check =>
  (data) =>
    test((data as Record<string, unknown>)[name]);

function read(text: string): Reply | null {
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

// An unrelated or incomplete reply cannot confirm a write, even with a success status.
function answers(method: string, { kind, id, clientId }: Expected): Check {
  const states = kind === 'order' ? ORDER_STATES : CONDITIONAL_STATES;
  const valid = (row?: Order | Conditional) =>
    typeof row?.id === 'string' &&
    row.id.trim() !== '' &&
    states.has(row.status) &&
    (id === undefined || row.id === id) &&
    (clientId === undefined || row.clientId === clientId);
  return (data) => {
    if (method === 'GET' && id === undefined) {
      const rows = kind === 'order' ? data.orders : data.conditionals;
      return Array.isArray(rows) && rows.every(valid);
    }
    const row = data[kind];
    if (!valid(row)) return false;
    if (method === 'DELETE') return row?.status === 'cancelled';
    if (id !== undefined) return true;
    if (typeof data.repeated !== 'boolean') return false;
    if (kind === 'conditional' || data.toSign === null) return true;
    return typeof data.toSign?.hash === 'string' && data.toSign.typedData?.primaryType === 'Trade';
  };
}

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class Callside {
  readonly #url: string;
  readonly #fetch: Fetch;
  readonly #auth: Pick<Options, 'key' | 'wallet'>;
  /** How far Callside's clock is ahead of this machine's. A signature is only good for a minute. */
  #aheadMs = 0;

  constructor({ url, key, wallet, fetch: ownFetch }: Options) {
    // `fetch` would repeat a malformed key in its error.
    if (key && !/^[\w-]+$/.test(key)) {
      throw new TypeError('This is not an API key. A key has only letters, digits, - and _. Copy it again.');
    }
    const given = typeof url === 'string' ? url.replace(/\/+$/, '') : '';
    const origin = serviceOrigin(given);
    if (!origin) {
      const bare = pathless(given);
      throw new TypeError(
        bare
          ? `Use just the Callside origin, without a path: ${bare}`
          : 'Set the Callside origin. Use HTTPS or a loopback HTTP address.',
      );
    }
    this.#url = origin;
    this.#fetch = ownFetch ?? ((url, request) => fetch(url, request));
    this.#auth = { key, wallet };
  }

  /** Tradable tokens with live prices. `all` also lists tokens that can't be traded here. */
  tokens = (filter?: { query?: string | undefined; all?: boolean | undefined } | string, all = false) =>
    this.#get<{ market: Market; tokens: Token[] }>(
      '/v1/tokens',
      typeof filter === 'object' ? filter : { query: filter, all: all || undefined },
      field('tokens', Array.isArray),
    );
  token = (symbol: string) =>
    this.#get<TokenDetail>(
      `/v1/tokens/${encodeURIComponent(symbol)}`,
      {},
      field('symbol', (s) => typeof s === 'string'),
    );
  quote = async (request: QuoteRequest) =>
    (
      await this.#send<{ quote: Preview }>(
        'POST',
        '/v1/quotes',
        request,
        field('quote', (q) => isObject(q) && isObject(q.readiness)),
      )
    ).quote;
  portfolio = () => this.#get<Portfolio>('/v1/portfolio', {}, field('holdings', Array.isArray));
  limits = () => this.#get<Limits>('/v1/limits', {}, field('limits', isObject));
  /** Trades by agents with a public record. */
  calls = async (filter: CallFilter = {}) =>
    (await this.#get<{ calls: Call[] }>('/v1/calls', filter, field('calls', Array.isArray))).calls;

  /**
   * Places an order. Set `clientId` and the client may resend it after a dropped connection; the server places it once.
   * Without one it is sent once, under an id made up for it: after an `uncertain` error, look it up with the error's
   * `clientId` before sending it again.
   */
  place = (order: NewOrder) =>
    this.#place<Placed>('order', { ...order, clientId: order.clientId ?? crypto.randomUUID() }, !!order.clientId);
  buy = (symbol: string, usd: number, more: Omit<NewOrder, keyof Trade> = {}) =>
    this.place({ ...more, symbol, side: 'buy', amount: { value: usd, unit: 'usd' } });
  sell = (symbol: string, amount: Amount, more: Omit<NewOrder, keyof Trade> = {}) =>
    this.place({ ...more, symbol, side: 'sell', amount });

  order = (id: string) => this.#one('GET', 'order', id);
  orders = async (filter: ListFilter<OrderStatus> = {}) =>
    (
      await this.#get<{ orders: Order[] }>(
        PATHS.order,
        filter,
        answers('GET', { kind: 'order', clientId: filter.clientId }),
      )
    ).orders;
  cancel = (id: string) => this.#one('DELETE', 'order', id);

  /**
   * Sets a stop or limit order. Needs an API key, because it fires inside that connection's limits. With a `clientId`,
   * the client may resend it after a dropped connection, and sending it again returns the first, even after it fired or
   * was cancelled. Without one it is sent once, and an identical one returns the first only while it waits.
   */
  placeConditional = (order: NewConditional) => this.#place<PlacedConditional>('conditional', order, !!order.clientId);
  conditional = (id: string) => this.#one('GET', 'conditional', id);
  conditionals = async (filter: ListFilter<ConditionalStatus> & { openOnly?: boolean | undefined } = {}) =>
    (
      await this.#get<{ conditionals: Conditional[] }>(
        PATHS.conditional,
        filter,
        answers('GET', { kind: 'conditional', clientId: filter.clientId }),
      )
    ).conditionals;
  cancelConditional = (id: string) => this.#one('DELETE', 'conditional', id);

  /**
   * Approves an order as the account's owner, within a minute of placing it. `signature` is the wallet's answer to
   * `toSign.typedData`.
   */
  approve = (id: string, toSign: ToSign, signature: Hex) =>
    this.#one('POST', 'order', id, { hash: toSign.hash, signature });

  async #one<K extends Expected['kind']>(method: 'GET' | 'DELETE' | 'POST', kind: K, id: string, approval?: object) {
    const path = `${PATHS[kind]}/${encodeURIComponent(id)}${approval ? '/approve' : ''}`;
    const reply = await this.#send<Pick<Placed & PlacedConditional, K>>(
      method,
      path,
      approval,
      answers(method, { kind, id }),
    );
    return reply[kind];
  }

  /**
   * Waits for an order to be filled or refused. Returns it as it stands when `timeoutMs` runs out. One that still awaits
   * approval, is queued, or is held can fill after that. Throws if the order couldn't be read once in all that time.
   */
  settled = async (id: string, timeoutMs = SETTLES_MS): Promise<Order> => {
    const until = performance.now() + timeoutMs;
    const path = `${PATHS.order}/${encodeURIComponent(id)}`;
    let order: Order | undefined;
    for (let wait = 250; ; wait = Math.min(wait * 1.5, 3_000)) {
      let lost: unknown;
      try {
        const answerMs = Math.min(until - performance.now(), ANSWER_MS);
        ({ order } = await this.#poll(path, id, answerMs));
        if (SETTLED.has(order.status)) return order;
      } catch (err) {
        if (!(err instanceof CallsideError && (err.uncertain || err.status === 429))) throw err;
        lost = err;
      }
      const left = until - performance.now();
      if (left > 0) await sleep(Math.min(wait, left));
      if (left <= wait || performance.now() >= until) {
        if (order) return order;
        throw lost;
      }
    }
  };

  async #poll(path: string, id: string, ms: number) {
    // Both wallet signing and a custom fetch can outlive an aborted request.
    const controller = new AbortController();
    const timeout = new CallsideError('no_answer', 'No answer from Callside before the timeout.', 0);
    if (ms <= 0) throw timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeout);
        controller.abort();
      }, ms);
    });
    try {
      const request = this.#ask<{ order: Order }>(
        'GET',
        path,
        '',
        answers('GET', { kind: 'order', id }),
        controller.signal,
      );
      return await Promise.race([request, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  #get<T>(path: string, query: object, check: Check): Promise<T> {
    const given = Object.entries(query).filter(([, v]) => v !== undefined);
    const search = new URLSearchParams(given.map(([k, v]) => [k, String(v)]));
    return this.#send('GET', given.length ? `${path}?${search}` : path, undefined, check);
  }

  async #place<T>(kind: Expected['kind'], order: OrderOptions, resend: boolean): Promise<T> {
    const { clientId } = order;
    try {
      return await this.#send<T>('POST', PATHS[kind], order, answers('POST', { kind, clientId }), resend);
    } catch (err) {
      if (err instanceof CallsideError) err.clientId = clientId;
      throw err;
    }
  }

  /**
   * Reads are tried again after a lost answer. A write is sent once, unless `resend` says the server places it once
   * per id. Then it is sent again only when no answer came or the server failed, never after a refusal or a reply.
   */
  async #send<T>(method: string, path: string, body: object | undefined, check: Check, resend = false): Promise<T> {
    const text = body ? JSON.stringify(body) : '';
    const reading = method === 'GET';
    const tries = reading || resend ? TRIES : 1;
    let lost: CallsideError | undefined;
    for (let n = 1; ; n++) {
      try {
        return await this.#ask<T>(method, path, text, check);
      } catch (err) {
        // A later refusal, even by the wallet, can't rule out an earlier write.
        if (!(err instanceof CallsideError) || !err.uncertain) throw lost ?? err;
        if (n >= tries || !(reading || err.status === 0 || err.status >= 500)) throw err;
        if (!reading) lost = err;
        await sleep(300 * 2 ** n);
      }
    }
  }

  async #ask<T>(method: string, path: string, body: string, check: Check, signal?: AbortSignal): Promise<T> {
    for (let corrected = false; ; corrected = true) {
      const auth = await this.#signature(method, path, body);
      signal?.throwIfAborted();
      const { response, text } = await this.#answer(`${this.#url}${path}`, {
        method,
        headers: { ...(body && { 'content-type': 'application/json' }), ...auth },
        // A redirect would send the signed request to another address.
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(ANSWER_MS),
        ...(body && { body }),
      });
      signal?.throwIfAborted();
      const data = read(text);
      if (response.ok && data && !('error' in data) && check(data)) return data as T;
      const { code, message } = data?.error ?? {};
      if (response.ok || typeof code !== 'string' || !code.trim() || typeof message !== 'string' || !message.trim()) {
        const { status } = response;
        // A gateway that timed out or failed stands in for Callside. Anything else unreadable didn't come from its API.
        if (status === 408 || status >= 500) {
          throw new CallsideError('no_answer', `No answer from Callside at ${this.#url} (HTTP ${status}).`, status);
        }
        throw new CallsideError('unexpected_reply', `Unexpected reply from ${this.#url} (HTTP ${status}).`, status);
      }
      if (
        !corrected &&
        auth['x-callside-signature'] &&
        response.status === 401 &&
        code === 'bad_signature' &&
        this.#setClock(response)
      )
        continue;
      throw new CallsideError(code, message, response.status);
    }
  }

  async #answer(url: string, request: RequestInit) {
    try {
      const response = await this.#fetch(url, request);
      return { response, text: await response.text() };
    } catch (cause) {
      // Node only says "fetch failed" and keeps the reason one level down.
      const { message, cause: under } = (cause ?? {}) as Error & { cause?: { code?: string; message?: string } };
      const why = [message, under?.message || under?.code].filter(Boolean).join(', ');
      throw new CallsideError('no_answer', `No answer from ${this.#url}: ${why}`, 0, { cause });
    }
  }

  /** True when the refusal shows that this machine's clock was off. Signing again then works. */
  #setClock(response: Response): boolean {
    const theirs = Number(response.headers.get('x-callside-time'));
    const aheadMs = theirs - Date.now();
    if (!Number.isSafeInteger(theirs) || theirs <= 0 || Math.abs(aheadMs - this.#aheadMs) < 30_000) return false;
    this.#aheadMs = aheadMs;
    return true;
  }

  async #signature(method: string, path: string, body: string): Promise<Record<string, string>> {
    const { key, wallet } = this.#auth;
    if (key) return { authorization: `Bearer ${key}` };
    if (!wallet) return {};
    const time = Date.now() + this.#aheadMs;
    const digest = await sha256(body);
    const message = `Callside request\naccount: ${wallet.account}\n${method} ${path}\nbody sha256: ${digest}\ntime: ${time}`;
    return {
      'x-callside-account': wallet.account,
      'x-callside-time': String(time),
      'x-callside-signature': await wallet.signMessage(message),
    };
  }
}
