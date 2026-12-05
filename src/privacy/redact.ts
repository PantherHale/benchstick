/**
 * Secret redaction for Benchstick.
 *
 * Every piece of log text passes through `redactText` (or `redactValue` for
 * parsed JSON) BEFORE it is stored or displayed. A match is replaced with
 * `[REDACTED:<rule>]`.
 *
 * Design constraints:
 *  - Idempotent: redactText(redactText(x)) === redactText(x). No rule matches
 *    a `[REDACTED:...]` placeholder (every value class excludes `[` / `]`).
 *  - Linear time: every regex either starts with a literal prefix, or is
 *    anchored by a negative lookbehind so it only starts at the beginning of a
 *    "word run"; no nested ambiguous quantifiers. 1 MB of text redacts in a
 *    few tens of milliseconds (see test/privacy/redact.test.ts).
 *  - Must not destroy normal code: `const token = getToken()`,
 *    `password: string`, `{ token: accessToken }` stay as they are. The
 *    price of that is a few deliberate misses, listed in the module report
 *    (e.g. lowercase `password: hunter2` in prose/YAML is NOT redacted).
 *
 * This is a best-effort pattern matcher, not a guarantee: a secret with no
 * recognisable prefix, no sensitive-looking name next to it and fewer than 32
 * characters will get through.
 */

export interface RedactionRule {
  /** Name used in the placeholder: `[REDACTED:<name>]`. */
  readonly name: string;
  /** The detection pattern (global). Exposed for inspection; do not mutate. */
  readonly regex: RegExp;
  readonly description: string;
}

interface InternalRule extends RedactionRule {
  apply(text: string): string;
}

const tag = (name: string): string => `[REDACTED:${name}]`;

/** A string that is exactly one redaction placeholder. */
const PLACEHOLDER_RE = /^\[REDACTED:[a-z0-9-]+\]$/;

// ---------------------------------------------------------------------------
// Sensitive-name detection (shared by the assignment rule and redactValue).
// ---------------------------------------------------------------------------

/** Name tokens that are sensitive on their own. */
const STRONG_TOKENS = new Set([
  'password', 'passwords', 'passwd', 'pwd', 'passphrase',
  'secret', 'secrets',
  'token',
  'credential', 'credentials', 'creds',
  'auth', 'authorization',
  'cookie', 'cookies',
  'apikey', 'apikeys', 'privatekey', 'secretkey', 'accesskey', 'signingkey',
  'authtoken', 'accesstoken', 'refreshtoken', 'sessiontoken', 'idtoken', 'bearer',
]);

/** A token ending in one of these (e.g. `dbpassword`, `ghtoken`) is sensitive. */
const STRONG_SUFFIXES = ['password', 'passwd', 'secret', 'token', 'apikey', 'credential', 'credentials'];

/** `key` / `keys` is sensitive only after one of these (api_key, privateKey...) or in an ALL_CAPS env name. */
const KEY_QUALIFIERS = new Set([
  'api', 'access', 'secret', 'private', 'signing', 'encryption', 'master', 'client', 'license',
  'auth', 'service', 'account', 'ssh', 'gpg', 'pgp', 'deploy', 'webhook', 'app', 'consumer',
  'shared', 'session', 'stripe', 'openai', 'anthropic', 'aws', 'gcp', 'azure', 'google', 'x',
]);

/**
 * When the LAST name token is one of these, the name describes metadata about
 * a secret, not the secret (token_count, secret_name, auth_url, max_tokens...).
 */
const NEUTRAL_LAST_TOKENS = new Set([
  'count', 'counts', 'limit', 'limits', 'max', 'min', 'usage', 'budget', 'type', 'types', 'kind',
  'name', 'names', 'length', 'len', 'size', 'total', 'url', 'uri', 'urls', 'endpoint', 'path',
  'paths', 'file', 'files', 'dir', 'field', 'fields', 'header', 'headers', 'prefix', 'label', 'id',
  'ids', 'env', 'var', 'ttl', 'expiry', 'expires', 'expiration', 'at', 'hint', 'mode', 'provider',
  'method', 'policy', 'required', 'enabled', 'disabled', 'format', 'version', 'index', 'schema',
  'regex', 'pattern', 'placeholder', 'help', 'description', 'message', 'error', 'status', 'valid',
  'location', 'source', 'store', 'manager', 'helper', 'service',
]);

