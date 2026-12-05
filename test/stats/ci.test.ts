import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrap,
  bootstrapMean,
  bootstrapMedian,
  clearlyDifferent,
  hashSeed,
  medianOf,
  quantileSorted,
  seededRandom,
  width,
  wilson,
} from '../../src/stats/ci.ts';

const close = (a: number, b: number, eps = 1e-3): void => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('wilson matches known values', () => {
  // 10/100: standard Wilson 95% = 0.0552 .. 0.1744
  const iv = wilson(10, 100)!;
  close(iv.value, 0.1);
  close(iv.low, 0.0552);
  close(iv.high, 0.1744);
  assert.equal(iv.n, 100);
});

test('wilson behaves at the edges and small n', () => {
  const zero = wilson(0, 10)!;
  assert.equal(zero.low, 0);
  close(zero.high, 0.2775);
  const all = wilson(10, 10)!;
  assert.equal(all.high, 1);
  close(all.low, 0.7225);
  const one = wilson(1, 1)!;
  assert.ok(one.low > 0 && one.low < 0.5, 'n=1 gives a very wide interval');
  assert.equal(wilson(0, 0), null);
  assert.throws(() => wilson(5, 3), RangeError);
});

test('wilson narrows as n grows', () => {
  assert.ok(width(wilson(30, 100)!) > width(wilson(300, 1000)!));
});

test('seeded random is deterministic and in [0,1)', () => {
  const a = seededRandom(42);
  const b = seededRandom(42);
  for (let i = 0; i < 1000; i++) {
    const x = a();
    assert.equal(x, b());
    assert.ok(x >= 0 && x < 1);
  }
  assert.notEqual(seededRandom(1)(), seededRandom(2)());
  assert.equal(hashSeed('abc'), hashSeed('abc'));
  assert.notEqual(hashSeed('abc'), hashSeed('abd'));
});

test('quantile and median helpers', () => {
  assert.equal(medianOf([3, 1, 2]), 2);
  assert.equal(medianOf([4, 1, 2, 3]), 2.5);
  assert.equal(quantileSorted([0, 10], 0.5), 5);
  assert.equal(quantileSorted([1, 2, 3], 0), 1);
  assert.equal(quantileSorted([1, 2, 3], 1), 3);
  assert.ok(Number.isNaN(quantileSorted([], 0.5)));
});

test('bootstrap is reproducible, contains the estimate, and handles tiny inputs', () => {
  const xs = Array.from({ length: 50 }, (_, i) => (i * 37) % 11);
  const a = bootstrapMedian(xs)!;
  const b = bootstrapMedian(xs)!;
  assert.deepEqual(a, b, 'same data, same interval');
  assert.ok(a.low <= a.value && a.value <= a.high);
  assert.equal(bootstrapMean([]), null);
  assert.deepEqual(bootstrapMean([0.7]), { value: 0.7, low: 0.7, high: 0.7, n: 1 });
  const constant = bootstrapMean([2, 2, 2, 2])!;
  assert.equal(constant.low, 2);
  assert.equal(constant.high, 2);
});

test('bootstrap mean interval is close to the normal approximation for a big sample', () => {
  const rand = seededRandom(7);
  const xs = Array.from({ length: 400 }, () => rand());
  const iv = bootstrap(xs, (v) => v.reduce((s, x) => s + x, 0) / v.length, { resamples: 3000, seed: 3 })!;
  const mean = iv.value;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1));
  const half = (1.96 * sd) / Math.sqrt(xs.length);
  close(iv.low, mean - half, 0.01);
  close(iv.high, mean + half, 0.01);
});

test('clearlyDifferent only when intervals do not overlap', () => {
  const a = { value: 0.1, low: 0.05, high: 0.15, n: 100 };
  const b = { value: 0.3, low: 0.2, high: 0.4, n: 100 };
  const c = { value: 0.18, low: 0.12, high: 0.25, n: 100 };
  assert.equal(clearlyDifferent(a, b), true);
  assert.equal(clearlyDifferent(b, a), true);
  assert.equal(clearlyDifferent(a, c), false);
});
