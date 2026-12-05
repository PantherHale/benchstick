/**
 * Best-effort test counts from a test runner's output (display only; pass /
 * fail of a check always comes from the exit code). Recognises node:test,
 * TAP, Jest, Vitest, Mocha, pytest, Go and Cargo summaries; null otherwise.
 */
import type { TestCounts } from './types.ts';

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

export function parseTestCounts(output: string): TestCounts | null {
  const t = output.replace(ANSI, '');
  let m: RegExpExecArray | null;
  // node:test spec reporter: "ℹ pass 12" / "ℹ fail 1"; TAP: "# pass 12" / "# fail 0"
  const np = /^(?:ℹ|#)\s*pass\s+(\d+)\s*$/m.exec(t);
  const nf = /^(?:ℹ|#)\s*fail\s+(\d+)\s*$/m.exec(t);
  if (np) return { passed: Number(np[1]), failed: nf ? Number(nf[1]) : 0 };
  // Jest: "Tests:       1 failed, 12 passed, 13 total"
  if ((m = /^Tests:\s+(.*\btotal)\s*$/m.exec(t))) {
    const f = /(\d+) failed/.exec(m[1] as string);
    const p = /(\d+) passed/.exec(m[1] as string);
    return { passed: p ? Number(p[1]) : 0, failed: f ? Number(f[1]) : 0 };
  }
  // Vitest: "Tests  1 failed | 12 passed (13)"
  if ((m = /^\s*Tests\s+(.*)\(\d+\)\s*$/m.exec(t))) {
    const f = /(\d+) failed/.exec(m[1] as string);
    const p = /(\d+) passed/.exec(m[1] as string);
    if (f || p) return { passed: p ? Number(p[1]) : 0, failed: f ? Number(f[1]) : 0 };
  }
  // Cargo: "test result: ok. 12 passed; 0 failed;" (sum over crates)
  const cargo = [...t.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.length) return cargo.reduce((a, c) => ({ passed: a.passed + Number(c[1]), failed: a.failed + Number(c[2]) }), { passed: 0, failed: 0 });
  // pytest: "=== 3 failed, 12 passed in 0.12s ===" / "12 passed in 0.1s"
  if ((m = /(?:^|=\s)((?:\d+ \w+(?:, )?)+) in [\d.]+s/m.exec(t)) && /passed|failed/.test(m[1] as string)) {
    const f = /(\d+) failed/.exec(m[1] as string);
    const p = /(\d+) passed/.exec(m[1] as string);
    return { passed: p ? Number(p[1]) : 0, failed: f ? Number(f[1]) : 0 };
  }
  // Mocha: "  12 passing (20ms)" / "  1 failing"
  const mp = /^\s+(\d+) passing\b/m.exec(t);
  if (mp) {
    const mf = /^\s+(\d+) failing\b/m.exec(t);
    return { passed: Number(mp[1]), failed: mf ? Number(mf[1]) : 0 };
  }
  // Go (-v not used): count package lines "ok  pkg" / "FAIL pkg"
  const goOk = (t.match(/^ok\s+\S+/gm) ?? []).length;
  const goFail = (t.match(/^FAIL\s+\S+/gm) ?? []).length;
  if (goOk + goFail > 0) return { passed: goOk, failed: goFail };
  return null;
}
