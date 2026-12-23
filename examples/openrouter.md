# Top up OpenRouter credits on Tempo

The [market reader](openrouter.ts) checks the OpenRouter account before running a model. Below $2 of
purchased credit, it requests $10 of credits and accepts a quote of up to 10.50 OUSD, once per UTC day.
These figures are example settings. A live run can spend real funds.

Your application controls the payment. The model can ask for public prices and trading holds. It cannot
change the budget, sign a payment or trade. No Callside key is needed.

## Setup

Build the SDK from the checkout containing this example. In an application using the built package, install
the optional peers `mppx@0.23.5`, `viem@2.58.13` and `zod@4.6.7`. The example also uses
`@openai/agents@0.23.2`. To run it from source, install the locked dependencies with
`bun install --frozen-lockfile --ignore-scripts` at the repository root, then run the commands below from the
SDK directory.

Keep the following settings in the host process, outside prompts and tool arguments.

| Setting                     | Value                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENROUTER_MANAGEMENT_KEY` | An account-level [billing key](https://openrouter.ai/settings/management-keys?preset=credit-purchasing) with only `billing:write` on an account enabled for purchases. |
| `TEMPO_BILLING_PRIVATE_KEY` | A dedicated, low-balance Tempo mainnet signer for the example. Never reuse a trading or treasury key. Your own code can supply a viem local account directly.          |
| `OPENROUTER_STATE_FILE`     | An absolute file path in an existing private, persistent directory. Use one file for all runs funding the same account.                                                |
| `OPENROUTER_API_KEY`        | A separate inference key for the same account. Only needed for a model run.                                                                                            |
| `OPENROUTER_MODEL`          | An OpenRouter model ID that supports function calling. Only needed for a model run.                                                                                    |

## Check the price

`bun --no-env-file examples/openrouter.ts --preview` asks OpenRouter for an unpaid quote. It never signs,
writes a billing record or runs a model. The charge includes OpenRouter's fee. A `chargeMicros` value of
`10500000` means 10.50 units of the selected token. Network gas, if charged to your wallet, is separate.
The live run requests a new quote and checks the limits again.

## Use it in an agent

Import `OpenRouterCredits` from `@callside/sdk/openrouter`. Pass the settings shown in
[openrouter.ts](openrouter.ts). Use whole US cents for the threshold, credit amount and both limits. The
minimum credit purchase is $5. Choose `OUSD` or `USDC.e` and fund that token on Tempo mainnet. The client
doesn't swap tokens. It compares purchased credits minus usage against the threshold, excluding restricted
grants. Set an inference spending limit separately on OpenRouter.

Call `ensure()` before inference. It checks an outstanding purchase first. For `pending`, wait
`retryAfterSeconds` and call it again. Proceed on `sufficient` or `credited`. Stop on an error or `review`.
The SDK uses pull mode and sends a signed payment only to OpenRouter. It leaves global fetch unchanged.

Once you have reviewed the settings and approved the spending limits, the live example is
`bun --no-env-file examples/openrouter.ts --run-with-top-up`. This can both purchase credits and incur
inference charges. The offline test `bun test test/openrouter.test.ts` needs no secrets or funds.

## Recover a purchase

A second transfer can debit the wallet again even with the same idempotency key. Keep the state file across
restarts. The client records the attempt before sending a payment. With a purchase ID it polls every 10 seconds.
Without one it checks once a minute with the original unpaid request. It never signs again during recovery.

An unconfirmed payment needs review after 10 minutes. An accepted or processing purchase needs review after
30 minutes. A failed payment stops the client immediately. Check the wallet and follow
[OpenRouter's recovery instructions](https://openrouter.ai/docs/guides/features/agent-credit-purchases#idempotency-and-errors)
with the purchase ID or original idempotency key and any transfer hash. Once an operator has verified the
outcome, call `await billing.closeReviewed(result.idempotencyKey)` with the key from the `review` result.
This keeps the attempted charge in the day's budget and allows future balance checks. Never automate this step.

The state file and its adjacent lock coordinate processes on one host. Separate files have independent budgets.
If a crash leaves a `.lock` file, verify that no funding process is active before removing only that stale lock.
Keep the billing record intact and resume with the same settings.
