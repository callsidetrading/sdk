import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Credential } from 'mppx';
import { usdce } from 'viem/tokens';
import { inspectMarket } from '../examples/openrouter.js';
import { OpenRouterCredits, type OpenRouterOptions } from '../src/openrouter.js';
import { detail } from './fixtures.js';
import { challenge, offer, tempoWallet } from './tempo.js';

const url = 'https://openrouter.ai/api/v1/credits';
const purchases = `${url}/purchases`;
const id = 'pi_TestPurchase';
const balance = (usage = 9) => Response.json({ data: { total_credits: 10, total_usage: usage } });
const accepted = () => Response.json({ data: { id, status: 'awaiting_payment' } }, { status: 202 });
const receipt = (status: string, extra = {}) =>
  Response.json({
    data: { id, status, credit_amount_usd: '10.00', total_charged_usd: '10.50', ...extra },
  });
const advance = (seconds: number) => setSystemTime(new Date(Date.now() + seconds * 1000));
const intercept = () => spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
let http: ReturnType<typeof intercept>;
let directory: string;
let options: OpenRouterOptions;

beforeEach(async () => {
  http = intercept();
  setSystemTime(new Date('2026-12-23T12:00:00Z'));
  directory = await mkdtemp(join(tmpdir(), 'openrouter-'));
  options = {
    ...tempoWallet(),
    stateFile: join(directory, 'billing.json'),
    token: 'OUSD',
    managementKey: 'test-billing-key',
    thresholdCents: 200,
    topUpCents: 1000,
    maxChargeCents: 1050,
    dailyLimitCents: 1050,
  };
});

afterEach(async () => {
  http.mockRestore();
  setSystemTime();
  await rm(directory, { recursive: true, force: true });
});

const headers = (index: number) => new Headers(http.mock.calls[index]?.[1]?.headers);

test('rejects invalid limits, credentials, currencies and transient relative state paths locally', () => {
  for (const bad of [
    { thresholdCents: 0 },
    { topUpCents: 499 },
    { maxChargeCents: 999 },
    { dailyLimitCents: 1000 },
    { topUpCents: 500.1 },
    { maxChargeCents: 1_000_001, dailyLimitCents: 1_000_001 },
    { stateFile: 'relative.json' },
    { token: 'USDG' },
    { managementKey: 'cs_key_example' },
    { managementKey: ' ' },
    { managementKey: 'paper_secret' },
    { managementKey: `0x${'1'.repeat(64)}` },
  ])
    expect(() => new OpenRouterCredits({ ...options, ...bad } as OpenRouterOptions)).toThrow();
  expect(http).not.toHaveBeenCalled();
});

test('checks only purchased credits and never offers to pay for a failed balance request', async () => {
  http
    .mockResolvedValueOnce(balance(8))
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(Response.json({ data: { total_credits: 1 } }));
  const billing = new OpenRouterCredits(options);
  expect(await billing.ensure()).toEqual({ status: 'sufficient', balanceUsd: 2 });
  await expect(billing.ensure()).rejects.toThrow('HTTP 402');
  await expect(billing.ensure()).rejects.toThrow();
  expect(http.mock.calls.map(([endpoint]) => endpoint)).toEqual([url, url, url]);
  expect(JSON.stringify(billing)).not.toContain(options.managementKey);
});

test('previews only the selected USDC.e offer without signing or reserving funds', async () => {
  const alternate = challenge({ currency: usdce(4217).address, amount: '10300000' });
  http.mockResolvedValueOnce(
    new Response(null, {
      status: 402,
      headers: { 'WWW-Authenticate': `${challenge()}, ${alternate}` },
    }),
  );
  const billing = new OpenRouterCredits({ ...options, token: 'USDC.e' });
  expect(await billing.preview()).toEqual({ token: 'USDC.e', topUpCents: 1000, chargeMicros: 10_300_000 });
  expect(headers(0).has('payment-authorization')).toBe(false);
  expect(http).toHaveBeenCalledTimes(1);
  expect(await Bun.file(options.stateFile).exists()).toBe(false);
});

test('rejects an excessive fee, proof, wrong network, token, split, swap or push-only quote before signing', async () => {
  const signing = spyOn(options.account, 'signTransaction');
  const billing = new OpenRouterCredits(options);
  for (const invalid of [
    { amount: '10500001' },
    { amount: '0' },
    { amount: '9999999' },
    { amount: '1.05e7' },
    { currency: usdce(4217).address },
    { methodDetails: { chainId: 42431 } },
    { methodDetails: { chainId: 4217, supportedModes: ['push'] } },
    { methodDetails: { chainId: 4217, machineTokenEnabled: true } },
    { methodDetails: { chainId: 4217, splits: [{ amount: '10', recipient: options.account.address }] } },
  ]) {
    http.mockResolvedValueOnce(balance()).mockResolvedValueOnce(offer(invalid));
    await expect(billing.ensure()).rejects.toThrow();
  }
  expect(signing).not.toHaveBeenCalled();
  expect(await Bun.file(options.stateFile).exists()).toBe(false);
});

