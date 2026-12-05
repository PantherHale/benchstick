/**
 * Confirmation tokens for the two MCP tools that spend money or write files
 * (benchstick_replay, benchstick_apply).
 *
 * Flow: a call WITHOUT a token only previews (dry-run estimate / settings
 * diff) and returns a token bound to exactly those arguments (and, for apply,
 * to the exact plan). Only a second call carrying that token acts. A token:
 *  - is an HMAC with a random per-server-process secret, so it can't be made
 *    up, and it dies when the server restarts;
 *  - binds the tool name and the canonical arguments, so the budget, setups
 *    or project can't be changed after the preview was shown;
 *  - expires after TOKEN_TTL_MS.
 *
 * Honest limit: a token proves the preview HAPPENED, not that a human read
 * it. Where the client supports MCP elicitation, the server also asks the
 * human directly (see tools.ts); otherwise the human gate is the client's own
 * tool-permission prompt (both tools are annotated destructive / open-world so
 * clients that honour annotations ask first).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOKEN_TTL_MS = 15 * 60_000;

/** Stable JSON: object keys sorted, undefined dropped. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export class ConfirmTokens {
  private readonly secret: Buffer;
  private readonly now: () => number;

  constructor(opts: { secret?: Buffer; now?: () => number } = {}) {
    this.secret = opts.secret ?? randomBytes(32);
    this.now = opts.now ?? Date.now;
  }

  private mac(tool: string, args: unknown, binding: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${tool}\n${canonical(args)}\n${binding}\n${exp}`).digest('hex').slice(0, 40);
  }

  /** `binding` is extra state the action must still match (e.g. an apply plan hash). */
  issue(tool: string, args: unknown, binding = ''): string {
    const exp = this.now() + TOKEN_TTL_MS;
    return `${exp.toString(36)}.${binding}.${this.mac(tool, args, binding, exp)}`;
  }

  /** Returns the binding on success; throws a plain-English error otherwise. */
  verify(tool: string, args: unknown, token: string): string {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('confirm_token is malformed. Call the tool again without confirm_token to get a fresh preview.');
    const [expS, binding, mac] = parts as [string, string, string];
    const exp = parseInt(expS, 36);
    if (!Number.isFinite(exp)) throw new Error('confirm_token is malformed. Call the tool again without confirm_token to get a fresh preview.');
    const want = Buffer.from(this.mac(tool, args, binding, exp));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      throw new Error(
        'confirm_token does not match these arguments (they changed since the preview, or the server restarted). ' +
          'Call the tool again without confirm_token, show the new preview to the user, and confirm that one.',
      );
    }
    if (this.now() > exp) throw new Error('confirm_token expired (15 minutes). Call the tool again without confirm_token for a fresh preview.');
    return binding;
  }
}
