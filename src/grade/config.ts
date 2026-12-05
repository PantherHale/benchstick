/**
 * The user's grading settings, ~/.benchstick/checks.json (optional):
 *
 *   {
 *     "default":  { ...settings for every project... },
 *     "projects": {
 *       "/home/me/acme-shop": {
 *         "setupCommand": "npm ci",                    // installs deps; runs WITH network
 *         "checks": [{ "name": "unit", "kind": "test", "command": "npm run test:unit" }],
 *         "replaceDetected": false,                    // true = only your checks
 *         "disable": ["lint"],                         // drop detected checks by kind or name
 *         "testFileCommand": "npx --no-install vitest run {file}",
 *         "keepIgnored": ["node_modules"],
 *         "visual": { "start": "npm run dev -- --port {port}", "paths": ["/", "/pricing"] }
 *                   // or false to switch screenshots off
 *       }
 *     }
 *   }
 *
 * Project keys are repository roots (absolute). What you write always wins
 * over detection. Validation is strict: unknown keys are errors, so a typo
 * never silently does nothing.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CheckKind, CheckSpec, ProjectChecks, VisualConfig } from './types.ts';

export class ChecksConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChecksConfigError';
  }
}

export interface ProjectSettings {
  setupCommand?: string;
  checks?: CheckSpec[];
  replaceDetected?: boolean;
  disable?: string[];
  testFileCommand?: string;
  keepIgnored?: string[];
  visual?: VisualConfig | false;
}

export interface ChecksFile {
  default: ProjectSettings;
  projects: Record<string, ProjectSettings>;
}

const KINDS: readonly CheckKind[] = ['build', 'typecheck', 'lint', 'test'];
const PROJECT_KEYS = new Set(['setupCommand', 'checks', 'replaceDetected', 'disable', 'testFileCommand', 'keepIgnored', 'visual']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown, where: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new ChecksConfigError(`${where} must be a non-empty string`);
  return v;
}

function strList(v: unknown, where: string): string[] {
  if (!Array.isArray(v)) throw new ChecksConfigError(`${where} must be an array of strings`);
  return v.map((x, i) => str(x, `${where}[${i}]`));
}

function parseSettings(raw: unknown, where: string): ProjectSettings {
  if (!isObj(raw)) throw new ChecksConfigError(`${where} must be an object`);
  for (const k of Object.keys(raw)) if (!PROJECT_KEYS.has(k)) throw new ChecksConfigError(`${where} has unknown key "${k}"`);
  const s: ProjectSettings = {};
  if (raw['setupCommand'] !== undefined) s.setupCommand = str(raw['setupCommand'], `${where}.setupCommand`);
  if (raw['testFileCommand'] !== undefined) {
    s.testFileCommand = str(raw['testFileCommand'], `${where}.testFileCommand`);
    if (!/\{(file|dir)\}/.test(s.testFileCommand)) throw new ChecksConfigError(`${where}.testFileCommand must contain {file} or {dir}`);
  }
  if (raw['replaceDetected'] !== undefined) {
    if (typeof raw['replaceDetected'] !== 'boolean') throw new ChecksConfigError(`${where}.replaceDetected must be true or false`);
    s.replaceDetected = raw['replaceDetected'];
  }
  if (raw['disable'] !== undefined) s.disable = strList(raw['disable'], `${where}.disable`);
  if (raw['keepIgnored'] !== undefined) {
    s.keepIgnored = strList(raw['keepIgnored'], `${where}.keepIgnored`);
    for (const k of s.keepIgnored) if (k.includes('..') || k.startsWith('/')) throw new ChecksConfigError(`${where}.keepIgnored entries must be relative folder names`);
  }
  if (raw['checks'] !== undefined) {
    if (!Array.isArray(raw['checks'])) throw new ChecksConfigError(`${where}.checks must be an array`);
    s.checks = raw['checks'].map((c, i) => {
      const w = `${where}.checks[${i}]`;
      if (!isObj(c)) throw new ChecksConfigError(`${w} must be an object`);
      for (const k of Object.keys(c)) if (!['name', 'kind', 'command'].includes(k)) throw new ChecksConfigError(`${w} has unknown key "${k}"`);
      const kind = c['kind'];
      if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) throw new ChecksConfigError(`${w}.kind must be one of ${KINDS.join(', ')}`);
      return { name: str(c['name'], `${w}.name`), kind: kind as CheckKind, command: str(c['command'], `${w}.command`), source: 'user' as const, detail: 'checks.json' };
    });
  }
  if (raw['visual'] !== undefined) {
    const v = raw['visual'];
    if (v === false) s.visual = false;
    else {
      if (!isObj(v)) throw new ChecksConfigError(`${where}.visual must be an object or false`);
      for (const k of Object.keys(v)) if (!['start', 'paths', 'readySeconds', 'settleMs'].includes(k)) throw new ChecksConfigError(`${where}.visual has unknown key "${k}"`);
      const start = str(v['start'], `${where}.visual.start`);
      if (!start.includes('{port}')) throw new ChecksConfigError(`${where}.visual.start must contain {port}`);
      const paths = v['paths'] === undefined ? ['/'] : strList(v['paths'], `${where}.visual.paths`);
      for (const p of paths) if (!p.startsWith('/')) throw new ChecksConfigError(`${where}.visual.paths entries must start with "/"`);
      const num = (k: string, d: number): number => {
        const x = v[k];
        if (x === undefined) return d;
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) throw new ChecksConfigError(`${where}.visual.${k} must be a number >= 0`);
        return x;
      };
      s.visual = { start, paths, readySeconds: num('readySeconds', 60), settleMs: num('settleMs', 1500), source: 'user' };
    }
  }
  return s;
}

export function parseChecksFile(json: unknown, file = 'checks.json'): ChecksFile {
  if (!isObj(json)) throw new ChecksConfigError(`${file}: must be a JSON object`);
  for (const k of Object.keys(json)) if (k !== 'default' && k !== 'projects') throw new ChecksConfigError(`${file}: unknown key "${k}" (allowed: default, projects)`);
  const out: ChecksFile = { default: {}, projects: {} };
  if (json['default'] !== undefined) out.default = parseSettings(json['default'], `${file}: default`);
  if (json['projects'] !== undefined) {
    if (!isObj(json['projects'])) throw new ChecksConfigError(`${file}: projects must be an object`);
    for (const [k, v] of Object.entries(json['projects'])) out.projects[resolve(k)] = parseSettings(v, `${file}: projects["${k}"]`);
  }
  return out;
}

export function loadChecksFile(path: string): ChecksFile {
  if (!existsSync(path)) return { default: {}, projects: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ChecksConfigError(`${path}: not valid JSON (${(err as Error).message})`);
  }
  return parseChecksFile(raw, path);
}

/** Detected checks + default settings + project settings (in that order; later wins). */
export function applySettings(detected: ProjectChecks, file: ChecksFile, repoRoot: string, cliSetupCommand?: string): ProjectChecks {
  const out: ProjectChecks = { ...detected, checks: [...detected.checks], notes: [...detected.notes], keepIgnored: [...detected.keepIgnored] };
  for (const s of [file.default, file.projects[resolve(repoRoot)] ?? {}]) {
    if (s.replaceDetected) out.checks = out.checks.filter((c) => c.source === 'user');
    if (s.disable) {
      const before = out.checks.length;
      out.checks = out.checks.filter((c) => !s.disable!.includes(c.kind) && !s.disable!.includes(c.name));
      if (out.checks.length < before) out.notes.push(`disabled in checks.json: ${s.disable.join(', ')}`);
    }
    if (s.checks) {
      for (const c of s.checks) {
        out.checks = out.checks.filter((x) => x.name !== c.name);
        out.checks.push(c);
      }
    }
    if (s.testFileCommand) out.testFileCommand = s.testFileCommand;
    if (s.setupCommand) out.setupCommand = s.setupCommand;
    if (s.keepIgnored) out.keepIgnored = s.keepIgnored;
    if (s.visual === false) out.visual = null;
    else if (s.visual) out.visual = s.visual;
  }
  if (cliSetupCommand) out.setupCommand = cliSetupCommand;
  return out;
}