test('submits one real MPP pull credential, waits for matching credits and applies the UTC daily cap', async () => {
  http
    .mockResolvedValueOnce(balance())
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(receipt('processing'))
    .mockResolvedValueOnce(receipt('credited'))
    .mockResolvedValueOnce(balance());
  const billing = new OpenRouterCredits(options);
  const pending = await billing.ensure();
  expect(pending).toMatchObject({ status: 'pending', purchaseId: id, retryAfterSeconds: 10 });
  expect(http.mock.calls.map(([endpoint]) => endpoint)).toEqual([url, purchases, purchases]);
  for (const [, init] of http.mock.calls) {
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-billing-key');
  }
  const key = headers(1).get('idempotency-key');
  expect(key).toBeTruthy();
  expect(headers(2).get('idempotency-key')).toBe(key);
  expect(headers(1).has('payment-authorization')).toBe(false);
  for (const [, init] of http.mock.calls.slice(1)) {
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{"credit_amount_usd":"10.00"}');
  }
  const credential = Credential.deserialize(headers(2).get('payment-authorization')!);
  expect(credential.challenge.request.amount).toBe('10500000');
  expect(credential.payload).toMatchObject({ type: 'transaction' });
  const saved = await readFile(options.stateFile, 'utf8');
  expect(saved).not.toContain(options.managementKey);
  expect(saved).not.toContain('Payment ');
  expect(await billing.ensure()).toEqual(pending);
  advance(10);
  expect(await new OpenRouterCredits(options).ensure()).toEqual(pending);
  advance(10);
  const credited = { status: 'credited', purchaseId: id } as const;
  expect(await billing.ensure()).toEqual(credited);
  expect(await billing.ensure()).toEqual(credited);
  expect(http.mock.calls.slice(3).map(([endpoint]) => endpoint)).toEqual([`${purchases}/${id}`, `${purchases}/${id}`]);
  expect(headers(3).has('payment-authorization')).toBe(false);
  advance(61);
  await expect(billing.ensure()).rejects.toThrow('daily charge limit');
  advance(86400);
  http.mockResolvedValueOnce(balance()).mockResolvedValueOnce(offer()).mockResolvedValueOnce(accepted());
  expect(await billing.ensure()).toMatchObject({ status: 'pending' });
  expect(http).toHaveBeenCalledTimes(9);
  expect(headers(8).get('idempotency-key')).not.toBe(key);
});

test('after a lost paid response, restart only replays the original unpaid request even on a fresh 402', async () => {
  http
    .mockResolvedValueOnce(balance())
    .mockResolvedValueOnce(offer())
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(receipt('credited'));
  const pending = await new OpenRouterCredits(options).ensure();
  expect(pending).toMatchObject({ status: 'pending', retryAfterSeconds: 60 });
  const restarted = new OpenRouterCredits({ ...options, topUpCents: 500 });
  advance(60);
  expect(await restarted.ensure()).toEqual(pending);
  advance(60);
  expect(await restarted.ensure()).toMatchObject({ status: 'pending', purchaseId: id });
  for (const index of [3, 4]) {
    expect(headers(index).get('idempotency-key')).toBe(headers(2).get('idempotency-key'));
    expect(headers(index).has('payment-authorization')).toBe(false);
    expect(http.mock.calls[index]?.[1]?.body).toBe(http.mock.calls[2]?.[1]?.body);
  }
  advance(10);
  expect(await restarted.ensure()).toEqual({ status: 'credited', purchaseId: id });
});

test('polls a 503 purchase by ID and stops on a failed transfer', async () => {
  http
    .mockResolvedValueOnce(balance())
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(Response.json({ error: { metadata: { purchase_id: id } } }, { status: 503 }))
    .mockResolvedValueOnce(receipt('failed'));
  const billing = new OpenRouterCredits(options);
  expect(await billing.ensure()).toMatchObject({ status: 'pending', purchaseId: id });
  advance(10);
  expect(await billing.ensure()).toMatchObject({ status: 'review', purchaseId: id, reason: 'failed' });
  advance(86400);
  expect(await billing.ensure()).toMatchObject({ status: 'review' });
  expect(http).toHaveBeenCalledTimes(4);
});

