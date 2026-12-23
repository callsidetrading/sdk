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
 * `getTools()`. `bindTools` only offers them to the model; the agent or caller invokes them. Invoked with a tool call
 * that has a non-empty id, a tool returns a `ToolMessage` whose content is the JSON result. Invoked with plain
 * arguments, it returns the result object.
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
