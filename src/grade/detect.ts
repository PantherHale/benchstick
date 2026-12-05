/**
 * Auto-detect a project's own checks (build, typecheck, lint, tests), the
 * command that runs ONE test file, and (for web apps) how to serve it for
 * screenshots. Pure: reads files through a FileReader, so it works on a
 * folder (the grading clone) or on a commit read straight from .git
 * (`grade --dry-run`, offline).
 *
 * Rules, in order; each kind (build/typecheck/lint/test) is taken from the
 * first ecosystem that provides it:
 *  - Node (package.json): scripts build / typecheck|type-check|check-types|tsc /
 *    lint / test (npm's placeholder "no test specified" is skipped), run with
 *    the package manager the lockfile names. No typecheck script but a
 *    tsconfig.json and TypeScript in the dependencies -> `npx --no-install tsc
 *    --noEmit`. One test file: vitest, jest, mocha, `node --test` recognised
 *    from the test script / dependencies.
 *  - Rust (Cargo.toml): cargo build / clippy / test, all `--offline`.
 *  - Go (go.mod): go build ./... / go vet ./... / go test ./...; one test
 *    file = `go test ./<its folder>`.
 *  - Python (pyproject.toml, setup.cfg, pytest.ini, tox.ini, requirements*):
 *    pytest when configured or listed; ruff / mypy when configured.
 *  - Makefile targets build / lint / test / check as a fallback.
 *
 * Everything detected runs with NO network (inside the OS sandbox), so
 * commands that would download things (npx without --no-install, cargo
 * without --offline) are avoided. Installing dependencies is the job of the
 * user's --setup-command (e.g. "npm ci"), which is never guessed.
 *
 * `npx --no-install` assumes npm 7+. Monorepos with per-package scripts are
 * only checked at the root.
 */
import type { CheckKind, CheckSpec, ProjectChecks, VisualConfig } from './types.ts';

export interface FileReader {
  /** File text, or null when absent / not a file. Paths are repo-relative with "/". */
  read(path: string): string | null;
  exists(path: string): boolean;
}

export const DEFAULT_TEST_FILE_PATTERN =
  String.raw`(^|/)(__tests__|tests?|spec)/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|/)test_[^/]+\.py$|_spec\.rb$`;

export const DEFAULT_KEEP_IGNORED = ['node_modules', '.venv', 'venv', '.pnpm-store', 'vendor', 'target', '.gradle'];

const NPM_PLACEHOLDER = /no test specified/;

function json(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function strMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof v !== 'object' || v === null) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === 'string') out[k] = x;
  return out;
}

function packageManager(r: FileReader, pkg: Record<string, unknown>): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  const pm = typeof pkg['packageManager'] === 'string' ? (pkg['packageManager'] as string) : '';
  if (pm.startsWith('pnpm')) return 'pnpm';
  if (pm.startsWith('yarn')) return 'yarn';
  if (pm.startsWith('bun')) return 'bun';
  if (r.exists('pnpm-lock.yaml')) return 'pnpm';
  if (r.exists('yarn.lock')) return 'yarn';
  if (r.exists('bun.lockb') || r.exists('bun.lock')) return 'bun';
  return 'npm';
}

const runScript = (pm: string, script: string): string => (pm === 'npm' ? (script === 'test' ? 'npm test' : `npm run ${script}`) : `${pm} run ${script}`);

interface Found {
  check: CheckSpec;
}

function add(out: Map<CheckKind, Found>, kind: CheckKind, name: string, command: string, detail: string): void {
  if (out.has(kind)) return;
  out.set(kind, { check: { name, kind, command, source: 'detected', detail } });
}

function detectNode(r: FileReader, out: Map<CheckKind, Found>, notes: string[]): { testFile: string | null; visual: VisualConfig | null } {
  const pkg = json(r.read('package.json'));
  if (!pkg) return { testFile: null, visual: null };
  const scripts = strMap(pkg['scripts']);
  const deps = { ...strMap(pkg['dependencies']), ...strMap(pkg['devDependencies']) };
  const pm = packageManager(r, pkg);
  if (scripts['build']) add(out, 'build', `${pm} build`, runScript(pm, 'build'), 'package.json script "build"');
  for (const s of ['typecheck', 'type-check', 'check-types', 'tsc', 'types']) {
    if (scripts[s]) {
      add(out, 'typecheck', `${pm} ${s}`, runScript(pm, s), `package.json script "${s}"`);
      break;
    }
  }
  if (!out.has('typecheck') && r.exists('tsconfig.json') && deps['typescript']) {
    add(out, 'typecheck', 'tsc', 'npx --no-install tsc --noEmit -p tsconfig.json', 'tsconfig.json + typescript dependency');
  }
  if (scripts['lint']) add(out, 'lint', `${pm} lint`, runScript(pm, 'lint'), 'package.json script "lint"');
  const test = scripts['test'];
  if (test && NPM_PLACEHOLDER.test(test)) notes.push('package.json "test" is npm\'s placeholder; skipped');
  else if (test) add(out, 'test', `${pm} test`, runScript(pm, 'test'), 'package.json script "test"');

  let testFile: string | null = null;
  const t = test ?? '';
  if (/\bvitest\b/.test(t) || (deps['vitest'] && !/\bjest\b/.test(t))) testFile = 'npx --no-install vitest run {file}';
  else if (/\bjest\b/.test(t) || deps['jest']) testFile = 'npx --no-install jest --runTestsByPath {file}';
  else if (/\bmocha\b/.test(t) || deps['mocha']) testFile = 'npx --no-install mocha {file}';
  else if (/\bnode\b[^&|;]*--test\b/.test(t)) testFile = 'node --test {file}';
  else if (/\bbun test\b/.test(t)) testFile = 'bun test {file}';
  if (test && !testFile) notes.push(`could not tell how to run one test file from "${t.slice(0, 80)}"; set testFileCommand in checks.json for kept/future tests`);

  let visual: VisualConfig | null = null;
  const dev = scripts['dev'] ?? '';
  if (deps['vite'] && /\bvite\b/.test(dev)) {
    visual = { start: 'npx --no-install vite --host 127.0.0.1 --port {port} --strictPort', paths: ['/'], readySeconds: 60, settleMs: 1500, source: 'detected' };
  } else if (deps['next'] && /\bnext\b/.test(dev)) {
    visual = { start: 'npx --no-install next dev -H 127.0.0.1 -p {port}', paths: ['/'], readySeconds: 120, settleMs: 2500, source: 'detected' };
  } else if (deps['astro'] && /\bastro\b/.test(dev)) {
    visual = { start: 'npx --no-install astro dev --host 127.0.0.1 --port {port}', paths: ['/'], readySeconds: 60, settleMs: 1500, source: 'detected' };
  }
  return { testFile, visual };
}

