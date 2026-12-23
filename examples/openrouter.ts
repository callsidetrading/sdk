import { setTimeout as wait } from 'node:timers/promises';
import { Agent, OpenAIProvider, Runner } from '@openai/agents';
import { privateKeyToAccount } from 'viem/accounts';
import { Callside } from '../src/index.js';
import { callsideTools } from '../src/openai-agents.js';
import { OpenRouterCredits } from '../src/openrouter.js';

export async function inspectMarket(billing: OpenRouterCredits, apiKey: string, model: string) {
  let result = await billing.ensure();
  while (result.status === 'pending') {
    await wait(result.retryAfterSeconds * 1000);
    result = await billing.ensure();
  }
  if (result.status === 'review')
    throw new Error(
      `Check the OpenRouter payment before continuing. Reference ${result.purchaseId ?? result.idempotencyKey}`,
    );

  const market = new Callside({ url: 'https://callsidetrading.com' });
  const agent = new Agent({
    name: 'Market reader',
    model,
    instructions: 'Use getToken to check the market. Report missing data explicitly.',
    tools: callsideTools(market),
  });
  const modelProvider = new OpenAIProvider({ apiKey, baseURL: 'https://openrouter.ai/api/v1', useResponses: false });
  const runner = new Runner({ modelProvider, tracingDisabled: true });
  const run = await runner.run(agent, 'What is the NVDA session, price and trading hold?', { maxTurns: 3 });
  return run.finalOutput;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== '--preview' && mode !== '--run-with-top-up')
    throw new Error('Use --preview for an unpaid quote. --run-with-top-up can spend real funds.');
  const {
    OPENROUTER_MANAGEMENT_KEY: managementKey,
    OPENROUTER_STATE_FILE: stateFile,
    TEMPO_BILLING_PRIVATE_KEY: key,
    OPENROUTER_API_KEY: apiKey,
    OPENROUTER_MODEL: model,
  } = process.env;
  if (!managementKey || !stateFile || !key || !/^0x[0-9a-f]{64}$/i.test(key))
    throw new Error('Set the OpenRouter management key, state file and separate Tempo billing key.');
  const billing = new OpenRouterCredits({
    managementKey,
    stateFile,
    account: privateKeyToAccount(key as `0x${string}`),
    token: 'OUSD',
    thresholdCents: 200,
    topUpCents: 1000,
    maxChargeCents: 1050,
    dailyLimitCents: 1050,
  });
  if (mode === '--preview') {
    console.log(await billing.preview());
  } else {
    if (!apiKey || apiKey === managementKey || !model)
      throw new Error('Set a separate OpenRouter inference key and model.');
    console.log(await inspectMarket(billing, apiKey, model));
  }
}
