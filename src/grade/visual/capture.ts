/**
 * Screenshots for the visual layer: start your app inside the sandbox (no
 * network; loopback only), wait for its port, take a headless-browser
 * screenshot of each path at three screen sizes, stop the app.
 *
 * Uses an installed Chrome / Chromium / Edge through its own command line
 * (`--headless --screenshot`), so Benchstick needs no browser library. The
 * browser runs inside the same sandbox as the app (bubblewrap's network
 * namespace has its own loopback; with `unshare` the loopback is brought up
 * first). Chrome's own sandbox is switched off (--no-sandbox) because it
 * cannot nest inside bubblewrap; the OS sandbox around it still applies.
 *
 * Honest limits: needs your app to start without network or secrets;
 * pages with live data, clocks, random content or animations differ from
 * run to run (measured as "noise" by screenshotting your accepted code
 * twice); only the first screen (viewport) is captured, not the full page.
 */
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export interface ScreenSize {
  name: string;
  width: number;
  height: number;
}

export const SCREEN_SIZES: readonly ScreenSize[] = Object.freeze([
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 820, height: 1180 },
  { name: 'desktop', width: 1440, height: 900 },
]);

const BROWSER_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'microsoft-edge', 'msedge'];
const BROWSER_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

export function findBrowser(env: Readonly<Record<string, string | undefined>>): string | null {
  const explicit = env['BENCHSTICK_BROWSER'];
  const exe = (p: string): boolean => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (explicit) return exe(explicit) ? explicit : null;
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const n of BROWSER_NAMES) if (exe(join(dir, n))) return join(dir, n);
  }
  for (const p of BROWSER_PATHS) if (exe(p)) return p;
  return null;
}

/** File name of one screenshot. */
export function shotName(size: ScreenSize, path: string): string {
  const slug = path === '/' ? 'root' : path.replace(/^\//, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
  return `${slug}-${size.name}.png`;
}

/**
 * Bash script run as: bash -c SCRIPT _ OUTDIR PORT BROWSER READY_S SETTLE_MS spec...
 * where spec = "file|width|height|path". The start command (with {port}
 * filled) is baked into the script; everything else is passed as arguments.
 */
export function captureScript(startCommand: string): string {
  return [
    'set -u',
    'OUT="$1"; PORT="$2"; BROWSER="$3"; READY="$4"; SETTLE="$5"; shift 5',
    '(ip link set lo up) >/dev/null 2>&1 || true',
    `( ${startCommand} ) >"$OUT/server.log" 2>&1 &`,
    'ok=0',
    'i=0',
    'while [ "$i" -lt "$READY" ]; do',
    '  if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then ok=1; break; fi',
    '  sleep 1; i=$((i+1))',
    'done',
    'if [ "$ok" != 1 ]; then echo "the app did not answer on port $PORT within ${READY}s" >&2; tail -n 20 "$OUT/server.log" >&2; exit 3; fi',
    'sleep 1',
    'for spec in "$@"; do',
    '  IFS="|" read -r FILE W H P <<< "$spec"',
    '  "$BROWSER" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --hide-scrollbars --mute-audio \\',
    '    --no-first-run --no-default-browser-check --disable-extensions --disable-background-networking \\',
    '    --user-data-dir="$OUT/profile" --virtual-time-budget="$SETTLE" --window-size="$W,$H" \\',
    '    --screenshot="$OUT/$FILE" "http://127.0.0.1:$PORT$P" >>"$OUT/browser.log" 2>&1 || echo "screenshot failed: $FILE" >&2',
    'done',
    'exit 0',
  ].join('\n');
}

export function captureArgs(outDir: string, port: number, browser: string, readySeconds: number, settleMs: number, paths: readonly string[], sizes: readonly ScreenSize[] = SCREEN_SIZES): string[] {
  const specs: string[] = [];
  for (const p of paths) for (const s of sizes) specs.push(`${shotName(s, p)}|${s.width}|${s.height}|${p}`);
  return [outDir, String(port), browser, String(Math.max(1, Math.round(readySeconds))), String(Math.max(0, Math.round(settleMs))), ...specs];
}