test('refuses redirects, unknown transfers and inconsistent receipts without a second purchase', async () => {
  http
    .mockResolvedValueOnce(balance())
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { location: 'https://example.invalid/leak' } }))
    .mockResolvedValueOnce(
      new Response(null, { status: 503, headers: { location: `/api/v1/credits/purchases/${id}` } }),
    )
    .mockResolvedValueOnce(receipt('credited', { id: 'pi_Other' }))
    .mockResolvedValueOnce(receipt('credited', { total_charged_usd: '10.51' }))
    .mockResolvedValueOnce(receipt('awaiting_payment'));
  const billing = new OpenRouterCredits(options);
  expect(await billing.ensure()).toMatchObject({ status: 'pending', retryAfterSeconds: 60 });
  advance(60);
  expect(await billing.ensure()).toMatchObject({ status: 'pending', purchaseId: id });
  advance(10);
  for (let i = 0; i < 2; i++) await expect(billing.ensure()).rejects.toThrow('does not match');
  expect(await billing.ensure()).toMatchObject({ status: 'pending' });
  advance(600);
  expect(await billing.ensure()).toMatchObject({ status: 'review', reason: 'unconfirmed' });
  expect(http.mock.calls.every(([endpoint]) => String(endpoint).startsWith(url))).toBe(true);
});

test('stops polling an accepted purchase after 30 minutes', async () => {
  http.mockResolvedValueOnce(balance()).mockResolvedValueOnce(offer()).mockResolvedValueOnce(accepted());
  const billing = new OpenRouterCredits(options);
  await billing.ensure();
  advance(1800);
  expect(await billing.ensure()).toMatchObject({ status: 'review', purchaseId: id });
  expect(http).toHaveBeenCalledTimes(3);
});

test('only an operator closing a matching review can resume, without resetting the daily cap', async () => {
  http
    .mockResolvedValueOnce(balance())
    .mockResolvedValueOnce(offer())
    .mockResolvedValueOnce(accepted())
    .mockResolvedValueOnce(receipt('failed'))
    .mockResolvedValueOnce(balance());
  const billing = new OpenRouterCredits(options);
  const result = await billing.ensure();
  if (result.status !== 'pending') throw new Error('Expected a pending purchase.');
  await expect(billing.closeReviewed(result.idempotencyKey)).rejects.toThrow('No matching');
  advance(10);
  expect(await billing.ensure()).toMatchObject({ status: 'review' });
  await expect(billing.closeReviewed('another-purchase')).rejects.toThrow('No matching');
  await billing.closeReviewed(result.idempotencyKey);
  await expect(billing.closeReviewed(result.idempotencyKey)).rejects.toThrow('No matching');
  await expect(billing.ensure()).rejects.toThrow('daily charge limit');
  expect(http).toHaveBeenCalledTimes(5);
});

test('concurrent clients cannot submit together and unreadable state never resets the budget', async () => {
  http.mockResolvedValueOnce(balance()).mockResolvedValueOnce(offer()).mockResolvedValueOnce(accepted());
  const runs = await Promise.allSettled([
    new OpenRouterCredits(options).ensure(),
    new OpenRouterCredits(options).ensure(),
  ]);
  expect(runs.filter((run) => run.status === 'fulfilled')).toHaveLength(1);
  expect(http).toHaveBeenCalledTimes(3);
  await writeFile(options.stateFile, '{');
  await expect(new OpenRouterCredits(options).ensure()).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(3);
});

test('the example uses a separate inference key and offers only public market reads to OpenRouter', async () => {
  const complete = (message: object, finish_reason: string) =>
    Response.json({
      id: 'chatcmpl-demo',
      object: 'chat.completion',
      model: 'test/model',
      created: 1,
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }],
    });
  const call = { id: 'call-demo', type: 'function', function: { name: 'getToken', arguments: '{"symbol":"NVDA"}' } };
  http
    .mockResolvedValueOnce(balance(5))
    .mockResolvedValueOnce(complete({ content: null, tool_calls: [call] }, 'tool_calls'))
    .mockResolvedValueOnce(Response.json(detail({ symbol: 'NVDA' })))
    .mockResolvedValueOnce(complete({ content: 'NVDA is in its regular session.' }, 'stop'));
  const billing = new OpenRouterCredits(options);
  expect(await inspectMarket(billing, 'inference-only', 'test/model')).toBe('NVDA is in its regular session.');
  const chat = 'https://openrouter.ai/api/v1/chat/completions';
  expect(http.mock.calls.map(([endpoint]) => String(endpoint))).toEqual([
    url,
    chat,
    'https://callsidetrading.com/v1/tokens/NVDA',
    chat,
  ]);
  expect(headers(2).has('authorization')).toBe(false);
  for (const index of [1, 3]) {
    expect(headers(index).get('authorization')).toBe('Bearer inference-only');
    const body = String(http.mock.calls[index]?.[1]?.body);
    expect(body).not.toContain(options.managementKey);
    expect(body).not.toContain(options.account.address);
    expect(JSON.parse(body).tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual([
      'listTokens',
      'getToken',
    ]);
  }
});
