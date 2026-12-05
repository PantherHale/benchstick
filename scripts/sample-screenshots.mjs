#!/usr/bin/env node
/**
 * Screenshots and a short scrolling GIF of the SAMPLE report (docs/sample/report.html,
 * made by scripts/sample-report.ts from fake data only).
 *
 *   node scripts/sample-screenshots.mjs
 *
 * Dev-only. Needs Playwright with Chromium (not a Benchstick dependency) and,
 * for the GIF, ffmpeg on PATH.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'docs', 'sample');
const url = pathToFileURL(join(dir, 'report.html')).href;

const browser = await chromium.launch();
try {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: scheme });
    await page.goto(url);
    await page.screenshot({ path: join(dir, `overview-${scheme}.png`) });
    if (scheme === 'light') {
      for (const [id, name] of [['answers', 'what-to-use'], ['grades', 'replay-grades'], ['survival', 'code-survival']]) {
        const el = page.locator(`#${id}`);
        if (await el.count()) await el.screenshot({ path: join(dir, `${name}.png`) });
      }
    }
    await page.close();
  }

  // GIF: scroll from the top through "What to use" (1x frames, 720px wide output).
  const frames = mkdtempSync(join(tmpdir(), 'ys-gif-'));
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light' });
  await page.goto(url);
  const end = await page.evaluate(() => (document.getElementById('grades')?.offsetTop ?? 3000) - 200);
  let i = 0;
  const shot = async () => page.screenshot({ path: join(frames, `f${String(i++).padStart(4, '0')}.png`) });
  for (let k = 0; k < 12; k++) await shot(); // hold on the top
  for (let y = 0; y <= end; y += 70) {
    await page.evaluate((v) => window.scrollTo(0, v), y);
    await shot();
  }
  for (let k = 0; k < 15; k++) await shot(); // hold at the end
  await page.close();
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '12', '-i', join(frames, 'f%04d.png'),
    '-vf', 'scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=bayer:bayer_scale=4',
    join(dir, 'tour.gif')]);
  rmSync(frames, { recursive: true, force: true });
} finally {
  await browser.close();
}
process.stdout.write(`Screenshots and tour.gif written to ${dir}\n`);
