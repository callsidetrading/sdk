# Market data tools for the Vercel AI SDK

Use `listTokens` to see the current session and prices. Use `getToken` for one token’s reference price, Chainlink update time and trading hold. Both tools read public market data. Neither can place an order.

## Try it offline

From the repository root, install the locked dependencies with `bun install --frozen-lockfile --ignore-scripts`. Run `bun examples/ai.ts`. The example uses a fictional token and a fixed clock. Its Chainlink price is 30 seconds old. It needs no API keys or model provider.

## Build the adapter

Use the checkout containing this example. The earlier core SDK revision pinned in the main installation guide predates these tools. From the SDK directory, run `bun run build` and `npm pack --ignore-scripts`. Install the resulting local archive in your application along with the two peers below. Keep your model credentials in your application.

## Connect an existing model

The optional `@callside/sdk/ai` entry point needs Node.js 22 or later when used with Node. The example was tested with `ai@7.1.7` and `zod@4.6.7`. Install both in the application using the source build of this SDK. The base client works without either package.

Pass an existing language model into this function. Your provider may charge for model requests.

```ts
import { Callside } from '@callside/sdk';
import { callsideTools } from '@callside/sdk/ai';
import { generateText, stepCountIs, type LanguageModel } from 'ai';

const market = new Callside({ url: 'https://callsidetrading.com' });

export async function inspectMarket(model: LanguageModel) {
  return generateText({
    model,
    tools: callsideTools(market),
    stopWhen: stepCountIs(2),
    prompt: 'Check NVDA with getToken. Report its session, price and any trading hold.',
  });
}
```

Check `ok` before using a result. A missing price or unknown feed age is `null`. The app can hold a token during regular hours. Use `tradable` and `holdCode` for the market state. A price alone tells you nothing about account eligibility or whether a specific trade can fill.
