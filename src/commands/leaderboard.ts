/**
 * `benchstick leaderboard`: opt-in community leaderboard, client side only.
 *
 *   benchstick leaderboard preview [--include-custom-models] [--out FILE] [--json]
 *   benchstick leaderboard submit --endpoint URL [--include-custom-models] [--yes --expect-hash SHA256]
 *
 * preview is offline. submit uses the network to the ONE endpoint you name,
 * after you confirm the exact payload. There is no default endpoint and no
 * public leaderboard server exists yet.
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { BRAND } from '../brand.ts';
import { createFetchTransport, type HttpTransport } from '../net/http.ts';
import { enableOfflineGuard } from '../privacy/offline.ts';
import { benchstickHome } from '../scan.ts';
import { anonymousRows } from '../share/anonymous.ts';
import { buildPayload, checkEndpoint, payloadBytes, payloadHash, renderPreview, type LeaderboardPayload } from '../share/leaderboard.ts';
import { Store } from '../store/db.ts';
import { packageVersion } from '../version.ts';

export interface LeaderboardIo {
  out: (s: string) => void;
  err: (s: string) => void;
  home?: string;
  now?: Date;
  transport?: () => HttpTransport;
  /** Interactive question; null = no terminal. */
  ask?: ((q: string) => Promise<string>) | null;
  skipOfflineGuard?: boolean;
}

const C = BRAND.cliName;
const USAGE = `${C} leaderboard preview [--include-custom-models] [--out FILE] [--json]
    Show EXACTLY what an opt-in leaderboard submission would contain (offline).
${C} leaderboard submit --endpoint URL [--include-custom-models] [--yes --expect-hash SHA256]
    Send it to the endpoint you name, after you confirm. There is no public
    leaderboard server yet and no default endpoint; nothing is ever sent unless you run this.
`;

const defaultAsk = async (q: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(q);
  } finally {
    rl.close();
  }
};

const defaultIo = (): LeaderboardIo => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  ask: process.stdin.isTTY ? defaultAsk : null,
});

export async function runLeaderboardCommand(argv: string[], io: LeaderboardIo = defaultIo()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      endpoint: { type: 'string' },
      'include-custom-models': { type: 'boolean' },
      yes: { type: 'boolean' },
      'expect-hash': { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      offline: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const sub = positionals[1];
  if (values.help || (sub !== 'preview' && sub !== 'submit')) {
    io.out(USAGE);
    return values.help ? 0 : 1;
  }
  if ((sub === 'preview' || values.offline) && !io.skipOfflineGuard) enableOfflineGuard();
  const home = io.home ?? benchstickHome();
  const store = new Store(values.db ?? join(home, `${BRAND.slug}.db`));
  let payload: LeaderboardPayload;
  try {
    payload = buildPayload(anonymousRows(store.loadTasks(), { includeCustomModels: values['include-custom-models'] === true }), packageVersion(), io.now);
  } finally {
    store.close();
  }
  const hash = payloadHash(payload);

  if (sub === 'preview') {
    if (values.out) {
      writeFileSync(resolve(values.out), payloadBytes(payload));
      io.out(`Wrote ${resolve(values.out)} (SHA-256 ${hash})\n`);
    } else if (values.json) io.out(payloadBytes(payload));
    else io.out(renderPreview(payload));
    return 0;
  }

  // submit
  if (!values.endpoint) {
    io.err('submit needs --endpoint URL. There is no default: no public leaderboard server exists yet.\n');
    return 1;
  }
  const url = checkEndpoint(values.endpoint);
  if (payload.rows.length === 0) {
    io.err('Nothing to send: no group has 3+ scanned tasks yet.\n');
    return 1;
  }
  io.out(renderPreview(payload));
  if (values.yes) {
    if (values['expect-hash'] !== hash) {
      io.err(`Not sent: --yes needs --expect-hash ${hash} (the SHA-256 shown by \`${C} leaderboard preview\`), so you confirm the exact bytes.\n`);
      return 3;
    }
  } else {
    if (!io.ask) {
      io.err('Not sent: no terminal to confirm. Run preview, check the payload, then submit with --yes --expect-hash <SHA-256>.\n');
      return 3;
    }
    const answer = (await io.ask(`Send these ${payload.rows.length} row(s) to ${url.host}? Type "yes" to send: `)).trim().toLowerCase();
    if (answer !== 'yes') {
      io.out('Not sent.\n');
      return 0;
    }
  }
  const transport = io.transport ? io.transport() : createFetchTransport();
  const res = await transport({ method: 'POST', url: url.toString(), headers: { 'content-type': 'application/json' }, body: payloadBytes(payload), timeoutMs: 20_000 });
  if (res.status < 200 || res.status >= 300) {
    io.err(`The server answered HTTP ${res.status}; nothing else was sent.\n`);
    return 1;
  }
  io.out(`Sent ${payload.rows.length} row(s) to ${url.host} (SHA-256 ${hash}).\n`);
  return 0;
}
