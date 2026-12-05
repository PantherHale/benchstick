import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitiveName, REDACTION_RULES, redactText, redactValue } from '../../src/privacy/redact.ts';

const FIX = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'privacy');
const fixture = (name: string): string => readFileSync(join(FIX, name), 'utf8');

// [rule, input, expected output] — every secret below is FAKE.
const POSITIVES: Array<[string, string, string]> = [
  ['anthropic-key', 'key: sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE-abc_123 ok', 'key: [REDACTED:anthropic-key] ok'],
  ['anthropic-key', 'sk-ant-admin01-FAKEFAKEFAKEFAKE1234', '[REDACTED:anthropic-key]'],
  ['openai-key', 'use sk-FAKE1234567890abcdefghijklmn now', 'use [REDACTED:openai-key] now'],
  ['openai-key', 'sk-proj-FAKE_1234567890-abcdefghij', '[REDACTED:openai-key]'],
  ['google-api-key', 'k=AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345', 'k=[REDACTED:google-api-key]'],
  ['google-oauth', 'ya29.FAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:google-oauth]'],
  ['github-token', 'ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:github-token]'],
  ['github-token', 'gho_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:github-token]'],
  ['github-token', 'ghu_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:github-token]'],
  ['github-token', 'ghs_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:github-token]'],
  ['github-token', 'ghr_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:github-token]'],
  ['github-token', 'github_pat_11FAKE0123456789_FAKEFAKEFAKE', '[REDACTED:github-token]'],
  ['gitlab-token', 'glpat-FAKEFAKEFAKEFAKEFAKE', '[REDACTED:gitlab-token]'],
  ['slack-token', 'xoxb-123456789012-FAKEFAKEFAKE', '[REDACTED:slack-token]'],
  ['slack-token', 'xoxp-1234-5678-FAKEFAKE', '[REDACTED:slack-token]'],
  ['slack-webhook', 'https://hooks.slack.com/services/T000FAKE/B000FAKE/FAKEFAKEFAKE', 'https://hooks.slack.com/[REDACTED:slack-webhook]'],
  ['stripe-key', 'sk_live_FAKEFAKEFAKEFAKE1234', '[REDACTED:stripe-key]'],
  ['stripe-key', 'rk_live_FAKEFAKEFAKEFAKE1234', '[REDACTED:stripe-key]'],
  ['stripe-key', 'pk_live_FAKEFAKEFAKEFAKE1234', '[REDACTED:stripe-key]'],
  ['npm-token', 'npm_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234', '[REDACTED:npm-token]'],
  ['aws-access-key-id', 'id AKIAFAKEFAKEFAKEFAKE end', 'id [REDACTED:aws-access-key-id] end'],
  ['aws-access-key-id', 'ASIAFAKEFAKEFAKE1234', '[REDACTED:aws-access-key-id]'],
  ['aws-secret-access-key', 'aws_secret_access_key = FAKEfake/FAKEfake+FAKEfakeFAKEfakeFAKEfa', 'aws_secret_access_key = [REDACTED:aws-secret-access-key]'],
  ['aws-secret-access-key', '"AwsSecretAccessKey": "FAKEfake/FAKEfake+FAKEfakeFAKEfakeFAKEfa"', '"AwsSecretAccessKey": "[REDACTED:aws-secret-access-key]"'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFIn0.FAKEsig_abc-123', '[REDACTED:jwt]'],
  ['bearer-token', 'Authorization: Bearer FAKEtoken1234567890', 'Authorization: Bearer [REDACTED:bearer-token]'],
  ['bearer-token', "curl -H 'authorization: bearer FAKE.abc.def-ghi_jkl'", "curl -H 'authorization: bearer [REDACTED:bearer-token]'"],
  ['authorization-header', 'Authorization: Basic RkFLRTpGQUtF', 'Authorization: Basic [REDACTED:authorization-header]'],
  ['authorization-header', 'authorization: token FAKEFAKEFAKE', 'authorization: token [REDACTED:authorization-header]'],
  ['cookie-header', 'Cookie: sid=FAKE; theme=dark', 'Cookie: [REDACTED:cookie-header]'],
  ['cookie-header', 'Set-Cookie: sid=FAKE; HttpOnly', 'Set-Cookie: [REDACTED:cookie-header]'],
  [
    'private-key',
    'a\n-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEFAKE\nFAKE==\n-----END RSA PRIVATE KEY-----\nb',
    'a\n[REDACTED:private-key]\nb',
  ],
  ['private-key', '"-----BEGIN PRIVATE KEY-----\\nMIIEFAKE\\n-----END PRIVATE KEY-----\\n"', '"[REDACTED:private-key]\\n"'],
  ['private-key', '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE (truncated', '[REDACTED:private-key](truncated'],
  ['private-key', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nFAKE\n-----END PGP PRIVATE KEY BLOCK-----', '[REDACTED:private-key]'],
  ['url-credentials', 'https://alice:FAKEpw@example.com/x', 'https://[REDACTED:url-credentials]@example.com/x'],
  ['url-credentials', 'git clone https://x-access-token:FAKEpw@github.com/o/r', 'git clone https://[REDACTED:url-credentials]@github.com/o/r'],
  ['url-credentials', 'ftp://bob:p@ss@ftp.example.com/', 'ftp://[REDACTED:url-credentials]@ftp.example.com/'],
  ['connection-string', 'postgres://app:FAKEpw@db.example.com:5432/app', 'postgres://[REDACTED:connection-string]@db.example.com:5432/app'],
  ['connection-string', 'postgresql://app:FAKEpw@localhost/app', 'postgresql://[REDACTED:connection-string]@localhost/app'],
  ['connection-string', 'mysql://root:FAKEpw@127.0.0.1:3306/db', 'mysql://[REDACTED:connection-string]@127.0.0.1:3306/db'],
  ['connection-string', 'mongodb://u:FAKEpw@h1,h2/db', 'mongodb://[REDACTED:connection-string]@h1,h2/db'],
  ['connection-string', 'mongodb+srv://u:FAKEpw@cluster0.example.net/db', 'mongodb+srv://[REDACTED:connection-string]@cluster0.example.net/db'],
  ['connection-string', 'redis://:FAKEpw@cache:6379/0', 'redis://[REDACTED:connection-string]@cache:6379/0'],
  ['email', 'mail jane.doe+tag@example.com now', 'mail [REDACTED:email] now'],
  ['email', 'Co-Authored-By: Someone <someone@sub.example.co.uk>', 'Co-Authored-By: Someone <[REDACTED:email]>'],
  ['secret-assignment', 'DATABASE_PASSWORD=hunter2', 'DATABASE_PASSWORD=[REDACTED:secret-assignment]'],
  ['secret-assignment', 'export API_KEY="FAKEvalue"', 'export API_KEY="[REDACTED:secret-assignment]"'],
  ['secret-assignment', "export SECRET_TOKEN='FAKE value with spaces'", "export SECRET_TOKEN='[REDACTED:secret-assignment]'"],
  ['secret-assignment', '{"apiKey": "FAKEvalue", "n": 1}', '{"apiKey": "[REDACTED:secret-assignment]", "n": 1}'],
  ['secret-assignment', '{\\"client_secret\\": \\"FAKEvalue\\"}', '{\\"client_secret\\": \\"[REDACTED:secret-assignment]\\"}'],
  ['secret-assignment', 'password: "hunter2"', 'password: "[REDACTED:secret-assignment]"'],
  ['secret-assignment', 'POSTGRES_PASSWORD: FAKEpw', 'POSTGRES_PASSWORD: [REDACTED:secret-assignment]'],
  ['secret-assignment', 'const token = "FAKEliteral"', 'const token = "[REDACTED:secret-assignment]"'],
  ['secret-assignment', 'mycli --password=FAKEpw --verbose', 'mycli --password=[REDACTED:secret-assignment] --verbose'],
  ['secret-assignment', '/cb?code=1&access_token=FAKE&x=y', '/cb?code=1&access_token=[REDACTED:secret-assignment]&x=y'],
  ['secret-assignment', 'Server=db;User Id=sa;Password=FAKEpw;', 'Server=db;User Id=sa;Password=[REDACTED:secret-assignment];'],
  ['secret-assignment', 'x-api-key: FAKE1234567890abcd', 'x-api-key: [REDACTED:secret-assignment]'],
  ['secret-assignment', 'password: p@ss-word!', 'password: [REDACTED:secret-assignment]'],
  ['cli-secret-flag', 'mysql --password FAKEpw -u root', 'mysql --password [REDACTED:cli-secret-flag] -u root'],
  ['cli-secret-flag', 'tool --api-key "FAKE value"', 'tool --api-key "[REDACTED:cli-secret-flag]"'],
  ['cli-user-password', 'curl -u bob:FAKEpw https://example.com', 'curl -u bob:[REDACTED:cli-user-password] https://example.com'],
  ['high-entropy', 'my token is a8f9c2e1b7d64f3a9e0c5b2d8f1a7e6c4b9d0e3f.', 'my token is [REDACTED:high-entropy].'],
  ['high-entropy', 'signing key: Zm9vYmFyFAKEbase64value0123456789abcdEF==', 'signing key: [REDACTED:high-entropy]'],
];

test('every rule in REDACTION_RULES has at least one positive case', () => {
  const covered = new Set(POSITIVES.map(([r]) => r));
  for (const rule of REDACTION_RULES) {
    assert.ok(covered.has(rule.name), `no positive test for rule ${rule.name}`);
    assert.ok(rule.regex instanceof RegExp && rule.regex.global, `${rule.name} exposes a global regex`);
    assert.ok(rule.description.length > 0);
  }
  assert.equal(new Set(REDACTION_RULES.map((r) => r.name)).size, REDACTION_RULES.length, 'rule names are unique');
});

for (const [rule, input, expected] of POSITIVES) {
  test(`redacts ${rule}: ${JSON.stringify(input).slice(0, 60)}`, () => {
    const out = redactText(input);
    assert.equal(out, expected);
    assert.equal(redactText(out), out, 'idempotent');
  });
}

// Normal text and code that must survive unchanged.
const NEGATIVES: string[] = [
  'const token = getToken();',
  'let secret = other;',
  'function f(password: string, token?: string): void {}',
  'interface A { apiKey: string; privateKey: Buffer; authorization: string | null }',
  'const options = { token: accessToken, password };',
  'if (token === undefined || password == null || secret !== x) {}',
  'this.token = token; config.password = form.password;',
  'const apiKey = process.env.API_KEY;',
  'API_KEY=${OTHER_KEY}',
  'TOKEN=$GITHUB_TOKEN',
  'def f(password=password, token=None): pass',
  'token := os.Getenv("TOKEN")',
  'secret = os.environ["APP_SECRET"]',
  'const maxTokens = 4096; max_tokens=4096; {"input_tokens": 12, "output_tokens": 3}',
  '{"token_count": "12", "secret_name": "prod/db", "auth_url": "https://example.com/oauth"}',
  'const tokenHelp = "paste your token here";',
  'Authorization: Bearer ${TOKEN}',
  'the bearer token goes in the Authorization header',
  'password: hunter2', // documented miss: lowercase unquoted identifier after ':' looks like code
  'react@18.3.1 lodash@4.17.21 @types/node icon@2x.png git@github.com:org/repo.git',
  'https://example.com:8443/path?x=1 postgres://db.example.com/app',
  'commit 3f786850e387550fdab836ed7e6dc881de23001b',
  "const PEM = '-----BEGIN PRIVATE KEY-----';",
  'sk-learn is a library; task-runner-config-file-name',
  'cookie: string',
  'for (const key of keys) map[key] = "value";',
  'const authorName = "Ada"; const AUTHOR = "Ada";',
  'cache key: src/components/very/long/path/to/some/file.tsx',
  'DEBUG=false PORT=3000',
  '',
];

for (const input of NEGATIVES) {
  test(`leaves normal text alone: ${JSON.stringify(input).slice(0, 60)}`, () => {
    assert.equal(redactText(input), input);
  });
}

test('fixture: .env file redacts values and keeps names', () => {
  assert.equal(redactText(fixture('env-file.txt')), fixture('env-file.expected.txt'));
});

test('fixture: normal code is unchanged byte for byte', () => {
  const code = fixture('normal-code.ts.txt');
  assert.equal(redactText(code), code);
});

test('fixture: mixed log leaks none of its FAKE secrets', () => {
  const src = fixture('mixed-log.txt');
  assert.ok(src.includes('FAKE'));
  const out = redactText(src);
  const leaked = out.split('\n').filter((l) => l.includes('FAKE'));
  assert.deepEqual(leaked, [], 'every FAKE secret must be redacted');
  assert.ok(out.includes('"region": "us-east-1"'), 'non-secret values survive');
  assert.ok(out.includes('aws_access_key_id = [REDACTED:aws-access-key-id]'));
});

test('idempotent on every fixture and on all positives concatenated', () => {
  const inputs = [
    fixture('env-file.txt'),
    fixture('normal-code.ts.txt'),
    fixture('mixed-log.txt'),
    POSITIVES.map(([, i]) => i).join('\n'),
    POSITIVES.map(([, i]) => i).join(' '),
  ];
  for (const input of inputs) {
    const once = redactText(input);
    assert.equal(redactText(once), once);
  }
});

test('non-string input to redactText is returned as is', () => {
  assert.equal(redactText(undefined as unknown as string), undefined);
});

// ---------------------------------------------------------------------------
// redactValue
// ---------------------------------------------------------------------------

test('redactValue deep-redacts strings and returns a new value', () => {
  const input = {
    type: 'assistant',
    n: 42,
    ok: true,
    nothing: null,
    message: { content: [{ type: 'text', text: 'key sk-ant-api03-FAKEFAKEFAKEFAKEFAKE1234' }] },
    list: ['mail a@example.com', 7, ['nested ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1234']],
  };
  const snapshot = JSON.parse(JSON.stringify(input)) as unknown;
  const out = redactValue(input);
  assert.notEqual(out, input);
  assert.notEqual(out.message, input.message);
  assert.deepEqual(input, snapshot, 'input not mutated');
  assert.deepEqual(out, {
    type: 'assistant',
    n: 42,
    ok: true,
    nothing: null,
    message: { content: [{ type: 'text', text: 'key [REDACTED:anthropic-key]' }] },
    list: ['mail [REDACTED:email]', 7, ['nested [REDACTED:github-token]']],
  });
});

test('redactValue: any string under a sensitive key becomes [REDACTED:secret]', () => {
  const out = redactValue({
    password: 'hunter2',
    secret: 'x',
    token: 'abc',
    api_key: 'abc',
    apiKey: 'abc',
    authorization: 'Bearer abc',
    Authorization: 'Basic abc',
    cookie: 'sid=1',
    private_key: 'abc',
    GITHUB_TOKEN: 'abc',
    db: { credentials: { user: 'bob', pass: 'pw', port: 5432 } },
    headers: { 'x-api-key': 'abc', 'content-type': 'json' },
    // Not sensitive:
    key: 'value',
    sessionId: '7f1c-uuid',
    tokenCount: 'twelve',
    max_tokens: 4096,
    input_tokens: 12,
    author: 'Ada',
    password_hint: 'pet name',
    emptyPassword: { password: '' },
  });
  assert.deepEqual(out, {
    password: '[REDACTED:secret]',
    secret: '[REDACTED:secret]',
    token: '[REDACTED:secret]',
    api_key: '[REDACTED:secret]',
    apiKey: '[REDACTED:secret]',
    authorization: '[REDACTED:secret]',
    Authorization: '[REDACTED:secret]',
    cookie: '[REDACTED:secret]',
    private_key: '[REDACTED:secret]',
    GITHUB_TOKEN: '[REDACTED:secret]',
    db: { credentials: { user: '[REDACTED:secret]', pass: '[REDACTED:secret]', port: 5432 } },
    headers: { 'x-api-key': '[REDACTED:secret]', 'content-type': 'json' },
    key: 'value',
    sessionId: '7f1c-uuid',
    tokenCount: 'twelve',
    max_tokens: 4096,
    input_tokens: 12,
    author: 'Ada',
    password_hint: 'pet name',
    emptyPassword: { password: '' },
  });
});

test('isSensitiveName table', () => {
  const yes = ['password', 'PASSWORD', 'db_password', 'dbPassword', 'secret', 'clientSecret', 'token', 'accessToken', 'auth_token', 'api_key', 'apiKey', 'APIKey', 'x-api-key', 'authorization', 'Authorization', 'cookie', 'private_key', 'privateKey', 'API_KEY', 'STRIPE_KEY', 'KEY', 'MYSQL_PWD', 'passwd', 'credentials', 'PRIVATE_THING'];
  const no = ['key', 'keys', 'monkey', 'author', 'authorName', 'max_tokens', 'inputTokens', 'tokenizer', 'token_count', 'secret_name', 'auth_url', 'sessionId', 'primaryKey', 'keyboard', 'username', 'PORT'];
  for (const n of yes) assert.equal(isSensitiveName(n), true, `${n} should be sensitive`);
  for (const n of no) assert.equal(isSensitiveName(n), false, `${n} should not be sensitive`);
});

test('redactValue handles cycles and shared references safely', () => {
  const shared = { note: 'a@example.com' };
  const a: Record<string, unknown> = { name: 'root', shared, again: shared };
  a['self'] = a;
  const arr: unknown[] = ['x'];
  arr.push(arr);
  a['arr'] = arr;
  const out = redactValue(a) as Record<string, unknown>;
  assert.equal(out['self'], out, 'cycle preserved in the copy');
  assert.notEqual(out, a);
  assert.equal(out['shared'], out['again'], 'shared reference stays shared');
  assert.deepEqual(out['shared'], { note: '[REDACTED:email]' });
  const outArr = out['arr'] as unknown[];
  assert.equal(outArr[1], outArr);
  // Same object reachable under a sensitive key and a normal key: each path gets its own treatment.
  const creds = { value: 'plain text' };
  const both = redactValue({ secret: creds, public: creds }) as Record<string, { value: string }>;
  assert.equal(both['secret']?.value, '[REDACTED:secret]');
  assert.equal(both['public']?.value, 'plain text');
});

test('redactValue leaves non-strings and non-plain objects alone; handles Map/Set and __proto__ keys', () => {
  assert.equal(redactValue(5), 5);
  assert.equal(redactValue(null), null);
  assert.equal(redactValue(undefined), undefined);
  assert.equal(redactValue(true), true);
  const d = new Date(0);
  assert.equal(redactValue(d), d);
  assert.equal(redactValue('mail a@example.com'), 'mail [REDACTED:email]');
  const m = redactValue(new Map<string, unknown>([['token', 'abc'], ['note', 'b@example.com']]));
  assert.equal(m.get('token'), '[REDACTED:secret]');
  assert.equal(m.get('note'), '[REDACTED:email]');
  const s = redactValue(new Set(['c@example.com']));
  assert.deepEqual([...s], ['[REDACTED:email]']);
  const parsed = JSON.parse('{"__proto__": {"polluted": "c@example.com"}}') as Record<string, unknown>;
  const out = redactValue(parsed);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__')?.value, { polluted: '[REDACTED:email]' });
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('redactValue is idempotent', () => {
  const v = { password: 'x', nested: { text: 'TOKEN=abc sk-ant-api03-FAKEFAKEFAKEFAKEFAKE1234 a@example.com' }, already: '[REDACTED:email]' };
  const once = redactValue(v);
  assert.deepEqual(redactValue(once), once);
  assert.equal(redactValue({ token: '[REDACTED:github-token]' }).token, '[REDACTED:github-token]');
});

// ---------------------------------------------------------------------------
// Performance: no catastrophic backtracking
// ---------------------------------------------------------------------------

function timeIt(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

const MB = 1024 * 1024;
const BUDGET_MS = 1000;

test('perf: 1 MB of realistic mixed log text redacts well under a second', () => {
  const unit = fixture('mixed-log.txt') + fixture('normal-code.ts.txt') + fixture('env-file.txt');
  const big = unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  let out = '';
  const ms = timeIt(() => {
    out = redactText(big);
  });
  assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms`);
  assert.ok(!out.includes('sk-ant-api03-FAKE'));
});

const ADVERSARIAL: Array<[string, string]> = [
  ['one long letter run', 'a'.repeat(MB)],
  ['one long base64 run', 'Ab3+/'.repeat(MB / 5)],
  ['email-ish local part, no @', 'a.b_c-d%e+f'.repeat(MB / 11)],
  ['many @ signs', 'a@'.repeat(MB / 2)],
  ['dotted domain with no TLD end', 'x@' + 'b.'.repeat(MB / 2 - 1) + '1'],
  ['url scheme repeated', 'x://a:'.repeat(MB / 6)],
  ['url credentials w/o @', 'https://' + 'u:p'.repeat(MB / 3)],
  ['unterminated private keys', '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(MB / 32)],
  ['unclosed quotes after sensitive names', 'API_KEY="'.repeat(MB / 9)],
  ['assignment chains', 'token=a&'.repeat(MB / 8)],
  ['long identifier names', ('x'.repeat(150) + '_TOKEN ').repeat(MB / 157)],
  ['sk- prefixes', 'sk-'.repeat(MB / 3)],
  ['eyJ fragments', 'eyJabcdefgh.'.repeat(MB / 12)],
  ['bearer words', 'Bearer '.repeat(MB / 7)],
  ['keyword gaps', 'token: '.repeat(MB / 7)],
  ['cli flags', '--a-b-c-d-e-f-g-h '.repeat(MB / 18)],
  ['whitespace', ' \t\n'.repeat(MB / 3)],
];

for (const [label, input] of ADVERSARIAL) {
  test(`perf: adversarial input (${label}, ~1 MB) stays linear`, () => {
    const ms = timeIt(() => redactText(input));
    assert.ok(ms < BUDGET_MS, `${label}: took ${ms.toFixed(0)} ms`);
  });
}

test('perf: redactValue on a large log-shaped object', () => {
  const line = { type: 'user', message: { content: [{ type: 'tool_result', content: fixture('mixed-log.txt') }] }, password: 'x' };
  const many = Array.from({ length: 400 }, () => structuredClone(line));
  const ms = timeIt(() => redactValue(many));
  assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)} ms`);
});
