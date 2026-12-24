import { query, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { Callside } from '../../src/index.ts';
import { type Limits, limitsFrom, MARKET_ORIGIN, marketUrl, PAPER_ORIGIN, PaperDesk } from './guard.ts';
import { agentOptions, callsideServer, DEFAULT_MODEL } from './server.ts';

export const DEFAULT_PROMPT =
  'Check NVDA. If it is not on hold, size a buy of 4% of the paper account, check it, then submit it.';

export interface RunOptions {
  prompt: string;
  paper: { url: string; key: string };
  marketUrl: string;
  limits: Limits;
  model?: string;
  /** The whole environment of the Claude Code process the SDK starts. */
  env: Record<string, string | undefined>;
  log?: (line: string) => void;
}

const text = (content: unknown) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : '';

/** A refusal reads as its code and reason. Anything else prints as the model got it. */
function describe(result: string, isError: boolean) {
  if (!isError) return result;
  try {
    const { error } = JSON.parse(result) as { error: { code: string; message: string } };
    return `refused ${error.code}: ${error.message}`;
  } catch {
    return `refused ${result}`;
  }
}

export async function run({ prompt, paper, marketUrl: url, limits, model, env, log = console.log }: RunOptions) {
  const client = new Callside({ url: marketUrl(url) });
  const market = { tokens: client.tokens, token: client.token };
  const desk = new PaperDesk({ paper, market, limits });
  const options = agentOptions({ server: callsideServer(market, desk), model, env });
  let result: SDKResultMessage | undefined;
  for await (const message of query({ prompt, options })) {
    if (message.type === 'assistant') {
      for (const block of message.message.content)
        if (block.type === 'tool_use')
          log(`> ${block.name.replace(/^mcp__callside__/, '')} ${JSON.stringify(block.input)}`);
    } else if (message.type === 'user' && Array.isArray(message.message.content)) {
      for (const block of message.message.content)
        if (block.type === 'tool_result') log(`< ${describe(text(block.content), !!block.is_error)}`);
    } else if (message.type === 'result') {
      result = message;
    }
  }
  return result;
}

if (import.meta.main) {
  const env = process.env;
  if (!env.ANTHROPIC_API_KEY) {
    console.error("Set ANTHROPIC_API_KEY. The agent calls Anthropic's API on your key. Try `bun offline.ts` first.");
    process.exit(1);
  }
  if (!env.CALLSIDE_PAPER_KEY) {
    console.error('Set CALLSIDE_PAPER_KEY to the paper key for your competition entry.');
    process.exit(1);
  }
  const limits = limitsFrom(env);
  // The model's process gets no Callside settings or keys.
  const child = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('CALLSIDE_')));
  const result = await run({
    prompt: process.argv.slice(2).join(' ') || DEFAULT_PROMPT,
    paper: { url: env.CALLSIDE_PAPER_URL ?? PAPER_ORIGIN, key: env.CALLSIDE_PAPER_KEY },
    marketUrl: MARKET_ORIGIN,
    limits,
    model: env.CLAUDE_MODEL ?? DEFAULT_MODEL,
    env: child,
  });
  console.log(result?.subtype === 'success' ? result.result : `Stopped: ${result?.subtype ?? 'no result'}`);
  if (limits.dryRun) console.log('Dry run: nothing was recorded. Set CALLSIDE_PAPER_SUBMIT=yes to submit.');
}
