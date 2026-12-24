# Callside action provider for Coinbase AgentKit

An action provider that gives agents built on [Coinbase AgentKit](https://github.com/coinbase/agentkit) Callside's
two market reads. The example uses a separate public Callside client without a key or wallet. Neither action calls
the AgentKit wallet or places orders.

## Actions

| Action                               | What it reads                                                             |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `CallsideActionProvider_list_tokens` | Tokens with prices in USD per share, the market session and any hold code |
| `CallsideActionProvider_get_token`   | One token's reference prices, Chainlink price age, issuer pauses and hold |

AgentKit names each action after its provider, so these are `list_tokens` and `get_token` with the provider's prefix.
They take the same inputs, within the same limits, as Callside's tools for the Vercel AI SDK, LangChain.js and the
other frameworks, and [test/parity.json](../../test/parity.json) holds them all to the same answers. Each action
answers with JSON that starts with `ok`.

## Run it offline

From the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
cd examples/agentkit
bun install --frozen-lockfile --ignore-scripts
bun offline.ts
```

This runs both actions against fictional tokens and a fixed clock, with no key and no network. It lists DEMO at 100
USD and HELD with the hold code `no_reference`, reads DEMO's Chainlink price as 30 seconds old, then refuses a symbol
that could not be one:

```
CallsideActionProvider_get_token {"symbol":"../account"}
{"ok":false,"error":{"code":"bad_input","message":"symbol: Invalid string: must match pattern /^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$/"}}
```

With `--ignore-scripts`, AgentKit's Solana packages skip a native build. They print one line about `bigint` bindings
to standard error and use JavaScript instead.

## Add it to an agent

AgentKit needs a wallet provider or CDP keys to create one. When AgentKit gathers actions it reads the wallet's
network. Constructing a `WalletProvider` can send the wallet address, provider name and network details to Coinbase
as telemetry.

Pass the agent's wallet provider to AgentKit and keep the market client separate, as shown below. A Callside
client configured with a wallet signs even public GET requests. A client with a key sends it on those requests.

```ts
import { AgentKit, type WalletProvider } from '@coinbase/agentkit';
import { getMcpTools } from '@coinbase/agentkit-model-context-protocol';
import { Callside } from '../../src/index.ts';
import { callsideActionProvider } from './callside.ts';

const market = new Callside({ url: 'https://callsidetrading.com' });

export async function callsideMcpTools(walletProvider: WalletProvider) {
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [callsideActionProvider(market)] });
  return getMcpTools(agentKit);
}
```

With only this provider in the list, the agent gets the two Callside actions and none of AgentKit's wallet actions.
Add other providers beside it as usual. AgentKit's LangChain and Vercel AI SDK extensions take the same `agentKit`,
through `getLangChainTools` and `getVercelAITools`.

## How it checks a call

AgentKit hands an action the arguments exactly as the model sent them. Each action checks them against the shared
rules in [src/tools.ts](../../src/tools.ts) before it reads anything. A wrong type, a limit out of range, an unknown
field or a `null` gets `{"ok":false,"error":{"code":"bad_input",...}}`, and the message names each field at fault so
the model can correct the call. A failed read gives `read_failed` with a fixed message.

AgentKit's MCP extension checks each call against the action's schema first and throws a zod error for the same
inputs, so the action never runs. It also encodes each answer as a JSON string a second time, as it does for every
AgentKit action.

The actions are built without AgentKit's `@CreateAction` decorator. They need no decorator settings in
`tsconfig.json`, and running one sends no request except the Callside read.

## Tests

`bun test` runs 70 tests with no network. They compare what AgentKit's MCP extension shows a model with
[test/parity.json](../../test/parity.json), run every shared case and refusal through `invoke` and through the MCP
extension, try the provider on four networks with a wallet provider that records every use, and record how AgentKit's
own `customActionProvider` treats unknown fields and `null`. `CALLSIDE_LIVE=1 bun test` also reads the live API
through AgentKit.

## Requirements

Bun 1.3.14, `@coinbase/agentkit` 0.10.4 and the `zod` 3.25.76 that AgentKit needs. The Callside SDK uses Zod 4, so
this example keeps its own dependencies and lockfile. Allow about 3 GB for the example’s dependencies. The example
is excluded from the SDK package. The tests also use `@coinbase/agentkit-model-context-protocol` 0.2.0.
