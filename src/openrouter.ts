import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Mppx, tempo } from 'mppx/client';
import type { Client, LocalAccount } from 'viem';
import { ousd, usdce } from 'viem/tokens';
import { z } from 'zod';

const credits = 'https://openrouter.ai/api/v1/credits';
const purchases = `${credits}/purchases`;
const tokens = { OUSD: ousd(4217), 'USDC.e': usdce(4217) };
const microsPerCent = 10_000;
const minute = 60_000;
const day = 24 * 60 * minute;
const dollars = (cents: number) => (cents / 100).toFixed(2);

export interface OpenRouterOptions {
  managementKey: string;
  account: LocalAccount;
  /** A dedicated, persistent file shared by every run funding this account. */
  stateFile: string;
  token: keyof typeof tokens;
  thresholdCents: number;
  topUpCents: number;
  /** Include the quoted platform fee in both limits. */
  maxChargeCents: number;
  dailyLimitCents: number;
  client?: Client;
}

export type CreditResult =
  | { status: 'sufficient'; balanceUsd: number }
  | { status: 'credited'; purchaseId: string }
  | { status: 'pending'; idempotencyKey: string; purchaseId?: string; retryAfterSeconds: number }
  | { status: 'review'; idempotencyKey: string; purchaseId?: string; reason: 'failed' | 'unconfirmed' };

const purchaseId = z.string().regex(/^pi_[a-zA-Z0-9]{1,64}$/);
const attempt = z.strictObject({
  key: z.uuid(),
  startedAt: z.int().positive(),
  amountCents: z.int().min(500).max(1_000_000),
  chargeMicros: z.int().positive(),
  spentMicros: z.int().positive(),
  token: z.enum(['OUSD', 'USDC.e']),
  id: purchaseId.optional(),
  status: z.enum(['unconfirmed', 'awaiting_payment', 'processing', 'credited', 'failed', 'closed']),
  updatedAt: z.int().positive(),
});
type Attempt = z.infer<typeof attempt>;

const balance = z.object({
  data: z.object({ total_credits: z.number().nonnegative(), total_usage: z.number().nonnegative() }),
});
const usd = z
  .string()
  .regex(/^\d{1,5}(\.\d{1,6})?$/)
  .transform((value) => Math.round(Number(value) * 1_000_000));
const receipt = z.object({
  data: z.object({
    id: purchaseId,
    status: z.enum(['awaiting_payment', 'processing', 'credited', 'failed']),
    credit_amount_usd: usd,
    total_charged_usd: usd,
  }),
});
const charge = z.object({
  amount: z
    .string()
    .regex(/^[1-9]\d{0,10}$/)
    .transform(Number),
  currency: z.string(),
  recipient: z
    .string()
    .regex(/^0x[0-9a-f]{40}$/i)
    .refine((value) => !/^0x0+$/i.test(value)),
  methodDetails: z.object({
    chainId: z.literal(4217),
    supportedModes: z
      .array(z.string())
      .refine((modes) => modes.includes('pull'))
      .optional(),
    splits: z.array(z.never()).max(0).optional(),
    machineTokenEnabled: z.literal(false).optional(),
  }),
});

