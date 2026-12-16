/**
 * Tests for the plugin marketplaces this repository serves to customers who
 * added it before the shared catalogue (darkhunt-security/darkhunt) existed.
 * Codex reads `.agents/plugins/marketplace.json` and falls back to the Claude
 * Code file, whose `darkhunt-guard` is the wrong package for Codex.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

type Source = string | { source: string; path?: string; package?: string };
interface Marketplace {
  name: string;
  plugins: { name: string; source: Source }[];
}

const root = new URL('../', import.meta.url);
const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

const claude = readJson('.claude-plugin/marketplace.json') as Marketplace;
const codex = readJson('.agents/plugins/marketplace.json') as Marketplace;

const sourceOf = (marketplace: Marketplace, plugin: string) =>
  marketplace.plugins.find((p) => p.name === plugin)?.source;

describe('plugin marketplaces', () => {
  it('keep the name existing installs are registered under', () => {
    assert.equal(claude.name, 'darkhunt');
    assert.equal(codex.name, 'darkhunt');
  });

  it('list the same plugins for Claude Code and Codex', () => {
    const names = (m: Marketplace) => m.plugins.map((p) => p.name).sort();
    assert.deepEqual(names(claude), ['darkhunt-guard', 'darkhunt-telemetry']);
    assert.deepEqual(names(codex), names(claude));
  });

  it('give each agent its own darkhunt-guard package', () => {
    assert.deepEqual(sourceOf(claude, 'darkhunt-guard'), {
      source: 'npm',
      package: '@darkhunt-security/endpoint-claude-code',
    });
    assert.deepEqual(sourceOf(codex, 'darkhunt-guard'), {
      source: 'npm',
      package: '@darkhunt-security/endpoint-codex',
    });
  });

  it('point darkhunt-telemetry at the plugin in this repository', () => {
    const path = './plugins/darkhunt-telemetry';
    assert.equal(sourceOf(claude, 'darkhunt-telemetry'), path);
    assert.deepEqual(sourceOf(codex, 'darkhunt-telemetry'), { source: 'local', path });
    const plugin = readJson(`${path}/.claude-plugin/plugin.json`) as { name: string };
    assert.equal(plugin.name, 'darkhunt-telemetry');
  });
});
