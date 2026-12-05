import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** Write the report to disk (creating parent dirs) and return its absolute path. Never opens a browser. */
export function writeReport(html: string, outPath: string): string {
  const abs = resolve(outPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, html, 'utf8');
  return abs;
}