async function load(path: string): Promise<Attempt | undefined> {
  try {
    const saved = attempt.parse(JSON.parse(await readFile(path, 'utf8')));
    if (saved.spentMicros < saved.chargeMicros || (!saved.id && !['unconfirmed', 'closed'].includes(saved.status)))
      throw new Error('Invalid OpenRouter purchase state.');
    return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function save(path: string, value: Attempt) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
  await rename(temp, path);
}

async function withState<T>(path: string, run: (last?: Attempt) => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  try {
    return await run(await load(path));
  } finally {
    await unlink(lock);
  }
}

async function acceptedId(response: Response) {
  const location = response.headers.get('location');
  const path = purchaseId.safeParse(location?.match(/^\/api\/v1\/credits\/purchases\/([^/]+)$/)?.[1]).data;
  const body = (await response.json().catch(() => null)) as {
    data?: { id?: unknown };
    error?: { metadata?: { purchase_id?: unknown } };
  } | null;
  const id = purchaseId.safeParse(response.status === 202 ? body?.data?.id : body?.error?.metadata?.purchase_id);
  if (location && (!path || (id.success && id.data !== path))) return;
  return path ?? id.data;
}

/** Host-side billing only. Never pass the client or its credentials to a model. */
export class OpenRouterCredits {
  readonly #options: OpenRouterOptions;
  readonly #mpp;

  constructor(options: OpenRouterOptions) {
    const { managementKey, account, client, stateFile, thresholdCents, topUpCents, maxChargeCents, dailyLimitCents } =
      options;
    if (
      typeof managementKey !== 'string' ||
      !/^[a-zA-Z0-9._-]+$/.test(managementKey) ||
      /^(?:cs_key_|paper_|(?:0x)?[a-f0-9]{64}$)/i.test(managementKey)
    )
      throw new Error('Supply an OpenRouter billing management key.');
    if (!isAbsolute(stateFile)) throw new Error('Use an absolute path for the OpenRouter state file.');
    if (!Object.hasOwn(tokens, options.token) || account?.type !== 'local' || (client && client.chain?.id !== 4217))
      throw new Error('Use a dedicated Tempo mainnet signer and either OUSD or USDC.e.');
    if (
      ![thresholdCents, topUpCents, maxChargeCents, dailyLimitCents].every(Number.isSafeInteger) ||
      thresholdCents <= 0 ||
      topUpCents < 500 ||
      maxChargeCents < topUpCents ||
      maxChargeCents > 1_000_000 ||
      dailyLimitCents < maxChargeCents ||
      !Number.isSafeInteger(dailyLimitCents * microsPerCent)
    )
      throw new Error('Use whole cents, at least $5 in credits and charge limits that cover the purchase.');
    this.#options = { ...options };
    const token = tokens[options.token];
    this.#mpp = Mppx.create({
      polyfill: false,
      requireHttps: true,
      methods: [
        tempo.charge({
          account,
          getClient: client ? () => client : undefined,
          expectedChainId: 4217,
          currencies: [token],
          maxAtomicAmount: String(maxChargeCents * microsPerCent),
          feeToken: token.address,
          mode: 'pull',
          autoSwap: false,
        }),
      ],
    });
  }

  async #request(url: string, order?: { key: string; amountCents: number }, credential?: string) {
    const headers = new Headers({ authorization: `Bearer ${this.#options.managementKey}` });
    if (order) {
      headers.set('Content-Type', 'application/json');
      headers.set('Idempotency-Key', order.key);
    }
    if (credential) headers.set('Payment-Authorization', credential);
    return this.#mpp.rawFetch(url, {
      method: order ? 'POST' : 'GET',
      headers,
      body: order ? JSON.stringify({ credit_amount_usd: dollars(order.amountCents) }) : undefined,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
  }

  async #quote(order: { key: string; amountCents: number }) {
    const response = await this.#request(purchases, order);
    if (response.status !== 402) throw new Error(`OpenRouter did not offer a quote (HTTP ${response.status}).`);
    const { token, maxChargeCents } = this.#options;
    const payment = await this.#mpp.preparePayment(response);
    const { amount, currency } = charge.parse(payment.challenge.request);
    if (
      !payment.challenge.expires ||
      currency.toLowerCase() !== tokens[token].address.toLowerCase() ||
      amount < order.amountCents * microsPerCent ||
      amount > maxChargeCents * microsPerCent
    )
      throw new Error('The OpenRouter quote does not match the token or spending limit.');
    return { payment, amount };
  }

  /** Requests an unpaid quote. Does not sign or change the billing record. */
  async preview() {
    const { topUpCents, token } = this.#options;
    const { amount } = await this.#quote({ key: randomUUID(), amountCents: topUpCents });
    return { token, topUpCents, chargeMicros: amount };
  }

  /** After manual reconciliation only. Keep the charge in today's budget even if the transfer failed. */
  async closeReviewed(idempotencyKey: string): Promise<void> {
    const { stateFile } = this.#options;
    await withState(stateFile, async (last) => {
      if (!last || last.key !== idempotencyKey || last.status === 'closed' || this.#result(last).status !== 'review')
        throw new Error('No matching OpenRouter payment is awaiting review.');
      await save(stateFile, { ...last, status: 'closed', updatedAt: Date.now() });
    });
  }

  /** Run before inference. On pending, call again after retryAfterSeconds to check the same purchase. */
  async ensure(): Promise<CreditResult> {
    const { stateFile, thresholdCents, topUpCents, token, dailyLimitCents } = this.#options;
    return withState<CreditResult>(stateFile, async (last) => {
      if (last && last.status !== 'credited' && last.status !== 'closed') return this.#resume(last);
      // The balance endpoint can lag a confirmed purchase.
      if (last?.status === 'credited' && Date.now() - last.updatedAt < minute)
        return { status: 'credited', purchaseId: last.id! };

      const response = await this.#request(credits);
      if (!response.ok) throw new Error(`OpenRouter balance unavailable (HTTP ${response.status}).`);
      const { total_credits, total_usage } = balance.parse(await response.json()).data;
      const balanceUsd = Math.round((total_credits - total_usage) * 1_000_000) / 1_000_000;
      if (balanceUsd >= thresholdCents / 100) return { status: 'sufficient', balanceUsd };

      const startedAt = Date.now();
      const spent = last && Math.floor(last.startedAt / day) === Math.floor(startedAt / day) ? last.spentMicros : 0;
      const remaining = dailyLimitCents * microsPerCent - spent;
      if (remaining < topUpCents * microsPerCent) throw new Error('OpenRouter daily charge limit reached.');
      const order = { key: randomUUID(), amountCents: topUpCents };
      const { payment, amount } = await this.#quote(order);
      if (amount > remaining) throw new Error('OpenRouter daily charge limit reached.');
      const credential = await payment.createCredential();
      // Pull mode only signs locally. Persist before the first request that can move funds.
      const current: Attempt = {
        ...order,
        token,
        chargeMicros: amount,
        spentMicros: spent + amount,
        startedAt,
        updatedAt: Date.now(),
        status: 'unconfirmed',
      };
      await save(stateFile, current);
      return this.#submit(current, credential);
    });
  }

  async #submit(current: Attempt, credential?: string): Promise<CreditResult> {
    const response = await this.#request(purchases, current, credential).catch(() => undefined);
    if (response && (response.status === 202 || response.status === 503)) {
      current.id = await acceptedId(response);
      if (current.id && response.status === 202) current.status = 'awaiting_payment';
    }
    current.updatedAt = Date.now();
    await save(this.#options.stateFile, current);
    return this.#result(current);
  }

  async #resume(current: Attempt): Promise<CreditResult> {
    const result = this.#result(current);
    if (result.status !== 'pending' || Date.now() - current.updatedAt < result.retryAfterSeconds * 1000) return result;
    // The same idempotency key can still pay twice. Recovery never creates a credential.
    if (!current.id) return this.#submit(current);
    const response = await this.#request(`${purchases}/${current.id}`);
    if (!response.ok) throw new Error(`OpenRouter purchase status unavailable (HTTP ${response.status}).`);
    const data = receipt.parse(await response.json()).data;
    if (
      data.id !== current.id ||
      data.credit_amount_usd !== current.amountCents * microsPerCent ||
      data.total_charged_usd !== current.chargeMicros
    )
      throw new Error('The OpenRouter receipt does not match the pending payment.');
    if (current.status !== 'unconfirmed' || data.status !== 'awaiting_payment') current.status = data.status;
    current.updatedAt = Date.now();
    await save(this.#options.stateFile, current);
    return this.#result(current);
  }

  #result(current: Attempt): CreditResult {
    const { id: purchaseId, key: idempotencyKey, status, startedAt } = current;
    if (status === 'credited') return { status, purchaseId: purchaseId! };
    const deadline = startedAt + (status === 'unconfirmed' ? 10 : 30) * minute;
    if (status === 'failed' || Date.now() >= deadline)
      return { status: 'review', idempotencyKey, purchaseId, reason: status === 'failed' ? 'failed' : 'unconfirmed' };
    return { status: 'pending', idempotencyKey, purchaseId, retryAfterSeconds: purchaseId ? 10 : 60 };
  }
}
