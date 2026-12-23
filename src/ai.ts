import { type Tool, tool } from 'ai';
import {
  type CallsideReader,
  type CallsideToolOptions,
  type GetTokenInput,
  type ListTokensInput,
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

export type CallsideToolSet = {
  listTokens: Tool<ListTokensInput, TokenListing | ReadFailure>;
  getToken: Tool<GetTokenInput, TokenLookup | ReadFailure>;
};

export function callsideTools(client: CallsideReader, options: CallsideToolOptions = {}): CallsideToolSet {
  const { listTokens, getToken } = marketTools(client, options);
  return { listTokens: tool(listTokens), getToken: tool(getToken) };
}