function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function isAllCapsName(name: string): boolean {
  return /^[A-Z0-9_]*[A-Z][A-Z0-9_]*$/.test(name);
}

/**
 * True when an identifier / object key / env var name looks like it holds a
 * secret: password, secret, token, api_key, apiKey, authorization, cookie,
 * private_key, DATABASE_PASSWORD, GITHUB_TOKEN, ...
 */
export function isSensitiveName(name: string): boolean {
  const tokens = nameTokens(name);
  if (tokens.length === 0) return false;
  const last = tokens[tokens.length - 1] as string;
  if (tokens.length > 1 && NEUTRAL_LAST_TOKENS.has(last)) return false;
  const allCaps = isAllCapsName(name);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (STRONG_TOKENS.has(t)) return true;
    if (t.length > 6 && STRONG_SUFFIXES.some((s) => t.endsWith(s))) return true;
    if (t === 'key' || t === 'keys') {
      if (allCaps) return true;
      const prev = i > 0 ? tokens[i - 1] : undefined;
      if (prev !== undefined && KEY_QUALIFIERS.has(prev)) return true;
    }
    if (allCaps && (t === 'private' || t === 'credential')) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

function regexRule(
  name: string,
  description: string,
  regex: RegExp,
  replacer?: (match: string, ...groups: string[]) => string,
): InternalRule {
  const placeholder = tag(name);
  return {
    name,
    description,
    regex,
    apply(text: string): string {
      if (replacer) {
        return text.replace(regex, (match: string, ...rest: unknown[]) => {
          // rest = [...captureGroups, offset, input] (no named groups are used).
          const groups = rest.slice(0, -2).map((g) => (typeof g === 'string' ? g : ''));
          return replacer(match, ...groups);
        });
      }
      return text.replace(regex, placeholder);
    },
  };
}

const hasDigit = (s: string): boolean => /[0-9]/.test(s);

function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Does a >=32 char run next to "key"/"token"/... look like a real secret? */
function looksLikeSecretBlob(value: string): boolean {
  if (!hasDigit(value) || !/[A-Za-z]/.test(value)) return false;
  // Paths / domains / file names: contain '/' or '.' separated words with an extension.
  if (/\//.test(value) && /\.[A-Za-z]{1,5}(?:$|\/)/.test(value)) return false;
  // Plain lowercase snake / kebab / dotted identifiers (some_long_name_v2).
  if (/^[a-z][a-z0-9]*(?:[_.-][a-z0-9]+){2,}$/.test(value)) return false;
  return shannonEntropy(value) >= 3.0;
}

const FILE_EXTENSION_TLDS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp', 'tiff', 'pdf', 'js', 'mjs', 'cjs', 'ts',
  'tsx', 'jsx', 'json', 'css', 'scss', 'md', 'txt', 'lock', 'yaml', 'yml', 'toml', 'py', 'rb', 'go',
  'rs', 'java', 'kt', 'swift', 'map', 'wasm', 'zip', 'tar', 'gz', 'tgz', 'html', 'xml', 'mp4', 'mp3',
]);

// .env / JSON / YAML / code assignment rule -----------------------------------

/**
 * Finds `NAME <sep>` where sep is `=`, `:` or `:=`; the value is parsed by hand
 * (linear, bounded) and decided on by `decideAssignment`.
 *   g1 opening quote of the name (optional, may be JSON-escaped)  g2 name
 *   g3 closing quote  g4 space before sep  g5 sep  g6 space after sep
 */
const ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_.$])(\\?["'`]?)([A-Za-z_][A-Za-z0-9_.-]{0,100})(\\?["'`]?)([ \t]*)(:=|=(?![=>~])|:(?![:=]))([ \t]*)/g;

const UNQUOTED_STOP = new Set([' ', '\t', '\r', '\n', '\f', '\v', '"', "'", '`', ',', ';', '(', ')', '{', '}', '[', ']', '<', '>', '|', '&', '\\']);
const MAX_VALUE_LEN = 4096;

interface ParsedValue {
  /** Inner value (without quotes). */
  value: string;
  /** Offsets of the inner value in the text. */
  start: number;
  end: number;
  /** Offset just past the whole value (including the closing quote). */
  after: number;
  quoted: boolean;
}

function parseValue(text: string, i: number): ParsedValue | null {
  const c = text[i];
  if (c === undefined) return null;
  // JSON-escaped quoted value: \"...\"
  if (c === '\\' && (text[i + 1] === '"' || text[i + 1] === "'")) {
    const close = '\\' + text[i + 1];
    const limit = Math.min(text.length, i + 2 + MAX_VALUE_LEN);
    const j = text.indexOf(close, i + 2);
    if (j === -1 || j > limit) return null;
    const nl = text.indexOf('\n', i + 2);
    if (nl !== -1 && nl < j) return null;
    return { value: text.slice(i + 2, j), start: i + 2, end: j, after: j + 2, quoted: true };
  }
  if (c === '"' || c === "'" || c === '`') {
    const limit = Math.min(text.length, i + 1 + MAX_VALUE_LEN);
    let j = i + 1;
    while (j < limit) {
      const ch = text[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === c) return { value: text.slice(i + 1, j), start: i + 1, end: j, after: j + 1, quoted: true };
      if (ch === '\n' && c !== '`') return null;
      j++;
    }
    return null;
  }
  let j = i;
  const limit = Math.min(text.length, i + MAX_VALUE_LEN);
  while (j < limit && !UNQUOTED_STOP.has(text[j] as string)) j++;
  if (j === i) return null;
  return { value: text.slice(i, j), start: i, end: j, after: j, quoted: false };
}

const IDENTIFIER_OR_MEMBER_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const LITERAL_KEYWORD_RE = /^(?:true|false|null|nil|none|undefined|yes|no|on|off)$/i;

function isReferenceValue(v: string): boolean {
  return (
    /^\$\{[^}]*\}$/.test(v) || // ${VAR}
    /^\$[A-Za-z_{(]?\w*$/.test(v) || // $VAR, or the `$` of an unquoted ${VAR} / $(cmd) cut at the brace
    /^\{\{[^}]*\}\}$/.test(v) || // {{ template }}
    /^%[A-Za-z_]\w*%$/.test(v) || // %VAR%
    /^(?:process\.env|os\.environ|env\.|getenv|import\.meta\.env)/.test(v)
  );
}

function decideAssignment(name: string, nameQuoted: boolean, spaced: boolean, sep: string, pv: ParsedValue, nextChar: string | undefined): boolean {
  const v = pv.value;
  if (v.length === 0) return false;
  if (v.startsWith('[REDACTED:')) return false;
  if (isReferenceValue(v)) return false;
  const allCaps = isAllCapsName(name);
  if (pv.quoted) {
    // A sentence in quotes next to a lowercase identifier is usually UI text
    // (`const tokenHelp = "paste your token"`), not a secret.
    if (/\s/.test(v) && !allCaps && !nameQuoted) return false;
    return true;
  }
  if (nextChar === '(') return false; // function call: getToken()
  if (/^-?\d+(?:\.\d+)?$/.test(v) || LITERAL_KEYWORD_RE.test(v)) return false;
  const lastSeg = name.split('.').pop() ?? name;
  if (v.toLowerCase() === lastSeg.toLowerCase() || v.toLowerCase() === name.toLowerCase()) return false;
  if (allCaps) return true;
  const identifierLike = IDENTIFIER_OR_MEMBER_RE.test(v);
  if (sep === '=') {
    if (spaced) return false; // code: `let token = refresh`
    if (identifierLike && v.includes('.')) return false; // token=config.token
    return true; // PASSWORD=..., --token=..., ?access_token=...
  }
  if (sep === ':=') return false; // Go: token := something
  // ':' — TS annotation (`password: string`), object literal (`{ token: accessToken }`)
  if (identifierLike && !(v.length >= 16 && hasDigit(v))) return false;
  return true;
}

const ASSIGNMENT_NAME = 'secret-assignment';

const assignmentRule: InternalRule = {
  name: ASSIGNMENT_NAME,
  description:
    'KEY=value / "key": "value" / key: value where the name contains password, secret, token, api key, auth, credential, private key, cookie... (name kept, value redacted)',
  regex: ASSIGNMENT_RE,
  apply(text: string): string {
    const re = new RegExp(ASSIGNMENT_RE.source, 'g');
    let out = '';
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const name = m[2] as string;
      const valueStart = m.index + m[0].length;
      if (!isSensitiveName(name)) {
        // Let the next search start inside the value (it may contain another assignment).
        continue;
      }
      const pv = parseValue(text, valueStart);
      if (pv === null) continue;
      const spaced = (m[4] as string).length > 0 || (m[6] as string).length > 0;
      if (decideAssignment(name, (m[1] as string).length > 0, spaced, m[5] as string, pv, text[pv.after])) {
        out += text.slice(last, pv.start) + tag(ASSIGNMENT_NAME);
        last = pv.end;
      }
      re.lastIndex = Math.max(re.lastIndex, pv.after);
    }
    return last === 0 ? text : out + text.slice(last);
  },
};

// ---------------------------------------------------------------------------

const BASE_RULES: InternalRule[] = [
  regexRule(
    'private-key',
    'PEM / PGP private key blocks (-----BEGIN ... PRIVATE KEY----- ... -----END ...), including truncated blocks with a body',
    // Body = base64 / whitespace / escaped newlines / header punctuation, never crossing a
    // `-----` marker (keeps this linear even with many unterminated BEGIN lines).
    /-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:[A-Za-z0-9+/=\s\\:,.]|-(?!----))*-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:\s|\\[rn])*[A-Za-z0-9+/=]{40,}(?:[A-Za-z0-9+/=\s\\:,.]|-(?!----))*)/g,
  ),
  regexRule(
    'connection-string',
    'Database / broker URLs with a password (postgres, mysql, mongodb(+srv), redis, amqp, mssql...): user and password removed, scheme and host kept',
    /(?<![A-Za-z0-9+.-])((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|clickhouse|cockroachdb|couchdb|neo4j(?:\+s)?):\/\/)([^\s/?#@:[\]'"<>]*):([^\s/?#[\]'"<>]*)@/gi,
    (_m, scheme) => `${scheme}${tag('connection-string')}@`,
  ),
  regexRule(
    'url-credentials',
    'Any scheme://user:password@host URL: credentials removed, scheme and host kept',
    /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/)([^\s/?#@:[\]'"<>]*):([^\s/?#[\]'"<>]*)@/g,
    (_m, scheme) => `${scheme}${tag('url-credentials')}@`,
  ),
  regexRule('anthropic-key', 'Anthropic API / admin keys (sk-ant-...)', /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/g),
  regexRule(
    'openai-key',
    'OpenAI keys (sk-..., sk-proj-..., sk-svcacct-..., sk-admin-...): >=20 chars with a digit and a letter',
    /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-|None-)?(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}/g,
  ),
  regexRule('google-api-key', 'Google API keys (AIza + 35)', /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g),
  regexRule('google-oauth', 'Google OAuth access tokens (ya29.) and client secrets (GOCSPX-)', /(?<![A-Za-z0-9_-])(?:ya29\.[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,})/g),
  regexRule(
    'github-token',
    'GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)',
    /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g,
  ),
  regexRule('gitlab-token', 'GitLab tokens (glpat-, gldt-, glrt-, glptt-...)', /(?<![A-Za-z0-9_-])gl(?:pat|dt|rt|ptt|cbt|oas|soat|ft|imt)-[A-Za-z0-9_-]{20,}/g),
  regexRule('slack-token', 'Slack tokens (xoxb-, xoxa-, xoxp-, xoxr-, xoxs-, xoxe-, xapp-)', /(?<![A-Za-z0-9_-])(?:xox[baprse]|xapp)-[A-Za-z0-9-]{10,}/g),
  regexRule(
    'slack-webhook',
    'Slack incoming webhook URLs (path redacted)',
    /(https:\/\/hooks\.slack\.com\/)(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{8,}/g,
    (_m, prefix) => `${prefix}${tag('slack-webhook')}`,
  ),
  regexRule(
    'stripe-key',
    'Stripe keys (sk_live_, rk_live_, pk_live_, *_test_, whsec_)',
    /(?<![A-Za-z0-9_])(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})/g,
  ),
  regexRule('npm-token', 'npm access tokens (npm_ + 36)', /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g),
  regexRule('aws-access-key-id', 'AWS access key ids (AKIA/ASIA/ABIA/ACCA + 16)', /(?<![A-Z0-9])(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Z0-9])/g),
  regexRule(
    'aws-secret-access-key',
    'aws_secret_access_key = <40 chars> (name kept)',
    /(aws_?secret_?access_?key\\?["']?\s*[:=]\s*\\?["']?)[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi,
    (_m, prefix) => `${prefix}${tag('aws-secret-access-key')}`,
  ),
  regexRule(
    'jwt',
    'JSON Web Tokens (eyJ<header>.eyJ<payload>.<signature>)',
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  ),
  regexRule(
    'bearer-token',
    'Bearer <token> (Authorization headers, curl -H, logs): token >=16 chars with a digit, symbol or mixed case',
    /\b([Bb]earer|BEARER)(\s+)([A-Za-z0-9._~+/-]{16,}=*)/g,
    (m, word, ws, token) => {
      const strong = /[0-9._~+/=-]/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token));
      return strong ? `${word}${ws}${tag('bearer-token')}` : m;
    },
  ),
  regexRule(
    'authorization-header',
    'Authorization: Basic/Digest/Token <credentials> (and bare credential values that look encoded)',
    /(\b(?:proxy-)?authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?)((?:basic|digest|token|bearer)[ \t]+)?(?![$%{<])([^\s"'\\,;[\]]{8,})/gi,
    (m, prefix, scheme, value) => {
      if (scheme || /[0-9+/=]/.test(value)) return `${prefix}${scheme}${tag('authorization-header')}`;
      return m;
    },
  ),
  regexRule(
    'cookie-header',
    'Cookie: / Set-Cookie: header values (must contain name=value)',
    /(\b(?:set-)?cookie[ \t]*:[ \t]*)([^\r\n]+)/gi,
    (m, prefix, value) => (value.includes('=') && !value.startsWith('[REDACTED:') ? `${prefix}${tag('cookie-header')}` : m),
  ),
  regexRule(
    'cli-secret-flag',
    'Command-line flags followed by a separate value: --password X, --token X, --api-key X, --secret X',
    /(--(?:[a-z0-9]+-)*(?:password|passwd|pass|token|secret|api-key|apikey|access-key|secret-key|private-key|client-secret|auth-token)[ \t]+)("[^"\n]{1,500}"|'[^'\n]{1,500}'|[^\s"'$[\-][^\s"'[\]]*)/gi,
    (_m, prefix, value) => {
      const q = value[0] === '"' || value[0] === "'" ? value[0] : '';
      return `${prefix}${q}${tag('cli-secret-flag')}${q}`;
    },
  ),
  regexRule(
    'cli-user-password',
    'curl-style -u user:password / --user user:password (user kept)',
    /((?<!\S)(?:-u|--user)[ \t]+["']?[^\s:'"[\]]+:)([^\s'"@[\]]+)/g,
    (m, prefix, pass) => (/^\d+$/.test(pass) ? m : `${prefix}${tag('cli-user-password')}`),
  ),
  regexRule(
    'email',
    'Email addresses (git@host SSH remotes and file@2x.png style names excluded)',
    /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.([A-Za-z]{2,24}))(?![A-Za-z0-9-])/g,
    (m, local, _domain, tld) => {
      if (local === 'git') return m;
      if (FILE_EXTENSION_TLDS.has(tld.toLowerCase())) return m;
      return tag('email');
    },
  ),
  assignmentRule,
  regexRule(
    'high-entropy',
    'Long (>=32) base64/hex-like strings right after a word like key, token, secret, password, credential',
    /((?:key|token|secret|passw(?:or)?d|credential)s?(?![A-Za-z0-9])[\s"'`:=,>]{1,8}(?:(?:is|was|value|=|:)[\s"'`:=]{1,4})?)([A-Za-z0-9+/_=.-]{32,})/gi,
    (m, prefix, value) => {
      const trimmed = value.replace(/\.+$/, '');
      const rest = value.slice(trimmed.length);
      if (trimmed.length < 32 || !looksLikeSecretBlob(trimmed)) return m;
      return `${prefix}${tag('high-entropy')}${rest}`;
    },
  ),
];

/** All rules in the order they are applied. Inspectable; do not mutate. */
export const REDACTION_RULES: readonly RedactionRule[] = Object.freeze(
  BASE_RULES.map((r) => Object.freeze({ name: r.name, regex: r.regex, description: r.description })),
);

/** Redact secrets (API keys, tokens, emails, .env values, private keys...) from free text. */
export function redactText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;
  for (const rule of BASE_RULES) out = rule.apply(out);
  return out;
}

// ---------------------------------------------------------------------------
// Deep redaction
// ---------------------------------------------------------------------------

const SECRET_PLACEHOLDER = tag('secret');

function redactSensitiveString(s: string): string {
  if (s.length === 0 || PLACEHOLDER_RE.test(s)) return s;
  return SECRET_PLACEHOLDER;
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

interface WalkState {
  /** original -> copy, one map per mode so a shared object keeps the stricter treatment where it is sensitive. */
  normal: Map<object, unknown>;
  sensitive: Map<object, unknown>;
}

function walk(v: unknown, sensitive: boolean, st: WalkState): unknown {
  if (typeof v === 'string') return sensitive ? redactSensitiveString(v) : redactText(v);
  if (v === null || typeof v !== 'object') return v;
  const seen = sensitive ? st.sensitive : st.normal;
  if (seen.has(v)) return seen.get(v);

  if (Array.isArray(v)) {
    const out: unknown[] = new Array(v.length);
    seen.set(v, out);
    for (let i = 0; i < v.length; i++) {
      if (i in v) out[i] = walk(v[i], sensitive, st);
    }
    return out;
  }
  if (v instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(v, out);
    for (const [k, val] of v) {
      const keySensitive = sensitive || (typeof k === 'string' && isSensitiveName(k));
      out.set(typeof k === 'string' ? redactText(k) : k, walk(val, keySensitive, st));
    }
    return out;
  }
  if (v instanceof Set) {
    const out = new Set<unknown>();
    seen.set(v, out);
    for (const val of v) out.add(walk(val, sensitive, st));
    return out;
  }
  if (!isPlainObject(v)) return v; // Date, RegExp, Buffer, class instances: left as is.

  const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(v) as object | null) as Record<string, unknown>;
  seen.set(v, out);
  for (const key of Object.keys(v)) {
    const val = (v as Record<string, unknown>)[key];
    const keySensitive = sensitive || isSensitiveName(key);
    // defineProperty: an own "__proto__" key (possible from JSON.parse) must stay data, not set the prototype.
    Object.defineProperty(out, redactText(key), {
      value: walk(val, keySensitive, st),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Deep-redact every string inside a JSON-like value. Returns a new value; the
 * input is not modified. Arrays, plain objects, Maps and Sets are copied
 * (cycles preserved); other objects (Date, class instances...) and all
 * non-string primitives are returned as is. Any string under a key that looks
 * sensitive (password, secret, token, api_key, apiKey, authorization, cookie,
 * private_key, ...) at any depth becomes "[REDACTED:secret]". Object keys are
 * redacted with redactText too.
 */
export function redactValue<T>(value: T): T {
  return walk(value, false, { normal: new Map(), sensitive: new Map() }) as T;
}
