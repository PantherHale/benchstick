import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedApi, countParams, extractApi, matchApi } from '../../src/grade/api-shape.ts';
import { addedLines, parsePatch } from '../../src/grade/patch.ts';

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 export const x = 1;
-export const y = 2;
+export const y = 3;
+export function z() {}
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1 @@
+// Co-Authored-By: Claude
diff --git a/old.txt b/old.txt
deleted file mode 100644
index 4444444..0000000
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/img.png b/img.png
new file mode 100644
index 0000000..5555555
GIT binary patch
literal 3
KcmZ?wbhEZ

literal 0
HcmV?d00001

diff --git "a/sp ace.ts" "b/sp ace.ts"
--- "a/sp ace.ts"
+++ "b/sp ace.ts"
@@ -1 +1 @@
-a
+b
`;

test('parsePatch: files, statuses, added/removed lines, binary, quoted paths', () => {
  const f = parsePatch(PATCH);
  assert.deepEqual(f.map((x) => [x.path, x.status, x.binary]), [
    ['src/a.ts', 'modified', false],
    ['src/new.ts', 'added', false],
    ['old.txt', 'deleted', false],
    ['img.png', 'added', true],
    ['sp ace.ts', 'modified', false],
  ]);
  assert.deepEqual(f[0]?.added, ['export const y = 3;', 'export function z() {}']);
  assert.deepEqual(f[0]?.removed, ['export const y = 2;']);
  assert.deepEqual(f[2]?.removed, ['bye']);
  assert.deepEqual(f[3]?.added, [], 'binary payload is not "added lines"');
  assert.equal(addedLines(f).length, 4);
  assert.deepEqual(parsePatch(''), []);
});

test('countParams handles generics, defaults, arrows, destructuring', () => {
  assert.equal(countParams(''), 0);
  assert.equal(countParams('  '), 0);
  assert.equal(countParams('a'), 1);
  assert.equal(countParams('a: Map<string, number>, b = (x, y) => x + y, { c, d }: Opts'), 3);
  assert.equal(countParams('a, b,'), 2);
  assert.equal(countParams("s = 'a,b', t"), 2);
});

test('extractApi: TypeScript / JavaScript', () => {
  const src = `
// export function commentedOut(a) {}
export function parse(text: string, opts?: Opts): Item[] { return []; }
export async function load(path) {}
export default function (x, y) {}
export class Parser {}
export interface Opts { strict: boolean }
export type Item = string;
export const fmt = (a: number, b: number) => a + b;
export const one = x => x;
export const fn = function (a) {};
export const VERSION = '1';
const inner = 1;
export { inner as renamed, other };
function hidden(a, b) {}
`;
  const api = extractApi('src/p.ts', src);
  const m = Object.fromEntries(api.map((s) => [s.name, [s.kind, s.arity]]));
  assert.deepEqual(m['parse'], ['function', 2]);
  assert.deepEqual(m['load'], ['function', 1]);
  assert.deepEqual(m['default'], ['function', 2]);
  assert.deepEqual(m['Parser'], ['class', null]);
  assert.deepEqual(m['Opts'], ['type', null]);
  assert.deepEqual(m['Item'], ['type', null]);
  assert.deepEqual(m['fmt'], ['function', 2]);
  assert.deepEqual(m['one'], ['function', 1]);
  assert.deepEqual(m['fn'], ['function', 1]);
  assert.deepEqual(m['VERSION'], ['const', null]);
  assert.deepEqual(m['renamed'], ['const', null]);
  assert.equal(m['hidden'], undefined);
  assert.equal(m['commentedOut'], undefined);
  assert.deepEqual(extractApi('README.md', 'export function x() {}'), []);
});

test('extractApi: Python, Go, Rust', () => {
  const py = extractApi('a.py', 'def parse(text, strict=False):\n    pass\nclass Parser:\n    def run(self, x):\n        pass\ndef _private(a):\n    pass\n');
  assert.deepEqual(py.map((s) => [s.name, s.kind, s.arity]), [['parse', 'function', 2], ['Parser', 'class', null], ['run', 'method', 1]]);
  const go = extractApi('a.go', 'package a\nfunc Parse(s string, n int) error { return nil }\nfunc (p *P) Run(x int) {}\nfunc private() {}\ntype P struct{}\ntype I interface{}\n');
  assert.deepEqual(go.map((s) => [s.name, s.kind, s.arity]), [['Parse', 'function', 2], ['Run', 'method', 1], ['P', 'class', null], ['I', 'type', null]]);
  const rs = extractApi('a.rs', 'pub fn parse(s: &str) -> u8 { 0 }\nimpl P {\n    pub fn run(&mut self, x: u8) {}\n}\nfn private() {}\npub struct P;\npub enum E { A }\n');
  assert.deepEqual(rs.map((s) => [s.name, s.kind, s.arity]), [['parse', 'function', 1], ['run', 'method', 1], ['P', 'class', null], ['E', 'type', null]]);
});

test('changedApi + matchApi: same, arity, kind, missing', () => {
  const before = new Map([['src/a.ts', 'export function keep(a) {}\nexport function grow(a) {}\n']]);
  const after = new Map([['src/a.ts', 'export function keep(a) {}\nexport function grow(a, b) {}\nexport function added(x) {}\nexport class Thing {}\nexport type T = 1;\n']]);
  const targets = changedApi(before, after);
  assert.deepEqual(targets.map((t) => t.name).sort(), ['T', 'Thing', 'added', 'grow']);
  const run = new Map([
    ['src/a.ts', 'export function grow(a) {}\nexport function added(x) {}\n'],
    ['src/other.ts', 'export function Thing() {}\n'],
  ]);
  const r = matchApi(targets, run);
  const by = Object.fromEntries(r.matches.map((m) => [m.symbol.name, [m.match, m.foundIn]]));
  assert.deepEqual(by['added'], ['same', 'src/a.ts']);
  assert.deepEqual(by['grow'], ['arity', 'src/a.ts']);
  assert.deepEqual(by['Thing'], ['kind', 'src/other.ts']);
  assert.deepEqual(by['T'], ['missing', null]);
  assert.equal(r.score, (1 + 0.5 + 0.25 + 0) / 4);
  assert.equal(matchApi([], run).score, null);
});
