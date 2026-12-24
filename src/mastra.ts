import { createTool } from '@mastra/core/tools';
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

const readOnly = { annotations: { readOnlyHint: true } };

/**
 * The same read-only `listTokens` and `getToken` tools as `@callside/sdk/ai`, as Mastra tools for an `Agent`'s
 * `tools`. Mastra checks the model's arguments against the shared schema before a tool reads anything. Arguments that
 * fail the check reach the model as Mastra's validation error, and the client is never called.
 */
export function callsideTools(client: CallsideReader, options: CallsideToolOptions = {}) {
  const { listTokens, getToken } = marketTools(client, options);
  return {
    listTokens: createTool({
      id: 'listTokens',
      description: listTokens.description,
      inputSchema: listTokens.inputSchema,
      mcp: readOnly,
      execute: listTokens.execute,
    }),
    getToken: createTool({
      id: 'getToken',
      description: getToken.description,
      inputSchema: getToken.inputSchema,
      mcp: readOnly,
      execute: getToken.execute,
    }),
  };
}
