import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { captureArgs, captureScript, findBrowser, SCREEN_SIZES, shotName } from '../../src/grade/visual/capture.ts';
import { inkMap, layoutSimilarity, pixelDiff } from '../../src/grade/visual/diff.ts';
import { decodePng, encodePng, PngError, solidImage, type Image } from '../../src/grade/visual/png.ts';
import { execFile } from '../../src/replay/exec.ts';
import { tempDir } from '../helpers/replay-fixtures.ts';

function boxImage(w: number, h: number, box: { x: number; y: number; w: number; h: number }, colour: [number, number, number] = [20, 20, 20]): Image {
  const img = solidImage(w, h, [255, 255, 255, 255]);
  for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) img.data.set([...colour, 255], (y * w + x) * 4);
  return img;
}

test('PNG: encode/decode round trip; filters; refuses what it cannot read', () => {
  const img = boxImage(37, 23, { x: 5, y: 3, w: 10, h: 9 });
  const back = decodePng(encodePng(img));
  assert.equal(back.width, 37);
  assert.equal(back.height, 23);
  assert.deepEqual(Buffer.from(back.data), Buffer.from(img.data));
  assert.throws(() => decodePng(Buffer.from('not a png')), PngError);

  // A hand-made RGB PNG using Sub / Up / Average / Paeth filters decodes to the same pixels.
  const w = 4;
  const h = 4;
  const rgb = new Uint8Array(w * h * 3).map((_, i) => (i * 37) % 251);
  const rows: number[] = [];
  for (let y = 0; y < h; y++) {
    const f = y % 4 === 0 ? 1 : y % 4 === 1 ? 2 : y % 4 === 2 ? 3 : 4;
    rows.push(f);
    for (let x = 0; x < w * 3; x++) {
      const i = y * w * 3 + x;
      const a = x >= 3 ? (rgb[i - 3] as number) : 0;
      const b = y > 0 ? (rgb[i - w * 3] as number) : 0;
      const c = x >= 3 && y > 0 ? (rgb[i - w * 3 - 3] as number) : 0;
      const p = a + b - c;
      const pr = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const pred = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pr;
      rows.push(((rgb[i] as number) - pred) & 0xff);
    }
  }
  const png = encodePng(solidImage(1, 1, [0, 0, 0, 255]));
  // Replace IHDR colour type (6 -> 2) and the IDAT by rebuilding with our raw rows.
  const sig = png.subarray(0, 8);
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const file = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]);
  const dec = decodePng(file);
  for (let i = 0; i < w * h; i++) {
    assert.deepEqual([...dec.data.subarray(i * 4, i * 4 + 3)], [...rgb.subarray(i * 3, i * 3 + 3)], `pixel ${i}`);
    assert.equal(dec.data[i * 4 + 3], 255);
  }
});

test('pixelDiff and layoutSimilarity', () => {
  const a = boxImage(160, 160, { x: 0, y: 0, w: 40, h: 160 });
  assert.equal(pixelDiff(a, a), 0);
  assert.equal(layoutSimilarity(a, a), 1);
  const recoloured = boxImage(160, 160, { x: 0, y: 0, w: 40, h: 160 }, [200, 30, 30]);
  assert.ok(pixelDiff(a, recoloured) > 0.2, 'colour change shows in pixels');
  assert.ok(layoutSimilarity(a, recoloured) > 0.99, '...but not in layout');
  const moved = boxImage(160, 160, { x: 120, y: 0, w: 40, h: 160 });
  assert.ok(layoutSimilarity(a, moved) < 0.6, 'a moved sidebar changes the layout');
  const nearlySame = boxImage(160, 160, { x: 0, y: 0, w: 40, h: 160 }, [30, 30, 30]);
  assert.equal(pixelDiff(a, nearlySame), 0, 'anti-aliasing-sized changes are ignored');
  const bigger = boxImage(160, 200, { x: 0, y: 0, w: 40, h: 160 });
  assert.equal(pixelDiff(a, bigger), (160 * 40) / (160 * 200), 'non-overlapping area counts as different');
  assert.equal(inkMap(a).cols, 10);
});

test('capture script arguments and names', () => {
  assert.equal(SCREEN_SIZES.length, 3);
  assert.equal(shotName(SCREEN_SIZES[0]!, '/'), 'root-phone.png');
  assert.equal(shotName(SCREEN_SIZES[2]!, '/settings/a b'), 'settings_a_b-desktop.png');
  const args = captureArgs('/o', 4321, '/usr/bin/chrome', 30, 500, ['/', '/x']);
  assert.deepEqual(args.slice(0, 5), ['/o', '4321', '/usr/bin/chrome', '30', '500']);
  assert.equal(args.length, 5 + 6);
  assert.equal(args[5], 'root-phone.png|390|844|/');
  assert.match(captureScript('npm run dev -- --port 4321'), /\( npm run dev -- --port 4321 \)/);
  assert.equal(findBrowser({ PATH: '/nonexistent', BENCHSTICK_BROWSER: '/nope/chrome' }), null);
});

const browser = findBrowser(process.env);

test('real screenshots with a headless browser at 3 sizes (skipped when no Chrome/Chromium)', { skip: browser ? false : 'no Chrome/Chromium/Edge installed' }, async () => {
  const dir = tempDir('ys-shots-');
  const run = async (label: string, html: string): Promise<string> => {
    const out = join(dir, label);
    mkdirSync(join(out, 'profile'), { recursive: true });
    const port = 20000 + Math.floor(Math.random() * 30000);
    writeFileSync(join(out, 'page.html'), html);
    writeFileSync(join(out, 'server.cjs'), "const [p, f] = process.argv.slice(2); require('http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(require('fs').readFileSync(f)); }).listen(Number(p), '127.0.0.1');");
    const server = `node '${join(out, 'server.cjs')}' ${port} '${join(out, 'page.html')}'`;
    const r = await execFile('bash', ['-c', captureScript(server), 'x', ...captureArgs(out, port, browser as string, 20, 300, ['/'])], {
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir },
      timeoutMs: 120_000,
    });
    assert.equal(r.exitCode, 0, r.stderr);
    return out;
  };
  const sidebarLeft = '<body style="margin:0"><div style="position:fixed;left:0;top:0;width:30%;height:100%;background:#222"></div><h1 style="margin-left:40%">Hello</h1></body>';
  const sidebarRight = '<body style="margin:0"><div style="position:fixed;right:0;top:0;width:30%;height:100%;background:#222"></div><h1 style="margin-left:5%">Hello</h1></body>';
  const a = await run('a', sidebarLeft);
  const a2 = await run('a2', sidebarLeft);
  const b = await run('b', sidebarRight);
  for (const s of SCREEN_SIZES) {
    const name = shotName(s, '/');
    assert.ok(existsSync(join(a, name)), `missing ${name}`);
    const ia = decodePng(readFileSync(join(a, name)));
    assert.equal(ia.width, s.width);
    assert.equal(ia.height, s.height);
    const ia2 = decodePng(readFileSync(join(a2, name)));
    const ib = decodePng(readFileSync(join(b, name)));
    assert.ok(pixelDiff(ia, ia2) < 0.01, `same page twice should be (nearly) identical at ${s.name}`);
    assert.ok(pixelDiff(ia, ib) > 0.3, `moved sidebar must differ at ${s.name}`);
    assert.ok(layoutSimilarity(ia, ib) < layoutSimilarity(ia, ia2));
  }
});
