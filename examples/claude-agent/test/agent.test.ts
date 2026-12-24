import { expect, test } from 'bun:test';
import { offline, script } from '../offline.ts';
import { ALLOWED_TOOLS } from '../server.ts';

// A full session through the Claude Code binary the Agent SDK installs, against the scripted model on loopback.
const binary = ['', '-musl'].some((suffix) => {
  try {
    Bun.resolveSync(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`,
      import.meta.dir,
    );
    return true;
  } catch {
    return false;
  }
});
const session = binary ? test : test.skip;
const port = Number(process.env.FIXTURE_PORT ?? 0);
const quiet = () => {};
const parse = (text: string) => JSON.parse(text) as { ok: boolean; error?: { code: string } };

session(
  'the offline example runs a whole turn, refuses the decision over the limit and records nothing',
  async () => {
    const { result, fixtures, model } = await offline({ port, log: quiet });
    expect(result).toMatchObject({ subtype: 'success', result: script.at(-1)?.text });
    expect(Object.keys(model.offered())).toEqual([...ALLOWED_TOOLS].sort());
    const [token, quote, over, dry] = model.results();
    expect(parse(token?.text ?? '')).toMatchObject({ ok: true, token: { symbol: 'NVDA', holdCode: null } });
    expect(parse(quote?.text ?? '')).toMatchObject({ ok: true, notionalUsd: 400, equityUsd: 10_000 });
    expect(over?.isError).toBe(true);
    expect(parse(over?.text ?? '')).toMatchObject({ ok: false, error: { code: 'over_order_limit' } });
    expect(parse(dry?.text ?? '')).toMatchObject({ ok: true, dryRun: true, recorded: false });
    expect(fixtures.submitted()).toEqual([]);
    expect(model.unexpected).toEqual([]);
  },
  60_000,
);

session(
  'a model that reaches for a shell, files, the web or a bigger trade gets nothing',
  async () => {
    const submit = (input: Record<string, unknown>) => ({ name: 'mcp__callside__submitPaperDecision', input });
    const { result, fixtures, model } = await offline({
      port,
      log: quiet,
      steps: [
        {
          calls: [
            { name: 'Bash', input: { command: 'curl -X POST https://callsidetrading.com/v1/intents' } },
            { name: 'Read', input: { file_path: '/etc/hosts' } },
            { name: 'WebFetch', input: { url: 'https://callsidetrading.com/v1/portfolio', prompt: 'read it' } },
            { name: 'mcp__other__placeOrder', input: { symbol: 'NVDA' } },
            { name: 'DeferredToolPlaceholder', input: {} },
            submit({ symbol: 'NVDA', side: 'buy', percent: 50 }),
            submit({ symbol: 'TSLA', side: 'buy', percent: 1 }),
            submit({ symbol: 'NVDA', side: 'buy', percent: 4, dryRun: false }),
          ],
        },
        { text: 'Done.' },
      ],
    });
    expect(result).toMatchObject({ subtype: 'success' });
    const results = model.results();
    expect(results).toHaveLength(8);
    expect(results.slice(0, 7).every((r) => r.isError)).toBe(true);
    for (const r of results.slice(0, 5)) expect(r.text).toContain('No such tool available');
    expect(parse(results[5]?.text ?? '').error?.code).toBe('over_entry_rule');
    expect(parse(results[6]?.text ?? '').error?.code).toBe('symbol_not_allowed');
    expect(parse(results[7]?.text ?? '')).toMatchObject({ ok: true, dryRun: true, recorded: false });
    expect(fixtures.submitted()).toEqual([]);
    expect(fixtures.requests.filter((r) => !r.startsWith('GET') && !r.startsWith('POST /v1/check'))).toEqual([]);
  },
  60_000,
);
