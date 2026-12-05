/**
 * Screenshot comparison, pure.
 *
 * - pixelDiff: share of pixels whose colour differs by more than a
 *   threshold (max channel difference > 24 of 255, after compositing on
 *   white), so anti-aliasing noise does not count as change.
 * - layoutSimilarity: both images cut into 16x16-pixel blocks; each block
 *   gets an "ink" value (share of pixels that differ from the page's
 *   background colour) and the block maps are compared:
 *   1 - mean |inkA - inkB|. Same boxes in the same places score near 1
 *   even if colours or fonts changed; a moved sidebar scores lower.
 *
 * Different sizes are compared over the overlapping area and the
 * non-overlapping part counts as fully different.
 */
import type { Image } from './png.ts';

export const PIXEL_THRESHOLD = 24;
export const BLOCK = 16;

function rgbAt(img: Image, x: number, y: number): [number, number, number] {
  const i = (y * img.width + x) * 4;
  const a = (img.data[i + 3] as number) / 255;
  const c = (v: number): number => Math.round(v * a + 255 * (1 - a));
  return [c(img.data[i] as number), c(img.data[i + 1] as number), c(img.data[i + 2] as number)];
}

export function pixelDiff(a: Image, b: Image, threshold = PIXEL_THRESHOLD): number {
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  const total = Math.max(a.width, b.width) * Math.max(a.height, b.height);
  if (total === 0) return 0;
  let diff = total - w * h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = rgbAt(a, x, y);
      const q = rgbAt(b, x, y);
      if (Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])) > threshold) diff++;
    }
  }
  return diff / total;
}

/** Most common colour (coarsely quantised) = the page background. */
function background(img: Image): [number, number, number] {
  const counts = new Map<number, number>();
  const step = Math.max(1, Math.floor((img.width * img.height) / 20000));
  for (let i = 0; i < img.width * img.height; i += step) {
    const [r, g, b] = rgbAt(img, i % img.width, Math.floor(i / img.width));
    const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best = 0;
  let n = -1;
  for (const [k, c] of counts) if (c > n) [best, n] = [k, c];
  return [((best >> 8) & 15) * 16 + 8, ((best >> 4) & 15) * 16 + 8, (best & 15) * 16 + 8];
}

export function inkMap(img: Image, block = BLOCK): { cols: number; rows: number; ink: Float64Array } {
  const bg = background(img);
  const cols = Math.ceil(img.width / block);
  const rows = Math.ceil(img.height / block);
  const ink = new Float64Array(cols * rows);
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      let n = 0;
      let on = 0;
      for (let y = by * block; y < Math.min(img.height, (by + 1) * block); y++) {
        for (let x = bx * block; x < Math.min(img.width, (bx + 1) * block); x++) {
          const p = rgbAt(img, x, y);
          n++;
          if (Math.max(Math.abs(p[0] - bg[0]), Math.abs(p[1] - bg[1]), Math.abs(p[2] - bg[2])) > 32) on++;
        }
      }
      ink[by * cols + bx] = n ? on / n : 0;
    }
  }
  return { cols, rows, ink };
}

export function layoutSimilarity(a: Image, b: Image, block = BLOCK): number {
  const ma = inkMap(a, block);
  const mb = inkMap(b, block);
  const cols = Math.max(ma.cols, mb.cols);
  const rows = Math.max(ma.rows, mb.rows);
  let sum = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const va = x < ma.cols && y < ma.rows ? (ma.ink[y * ma.cols + x] as number) : null;
      const vb = x < mb.cols && y < mb.rows ? (mb.ink[y * mb.cols + x] as number) : null;
      sum += va === null || vb === null ? 1 : Math.abs(va - vb);
    }
  }
  return 1 - sum / (cols * rows);
}
