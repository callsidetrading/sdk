import { type StructuredToolInterface, tool } from '@langchain/core/tools';
import { type CallsideReader, type CallsideToolOptions, marketTools } from './tools.js';

export type {
  CallsideReader,
  CallsideToolOptions,
  GetTokenInput,
  ListTokensInput,
  ReadFailure,
  TokenListing,
  TokenLookup,
  TokenSummary,
} from './tools.js';

/**
 * The same read-only `listTokens` and `getToken` tools as `@callside/sdk/ai`, typed like a LangChain toolkit's
 * `getTools()` so the array goes straight to `bindTools` or an agent. Invoked with a tool call, each tool returns a
 * `ToolMessage` whose content is the JSON result.
 */
export function callsideTools(client: CallsideReader, options: CallsideToolOptions = {}): StructuredToolInterface[] {
  const { listTokens, getToken } = marketTools(client, options);
  return [
    tool(listTokens.execute, {
      name: 'listTokens',
      description: listTokens.description,
      schema: listTokens.inputSchema,
    }),
    tool(getToken.execute, {
      name: 'getToken',
      description: getToken.description,
      schema: getToken.inputSchema,
    }),
  ];
}
