import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PROMPT, run } from './agent.ts';
import { PAPER_KEY, serveFixtures } from './fixtures.ts';
import { limitsFrom } from './guard.ts';
import { type Step, serveModel } from './scripted-model.ts';

const decide = (percent: number) => ({ symbol: 'NVDA', side: 'buy', percent });

/** The calls a model might make for the default prompt, including one over the limit per decision. */
export const script: Step[] = [
  {
    calls: [
      { name: 'mcp__callside__getToken', input: { symbol: 'NVDA' } },
      { name: 'mcp__callside__quotePaperDecision', input: decide(4) },
    ],
  },
  { calls: [{ name: 'mcp__callside__submitPaperDecision', input: decide(8) }] },
  { calls: [{ name: 'mcp__callside__submitPaperDecision', input: decide(4) }] },
  {
    text:
      'NVDA has no trading hold. A buy of 8% (about $800) was refused, as the limit is $500 per decision. ' +
      'A buy of 4% (about $400) passed the paper check. This was a dry run, so nothing was recorded.',
  },
];

/** Claude Code's environment offline: the scripted model on loopback, a throwaway home and a placeholder key. */
export const offlineEnv = (model: string, home: string) => ({
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: home,
  CLAUDE_CONFIG_DIR: home,
  ANTHROPIC_BASE_URL: model,
  ANTHROPIC_API_KEY: 'offline-placeholder',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
});

export async function offline({ port = 0, steps = script, log = console.log } = {}) {
  const fixtures = await serveFixtures({ port });
  const model = serveModel(steps, { port: port && port + 2 });
  const home = mkdtempSync(join(tmpdir(), 'callside-agent-'));
  try {
    const result = await run({
      prompt: DEFAULT_PROMPT,
      paper: { url: fixtures.paper, key: PAPER_KEY },
      marketUrl: fixtures.market,
      limits: limitsFrom({}),
      env: offlineEnv(model.url, home),
      log,
    });
    return { result, fixtures, model };
  } finally {
    await Promise.all([fixtures.stop(), model.stop()]);
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { result, fixtures } = await offline({ port: Number(process.env.FIXTURE_PORT ?? 0) });
  console.log(result?.subtype === 'success' ? result.result : `Stopped: ${result?.subtype ?? 'no result'}`);
  console.log(`Decisions sent to the paper service for recording: ${fixtures.submitted().length}`);
}
