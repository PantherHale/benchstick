import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCatalogCommand, type CatalogIo } from '../../src/commands/catalog.ts';
import { FAKE_KEY } from '../helpers/fake-transport.ts';

function io(dir: string, env: Record<string, string> = {}): CatalogIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
    env,
    now: () => new Date('2026-12-10T00:00:00Z'),
    providersFile: join(dir, 'providers.json'),
    modelsFile: join(dir, 'models.json'),
    pricesFile: join(dir, 'prices.json'),
  };
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'ys-catalog-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('providers: shows whether a key is set, never its value', () => {
  withDir((dir) => {
    const t = io(dir, { OPENAI_API_KEY: FAKE_KEY });
    assert.equal(runCatalogCommand(['providers'], t), 0);
    const text = t.stdout.join('');
    assert.match(text, /openai\s+openai\s+openai\s+OPENAI_API_KEY set/);
    assert.match(text, /anthropic\s+anthropic\s+anthropic\s+ANTHROPIC_API_KEY NOT set/);
    assert.match(text, /ollama\s+ollama\s+local\s+none needed/);
    assert.match(text, /openrouter\s+openai-compatible\s+many \(router\)/);
    assert.ok(!text.includes(FAKE_KEY));
  });
});

test('providers: a user provider file adds and replaces entries', () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, 'providers.json'),
      JSON.stringify([
        { id: 'groq', kind: 'openai-compatible', baseUrl: 'https://api.groq.example/openai/v1/', apiKeyEnv: 'GROQ_API_KEY', company: 'groq' },
        { id: 'ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:9999', local: true },
      ]),
    );
    const t = io(dir);
    runCatalogCommand(['providers'], t);
    const text = t.stdout.join('');
    assert.match(text, /groq\*\s+openai-compatible\s+groq\s+GROQ_API_KEY NOT set\s+https:\/\/api\.groq\.example\/openai\/v1\n/);
    assert.match(text, /ollama\*.*127\.0\.0\.1:9999/);
  });
});

test('models add writes models.json, then list shows it as unpriced with a hint', () => {
  withDir((dir) => {
    const t = io(dir);
    assert.equal(runCatalogCommand(['models', 'add', 'openrouter', 'deepseek/deepseek-v4'], t), 0);
    const added = t.stdout.join('');
    assert.match(added, /Added openrouter:deepseek\/deepseek-v4 \(company: deepseek\)/);
    assert.match(added, /No price is known/);
    assert.match(added, /did not contact the provider/);
    const saved = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8')) as { models: Array<Record<string, string>> };
    assert.equal(saved.models[0]?.model, 'deepseek/deepseek-v4');
    assert.equal(saved.models[0]?.addedAt, '2026-12-10T00:00:00.000Z');

    const l = io(dir);
    runCatalogCommand(['models', 'list', '--provider', 'openrouter'], l);
    assert.match(l.stdout.join(''), /openrouter:deepseek\/deepseek-v4\s+deepseek\s+user\s+UNPRICED/);
  });
});

test('models add: unknown provider and bad ids are refused', () => {
  withDir((dir) => {
    assert.throws(() => runCatalogCommand(['models', 'add', 'nope', 'x'], io(dir)), /unknown provider "nope"/);
    assert.throws(() => runCatalogCommand(['models', 'add', 'openai', 'gpt 6'], io(dir)), /no spaces/);
  });
});

test('models list: built-in models of every company are priced; local models are free', () => {
  withDir((dir) => {
    const t = io(dir);
    runCatalogCommand(['models', 'add', 'ollama', 'qwen3-coder:30b', '--company', 'alibaba'], t);
    const l = io(dir);
    runCatalogCommand(['models', 'list', '--json'], l);
    const models = JSON.parse(l.stdout.join('')) as Array<{ provider: string; model: string; company: string; priced: boolean }>;
    for (const p of ['anthropic', 'openai', 'google', 'xai']) {
      assert.ok(models.some((m) => m.provider === p && m.priced), `no priced ${p} model`);
    }
    const q = models.find((m) => m.model === 'qwen3-coder:30b');
    assert.equal(q?.company, 'alibaba');
    assert.equal(q?.priced, true);
  });
});

test('prices: shows last-updated per company, sources and staleness', () => {
  withDir((dir) => {
    const t = io(dir);
    assert.equal(runCatalogCommand(['prices'], t), 0);
    const text = t.stdout.join('');
    assert.match(text, /Price table last updated 2026-12-02/);
    assert.match(text, /openai\s+2026-12-02\s+8d/);
    assert.match(text, /anthropic\s+2026-11-03\s+37d/);
    assert.match(text, /gpt-6\.2-sol\s+openai\s+2\s+0\.1\s+10\s+official-page-2026-12-02 \(\+long-context tier\)/);
    assert.match(text, /grok-4\.7\s+xai.*secondary-source/);
    assert.match(text, /not confirmed on the company's own page/);

    const old = { ...io(dir), now: () => new Date('2027-06-01T00:00:00Z') };
    const outs: string[] = [];
    runCatalogCommand(['prices'], { ...old, out: (s) => outs.push(s) });
    assert.match(outs.join(''), /STALE/);
  });
});

test('prices: user overrides are listed and win', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'prices.json'), JSON.stringify([{ provider: 'openai', model: 'gpt-6.2-sol', input: 1, cachedInput: 0.05, output: 5 }]));
    const t = io(dir);
    runCatalogCommand(['prices', '--json'], t);
    const j = JSON.parse(t.stdout.join('')) as { overrides: number; entries: Array<{ model: string; source: string; input: number }> };
    assert.equal(j.overrides, 1);
    const sol = j.entries.filter((e) => e.model === 'gpt-6.2-sol');
    assert.equal(sol.length, 1);
    assert.equal(sol[0]?.source, 'user-override');
    assert.equal(sol[0]?.input, 1);
  });
});
