/**
 * Opt-in community leaderboard, CLIENT side only (P8).
 *
 * There is NO leaderboard server: none is built, none is contacted, and there
 * is no default address. `benchstick leaderboard preview` builds and shows the
 * exact payload; `submit` sends it only to an endpoint the person names, only
 * after they confirm the exact bytes (interactive "yes", or --yes with the
 * payload's SHA-256 from the preview when there is no terminal).
 *
 * The payload is anonymous aggregate rows only (src/share/anonymous.ts), the
 * month (not the day), and the producer version. No member id, so a server
 * cannot link two submissions to one person, and also cannot de-duplicate
 * them (a known limit to solve server-side, e.g. with rate limits).
 *
 * Pure: building, checking, hashing, rendering.
 */
import { createHash } from 'node:crypto';
import { BRAND } from '../brand.ts';
import { assertAnonymousRow, NotAnonymousError, type AnonRow } from './anonymous.ts';

export const LEADERBOARD_SCHEMA = `${BRAND.slug}-leaderboard-v1`;

export interface LeaderboardPayload {
  schema: string;
  producer: { name: string; version: string };
  /** YYYY-MM only. */
  period: string;
  rows: AnonRow[];
}

export function buildPayload(rows: AnonRow[], version: string, now: Date = new Date()): LeaderboardPayload {
  const p: LeaderboardPayload = { schema: LEADERBOARD_SCHEMA, producer: { name: BRAND.slug, version }, period: now.toISOString().slice(0, 7), rows };
  assertPayload(p);
  return p;
}

export function assertPayload(x: unknown): asserts x is LeaderboardPayload {
  if (typeof x !== 'object' || x === null) throw new NotAnonymousError('payload: not an object');
  const p = x as Record<string, unknown>;
  const keys = Object.keys(p).sort().join(',');
  if (keys !== 'period,producer,rows,schema') throw new NotAnonymousError(`payload: fields must be exactly schema, producer, period, rows (got ${keys})`);
  if (p['schema'] !== LEADERBOARD_SCHEMA) throw new NotAnonymousError('payload: wrong schema');
  if (typeof p['period'] !== 'string' || !/^\d{4}-\d{2}$/.test(p['period'])) throw new NotAnonymousError('payload: period must be YYYY-MM');
  const prod = p['producer'] as Record<string, unknown> | null;
  if (!prod || Object.keys(prod).sort().join(',') !== 'name,version' || typeof prod['version'] !== 'string' || !/^[\w.+-]{1,32}$/.test(prod['version'])) {
    throw new NotAnonymousError('payload: producer must be {name, version}');
  }
  if (!Array.isArray(p['rows'])) throw new NotAnonymousError('payload: rows must be an array');
  p['rows'].forEach((r, i) => assertAnonymousRow(r, `rows[${i}]`));
}

/** The exact bytes that would be sent. */
export function payloadBytes(p: LeaderboardPayload): string {
  return JSON.stringify(p, null, 2) + '\n';
}

export function payloadHash(p: LeaderboardPayload): string {
  return createHash('sha256').update(payloadBytes(p)).digest('hex');
}

export const NOT_INCLUDED =
  'Not included: prompts, code, diffs, file names, project or repo names, paths, commit ids, session ids, exact dates, ' +
  'your name or any member id, groups with fewer than 3 tasks, and (unless you allow it) custom model names.';

export function renderPreview(p: LeaderboardPayload): string {
  return (
    `This is EXACTLY what would be sent (${p.rows.length} row(s), period ${p.period}):\n\n` +
    payloadBytes(p) +
    `\nSHA-256: ${payloadHash(p)}\n${NOT_INCLUDED}\n`
  );
}

/** Endpoint must be https (or loopback http for testing a local server). */
export function checkEndpoint(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`--endpoint "${raw}" is not a URL`);
  }
  const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loop)) throw new Error('--endpoint must be https:// (http:// only for localhost)');
  if (u.username || u.password) throw new Error('--endpoint must not contain a user name or password');
  return u;
}
