import { describe, expect, test } from 'bun:test';

const root = `${import.meta.dir}/..`;
const json = (path: string) => Bun.file(`${root}/${path}`).json();
const text = (path: string) => Bun.file(`${root}/${path}`).text();
const pluginFiles = () => [...new Bun.Glob('**/*').scanSync({ cwd: `${root}/plugin`, dot: true })].sort();

describe('claude code plugin', () => {
  test('the marketplace lists the plugin folder under the manifest name', async () => {
    const marketplace = await json('.claude-plugin/marketplace.json');
    const manifest = await json('plugin/.claude-plugin/plugin.json');
    expect(marketplace.name).toBe('callsidetrading');
    expect(marketplace.plugins).toEqual([{ name: 'callside', source: './plugin', category: 'development' }]);
    expect(manifest.name).toBe('callside');
  });

  test('ships only Markdown and its manifest, so nothing runs on its own', async () => {
    expect(pluginFiles()).toEqual(['.claude-plugin/plugin.json', 'README.md', 'skills/build/SKILL.md']);
    expect(Object.keys(await json('plugin/.claude-plugin/plugin.json')).sort()).toEqual([
      'author',
      'description',
      'displayName',
      'homepage',
      'keywords',
      'license',
      'name',
      'repository',
      'version',
    ]);
  });

  test('the skill may only read the handbook without asking', async () => {
    const [, frontmatter] = (await text('plugin/skills/build/SKILL.md')).split(/^---$/m);
    const fields = Object.fromEntries(
      (frontmatter ?? '')
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]),
    );
    expect(Object.keys(fields).sort()).toEqual(['allowed-tools', 'argument-hint', 'description', 'name']);
    expect(fields.name).toBe('build');
    expect(fields['allowed-tools']).toBe('WebFetch(domain:docs.callsidetrading.com)');
  });

  test('links only to Callside', async () => {
    const pages = await Promise.all(pluginFiles().map((file) => text(`plugin/${file}`)));
    const urls = pages.join('\n').match(/https?:\/\/[^\s)`"]*[^\s)`".,]/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url).toMatch(/^https:\/\/((docs\.)?callsidetrading\.com|github\.com\/callsidetrading\/sdk)(\/|$)/);
    }
  });

  test('stays out of the npm package', async () => {
    const { files } = await json('package.json');
    expect(files.filter((entry: string) => /^\.?\/?(\.claude-plugin|plugin)\b/.test(entry))).toEqual([]);
  });
});