function detectRust(r: FileReader, out: Map<CheckKind, Found>): void {
  if (!r.exists('Cargo.toml')) return;
  add(out, 'build', 'cargo build', 'cargo build --offline --all-targets', 'Cargo.toml');
  add(out, 'lint', 'cargo clippy', 'cargo clippy --offline --all-targets -- -D warnings', 'Cargo.toml (clippy, if installed)');
  add(out, 'test', 'cargo test', 'cargo test --offline', 'Cargo.toml');
}

function detectGo(r: FileReader, out: Map<CheckKind, Found>): string | null {
  if (!r.exists('go.mod')) return null;
  add(out, 'build', 'go build', 'go build ./...', 'go.mod');
  add(out, 'lint', 'go vet', 'go vet ./...', 'go.mod');
  add(out, 'test', 'go test', 'go test ./...', 'go.mod');
  return 'go test ./{dir}';
}

function detectPython(r: FileReader, out: Map<CheckKind, Found>): string | null {
  const pyproject = r.read('pyproject.toml') ?? '';
  const setupCfg = r.read('setup.cfg') ?? '';
  const reqs = ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt'].map((f) => r.read(f) ?? '').join('\n');
  const isPy = pyproject !== '' || setupCfg !== '' || reqs !== '' || r.exists('setup.py');
  if (!isPy) return null;
  const all = `${pyproject}\n${setupCfg}\n${reqs}`;
  let testFile: string | null = null;
  if (/\[tool\.pytest|\bpytest\b/.test(all) || r.exists('pytest.ini') || /\[pytest\]/.test(r.read('tox.ini') ?? '')) {
    add(out, 'test', 'pytest', 'python -m pytest -q', 'pytest configured or listed');
    testFile = 'python -m pytest -q {file}';
  }
  if (/\[tool\.ruff|\bruff\b/.test(all) || r.exists('ruff.toml') || r.exists('.ruff.toml')) add(out, 'lint', 'ruff', 'ruff check .', 'ruff configured');
  if (/\[tool\.mypy|\bmypy\b/.test(all) || r.exists('mypy.ini')) add(out, 'typecheck', 'mypy', 'mypy .', 'mypy configured');
  return testFile;
}

function detectMake(r: FileReader, out: Map<CheckKind, Found>): void {
  const mk = r.read('Makefile') ?? r.read('makefile');
  if (!mk) return;
  const targets = new Set([...mk.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((m) => m[1] as string));
  if (targets.has('build')) add(out, 'build', 'make build', 'make build', 'Makefile target "build"');
  if (targets.has('lint')) add(out, 'lint', 'make lint', 'make lint', 'Makefile target "lint"');
  if (targets.has('test')) add(out, 'test', 'make test', 'make test', 'Makefile target "test"');
  else if (targets.has('check')) add(out, 'test', 'make check', 'make check', 'Makefile target "check"');
}

export function detectChecks(r: FileReader): ProjectChecks {
  const out = new Map<CheckKind, Found>();
  const notes: string[] = [];
  const node = detectNode(r, out, notes);
  detectRust(r, out);
  const go = detectGo(r, out);
  const py = detectPython(r, out);
  detectMake(r, out);
  const order: CheckKind[] = ['build', 'typecheck', 'lint', 'test'];
  const checks = order.flatMap((k) => (out.has(k) ? [(out.get(k) as Found).check] : []));
  if (checks.length === 0) notes.push('no build, typecheck, lint or test command found; add them in ~/.benchstick/checks.json');
  return {
    checks,
    testFileCommand: node.testFile ?? go ?? py,
    testFilePattern: DEFAULT_TEST_FILE_PATTERN,
    setupCommand: null,
    keepIgnored: [...DEFAULT_KEEP_IGNORED],
    visual: node.visual,
    notes,
  };
}

/** Fill `{file}` / `{dir}` in a one-test-file command (paths shell-quoted). */
export function testFileCommandFor(template: string, file: string): string {
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
  return template.replace(/\{file\}/g, q(file)).replace(/\{dir\}/g, q(dir));
}

export function isTestFile(path: string, pattern: string = DEFAULT_TEST_FILE_PATTERN): boolean {
  return new RegExp(pattern).test(path);
}
