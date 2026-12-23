import { type FunctionTool, tool } from '@openai/agents';
import {
  type CallsideReader,
  type CallsideToolOptions,
  marketTools,
  type ReadFailure,
  type TokenListing,
  type TokenLookup,
} from './tools.js';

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

type MarketTools = ReturnType<typeof marketTools>;
type ListTokensSchema = MarketTools['listTokens']['inputSchema'];
type GetTokenSchema = MarketTools['getToken']['inputSchema'];

export type CallsideFunctionTools = [
  listTokens: FunctionTool<unknown, ListTokensSchema, TokenListing | ReadFailure>,
  getToken: FunctionTool<unknown, GetTokenSchema, TokenLookup | ReadFailure>,
];

/**
 * The same read-only `listTokens` and `getToken` tools as `@callside/sdk/ai`, as OpenAI Agents SDK function tools
 * for an `Agent`'s `tools`. The runner checks the model's arguments against the shared schema before a tool reads
 * anything and sends the JSON result back to the model. Arguments that fail the check reach the model as the SDK's
 * generic tool error, and the client is never called.
 */
export function callsideTools(client: CallsideReader, options: CallsideToolOptions = {}): CallsideFunctionTools {
  const { listTokens, getToken } = marketTools(client, options);
  return [
    tool<ListTokensSchema, unknown, TokenListing | ReadFailure>({
      name: 'listTokens',
      description: listTokens.description,
      parameters: listTokens.inputSchema,
      execute: listTokens.execute,
    }),
    tool<GetTokenSchema, unknown, TokenLookup | ReadFailure>({
      name: 'getToken',
      description: getToken.description,
      parameters: getToken.inputSchema,
      execute: getToken.execute,
    }),
  ];
}
