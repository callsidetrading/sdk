import { createSdkMcpServer, type HookCallback, type Options, tool } from '@anthropic-ai/claude-agent-sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type CallsideReader, marketTools } from '../../src/tools.ts';
import { decisionShape, type PaperDesk } from './guard.ts';

export const SERVER = 'callside';
export const DEFAULT_MODEL = 'claude-opus-5-6';
export const TOOL_NAMES = [
  'listTokens',
  'getToken',
  'quotePaperDecision',
  'checkPaperDecision',
  'submitPaperDecision',
] as const;
export const ALLOWED_TOOLS = TOOL_NAMES.map((name) => `mcp__${SERVER}__${name}`);

const answer = (value: { ok: boolean }): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(!value.ok && { isError: true }),
});

const reads = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

/** The only tools the agent gets: two public market reads and three paper tools behind the desk's limits. */
export function callsideServer(market: CallsideReader, desk: PaperDesk) {
  const { listTokens, getToken } = marketTools(market);
  const { maxOrderUsd, maxDayUsd, symbols, dryRun } = desk.limits;
  const limits =
    `Limits set in code: $${maxOrderUsd} per decision, $${maxDayUsd} per UTC day, symbols ${symbols.join(', ')}, ` +
    'no buy or sale while a token is on hold, and no buy above 10% of the account.';
  return createSdkMcpServer({
    name: SERVER,
    version: '1.0.0',
    alwaysLoad: true,
    instructions: `Paper competition only. No tool can reach a live account or place a live order. ${limits}`,
    tools: [
      tool(
        'listTokens',
        listTokens.description,
        listTokens.inputSchema.shape,
        async (args) => answer(await listTokens.execute(args)),
        { annotations: reads },
      ),
      tool(
        'getToken',
        getToken.description,
        getToken.inputSchema.shape,
        async (args) => answer(await getToken.execute(args)),
        { annotations: reads },
      ),
      tool(
        'quotePaperDecision',
        `Size a paper decision in USD and show how much of today's allowance it would use. Records nothing. ${limits}`,
        decisionShape,
        async (args) => answer(await desk.quote(args)),
        { annotations: reads },
      ),
      tool(
        'checkPaperDecision',
        'Size a paper decision, then have the paper service validate it for this entry. Records nothing.',
        decisionShape,
        async (args) => answer(await desk.check(args)),
        { annotations: reads },
      ),
      tool(
        'submitPaperDecision',
        dryRun
          ? 'Dry run: sizes and checks the decision, counts it toward the day, and records nothing.'
          : 'Record the paper decision for the open round. The first decision of a round stands.',
        decisionShape,
        async (args) => answer(await desk.submit(args)),
        { annotations: { readOnlyHint: dryRun, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
      ),
    ],
  });
}

const allowed = new Set(ALLOWED_TOOLS);

/** A second lock behind `tools: []`: any call to a tool that isn't Callside's is denied. */
export const onlyCallside: HookCallback = async (input) => {
  if (input.hook_event_name === 'PreToolUse' && allowed.has(input.tool_name)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Only the Callside paper and market tools may run.',
    },
  };
};

export const SYSTEM_PROMPT = [
  'You trade a Callside paper competition entry. Decisions are simulated and never touch a live account.',
  'Read the market with listTokens and getToken. Before any decision, size it with quotePaperDecision.',
  'A buy is a percent of the paper account, a sale a percent of the holding, and a hold is 0.',
  'When a tool refuses, report the reason. Do not look for a way around a limit.',
].join(' ');

/**
 * Locked down: no built-in tools (no shell, files or web), only the Callside server, no settings or plugins from
 * disk, and every call outside the allow-list denied rather than prompted.
 */
export function agentOptions({
  server,
  model = DEFAULT_MODEL,
  env,
}: {
  server: ReturnType<typeof callsideServer>;
  model?: string;
  env: Record<string, string | undefined>;
}): Options {
  return {
    model,
    systemPrompt: SYSTEM_PROMPT,
    mcpServers: { [SERVER]: server },
    strictMcpConfig: true,
    tools: [],
    allowedTools: ALLOWED_TOOLS,
    permissionMode: 'dontAsk',
    hooks: { PreToolUse: [{ hooks: [onlyCallside] }] },
    settingSources: [],
    persistSession: false,
    maxTurns: 12,
    maxBudgetUsd: 1,
    // Five tools load up front, so the model sees no tool-search placeholder either.
    env: { ...env, ENABLE_TOOL_SEARCH: 'false' },
  };
}
