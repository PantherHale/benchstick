/**
 * Files the AI wrote through shell commands (Bash, PowerShell, Codex's shell).
 *
 * Agents often write files without the Edit/Write tools: `cat > f <<'EOF'`,
 * `cat >> notes.md <<'EOF'`, `sed -i`, a short Python or Node script that
 * edits a file, PowerShell `Set-Content`. Counting only Edit/Write filed those
 * tasks as "no code" (research), which put real coding work in the wrong
 * comparison group.
 *
 * Only content the AI authored counts, and only when the target can be read
 * from the command. An unreadable target counts nothing (conservative):
 *  - a heredoc, `cat`, `echo` or `printf` redirected to a file (`>` / `>>`),
 *    and `tee FILE`;
 *  - `sed -i` / `perl -pi` in-place edits (the files are the trailing arguments);
 *  - Python / Node scripts (heredoc, `-c`, `-e`) that write text files: the
 *    file-like string literals in the script (read-modify-write helpers name
 *    the file they edit), except literals the script only imports or reads
 *    (`require('./x')`, `from './x'`, `readFileSync('x')`, `open('x')`);
 *  - PowerShell Set-Content / Add-Content / Out-File and [IO.File]::Write*,
 *    with a literal path or a variable assigned one in the same command.
 * Output of other programs (`npm test > out.json`, `git diff > x.diff`) is not
 * authored and does not count. Targets in temp folders, /dev/null, NUL and
 * $null, with unexpanded variables or globs, or that are not code, docs or
 * config files are ignored. `#` comments are skipped (an apostrophe in one is
 * not a quote).
 *
 * Folders: a `cd` moves the folder later relative targets are read from, in
 * the same command and in later commands of the task (the agent's shell keeps
 * its folder). Started from the project folder, targets come out absolute; a
 * `cd` that cannot be read (`cd ~`, `cd $DIR`) leaves them relative.
 *
 * Lines: heredoc / echo / printf text gives the lines written; in-place edits
 * and scripts give none (unknown), so they count toward the file count only.
 */
import { posix } from 'node:path';
import { isAbsoluteAnywhere, pathKey } from '../paths.ts';
import type { AssistantEvent, Task, ToolCall } from '../types.ts';

export interface ShellWrite {
  /** Target as written in the command: absolute, or relative to the command's folder. */
  file: string;
  /** Lines written, when the text is in the command (heredoc, echo, printf); else empty. */
  lines: string[];
}

const QUOTE = '\u0001';
const HEREDOC = '\u0002';
const REDACTED = '[REDACTED:';

const SOURCE_EXT = new Set(
  (
    'ts tsx mts cts js jsx mjs cjs py pyi rb go rs java kt kts swift c h cc cpp cxx hpp cs fs fsx vb lua luau php ' +
    'sh bash zsh fish ps1 psm1 bat cmd sql css scss sass less html htm vue svelte astro md mdx rst adoc ' +
    'json jsonc json5 yml yaml toml ini cfg conf xml gradle properties tf tfvars hcl proto graphql gql ' +
    'dart ex exs erl hrl hs ml mli clj cljs scala r jl nim zig sol prisma'
  ).split(' '),
);
const SOURCE_NAMES = new Set([
  'dockerfile', 'makefile', 'procfile', 'jenkinsfile', 'codeowners', '.gitignore', '.gitattributes', '.dockerignore',
  '.editorconfig', '.npmrc', '.nvmrc', '.prettierrc', '.eslintrc', '.env.example',
]);

const AUTHOR_CMDS = new Set(['cat', 'echo', 'printf', 'write-output']);
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'time', 'nohup', 'env', 'exec']);
// Shell keywords in front of a command: `then echo x > a.ts`, `do sed -i ... "$f"`.
const SHELL_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '(']);
// `uv run python ...`, `npx tsx ...`: the program is the word after the runner.
const RUN_PREFIXES = new Set(['uv', 'poetry', 'pipenv', 'pdm', 'hatch', 'rye']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const PY_CMD = /^(?:python(?:\d(?:\.\d+)?)?|py)(?:\.exe)?$/;
const JS_CMD = /^(?:node|deno|bun|tsx|ts-node)(?:\.exe)?$/;
const PY_WRITE = /\bopen\([^()]*,\s*(?:mode\s*=\s*)?['"][wax]t?\+?['"]|\.write_text\(/;
const JS_WRITE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|outputFileSync|writeTextFile)\s*\(|\bBun\.write\(/;
// Bounded repeats keep this linear on huge scripts.
const SCRIPT_PATH = /(['"`])((?:[A-Za-z]:)?[\w./\\ @+-]{0,240}?[\w@+-]\.([A-Za-z0-9]{1,10}))\1/g;
// Literals a script only imports or reads: module specifiers, read calls, open() without a write mode.
const SCRIPT_READS =
  /\b(?:require|import|readFileSync|readFile|readdirSync|readdir|existsSync|exists|statSync|stat|lstatSync|createReadStream|accessSync|readJsonSync|readJson|isfile|isdir|getsize)\s*\(\s*['"`][^'"`\n]{0,300}['"`]|\b(?:from|import)\s+['"][^'"\n]{0,300}['"]|\bPath\(\s*['"][^'"\n]{0,300}['"]\s*\)\.read_(?:text|bytes)\(|\bopen\(\s*['"][^'"\n]{0,300}['"]\s*(?:\)|,\s*(?:mode\s*=\s*)?['"]r[bt]?['"]|,\s*encoding\s*=)/g;
const PS_WRITE_CMDS = new Set(['set-content', 'add-content', 'out-file']);
const PS_VALUE_PARAMS = new Set([
  '-value', '-encoding', '-inputobject', '-width', '-stream', '-filter', '-include', '-exclude', '-delimiter',
  // common parameters that take a value
  '-erroraction', '-ea', '-errorvariable', '-ev', '-warningaction', '-wa', '-warningvariable', '-wv',
  '-informationaction', '-infa', '-informationvariable', '-iv', '-outvariable', '-ov', '-outbuffer', '-ob',
  '-pipelinevariable', '-pv', '-credential',
]);
const PS_PATH_PARAMS = new Set(['-path', '-filepath', '-literalpath']);
const PS_FILE_API = /\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllLines|AppendAllText|AppendAllLines)\(\s*([^,)]+)/gi;
// `>` / `>>` for stdout only: not 2>, &>, >&2, =>, ->, >=. Before it: the start, a space or `(`
// (with an optional 1), or the end of a word that is not a number (`echo hi>a.ts`, `"x">a.ts`).
// The target stops at a heredoc marker (`cat >f<<EOF`); quote markers stay (a quoted path).
const REDIRECT = /(?:(?:^|[\s(])1?|(?<=[A-Za-z_\u0001\])]))(>>?)(?![>&=])[ \t]*([^\s;|&()<>\u0002]+)/g;
const NESTED_SHELLS = new Set(['bash', 'sh', 'zsh', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const CD_CMDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl']);
const MAX_DEPTH = 2;

/** Bash heredoc bodies and PowerShell here-strings, replaced by a numbered marker. */
function extractHeredocs(command: string): { text: string; bodies: string[] } {
  const lines = command.split(/\r?\n/);
  const out: string[] = [];
  const bodies: string[] = [];
  const marker = (n: number): string => `${HEREDOC}${n}${HEREDOC}`;
  // An end line searched for from line s and not found is not found from any later line either:
  // remembering that keeps many unclosed `<<` (C++ streams, bit shifts) from rescanning to the end.
  const missingFrom = new Map<string, number>();
  const missing = (key: string, from: number): boolean => (missingFrom.get(key) ?? Infinity) <= from;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const ps = /@(['"])[ \t]*$/.exec(line);
    if (ps) {
      const close = `${ps[1]}@`;
      let end = -1;
      if (!missing(close, i + 1)) {
        for (let k = i + 1; k < lines.length && end < 0; k++) if (lines[k]!.trimStart().startsWith(close)) end = k;
        if (end < 0) missingFrom.set(close, i + 1);
      }
      if (end > i) {
        bodies.push(lines.slice(i + 1, end).join('\n'));
        out.push(line.slice(0, ps.index) + marker(bodies.length - 1) + lines[end]!.trimStart().slice(close.length));
        i = end;
        continue;
      }
    }
    const marks = [...line.matchAll(/<<(-?)[ \t]*(['"]?)([A-Za-z_][\w.-]*)\2/g)];
    if (marks.length === 0) {
      out.push(line);
      continue;
    }
    let j = i + 1;
    const found: { index: number; length: number; body: string }[] = [];
    for (const m of marks) {
      const delim = m[3]!;
      const strip = m[1] === '-';
      const key = `${m[1]}${delim}`;
      const start = j;
      if (missing(key, start)) break;
      while (j < lines.length && (strip ? lines[j]!.trim() : lines[j]!.trimEnd()) !== delim) j++;
      if (j >= lines.length) {
        missingFrom.set(key, start);
        break;
      }
      found.push({ index: m.index ?? 0, length: m[0].length, body: lines.slice(start, j).join('\n') });
      j++;
    }
    if (found.length !== marks.length) {
      // No closing line: "<<" was something else (a C++ stream, a quoted string).
      out.push(line);
      continue;
    }
    const ids = found.map((f) => bodies.push(f.body) - 1);
    let rebuilt = line;
    for (let k = found.length - 1; k >= 0; k--) {
      const f = found[k]!;
      rebuilt = rebuilt.slice(0, f.index) + marker(ids[k]!) + rebuilt.slice(f.index + f.length);
    }
    out.push(rebuilt);
    i = j - 1;
  }
  return { text: out.join('\n'), bodies };
}

/** Quoted strings replaced by a numbered marker, so separators and `>` inside them are ignored. */
function maskQuotes(text: string): { text: string; quoted: string[] } {
  const quoted: string[] = [];
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    // A `#` starting a word outside quotes starts a comment (bash and PowerShell): `# don't` has no quote.
    if (ch === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1]!))) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < text.length && text[j] !== ch) {
        // In double quotes a backslash escapes only $ ` " \ (bash): "\n" stays a backslash and an n.
        if (ch === '"' && text[j] === '\\' && j + 1 < text.length && '$`"\\'.includes(text[j + 1]!)) {
          value += text[j + 1];
          j += 2;
          continue;
        }
        value += text[j];
        j++;
      }
      if (j >= text.length) return { text: out + text.slice(i), quoted };
      quoted.push(value);
      out += `${QUOTE}${quoted.length - 1}${QUOTE}`;
      i = j + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, quoted };
}

const HEREDOC_IN = new RegExp(`${HEREDOC}(\\d+)${HEREDOC}`, 'g');

/**
 * A temp folder, a scratchpad, or a device (/dev/null, NUL, $null). Temp folders are the system
 * ones and a `tmp/` or `temp/` folder a relative path starts in; `src/temp/` inside a project is code.
 */
export function isTempOrDevice(p: string): boolean {
  const s = p.replace(/\\/g, '/').toLowerCase();
  return (
    s.startsWith('/dev/') ||
    s === 'nul' ||
    s === 'con' ||
    s === '$null' ||
    /^(?:\/(?:private\/|var\/)?tmp\/|(?:\/[a-z]|\/mnt\/[a-z]|[a-z]:)\/(?:tmp|temp)\/|(?:\.\/)?(?:tmp|temp)\/)/.test(s) ||
    s.includes('appdata/local/temp/') ||
    s.includes('/scratchpad/') ||
    s.startsWith('/var/folders/') ||
    s.startsWith('/private/var/folders/')
  );
}

function isSourceLike(p: string): boolean {
  const base = p.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  if (SOURCE_NAMES.has(base)) return true;
  const ext = /\.([a-z0-9]+)$/.exec(base)?.[1];
  return ext !== undefined && SOURCE_EXT.has(ext);
}

/** A cleaned target, or null when it is not a code/docs/config file the command clearly names. */
function target(raw: string): string | null {
  const t = raw.trim().replace(/[;)]+$/, '');
  if (t === '' || t.includes(REDACTED) || /[$`*?{}%\u0001\u0002]/.test(t)) return null;
  if (isTempOrDevice(t) || !isSourceLike(t)) return null;
  return t;
}

const linesOf = (text: string): string[] => text.split(/\r?\n|\\n/).filter((l) => l.trim() !== '' && !l.includes(REDACTED));

interface Ctx {
  quoted: string[];
  bodies: string[];
  /** PowerShell `$name = 'literal'` assignments in the command. */
  vars: Map<string, string>;
}

/** Literal text of a token: quote markers resolved. */
function lit(token: string, ctx: Ctx): string {
  return token.replace(new RegExp(`${QUOTE}(\\d+)${QUOTE}`, 'g'), (_, n: string) => ctx.quoted[Number(n)] ?? '');
}

function heredocBodies(stmt: string, ctx: Ctx): string[] {
  return [...stmt.matchAll(HEREDOC_IN)].map((m) => ctx.bodies[Number(m[1])] ?? '');
}

/** The statement's words, with leading `VAR=x`, sudo-style wrappers and `(`/`{` dropped. */
function words(stmt: string): string[] {
  const ws = stmt.trim().replace(/^[({]\s*/, '').split(/\s+/).filter((w) => w !== '');
  let i = 0;
  while (i < ws.length && (/^[A-Za-z_]\w*=/.test(ws[i]!) || WRAPPERS.has(ws[i]!) || SHELL_KEYWORDS.has(ws[i]!))) i++;
  const runner = ws[i]?.toLowerCase() ?? '';
  if ((RUN_PREFIXES.has(runner) && ws[i + 1] === 'run') || PACKAGE_RUNNERS.has(runner)) {
    i += PACKAGE_RUNNERS.has(runner) ? 1 : 2;
    while (i < ws.length && ws[i]!.startsWith('-')) i++;
  }
  return ws.slice(i);
}

const commandName = (word: string | undefined): string => (word ?? '').split(/[\\/]/).pop()!.toLowerCase();

function redirects(stmt: string, cmd: string, args: readonly string[], ctx: Ctx): ShellWrite[] {
  // A bare string or here-string is output in PowerShell: `"x" > a.ts`, `@'...'@ > a.ts`.
  const literal = cmd.startsWith(QUOTE) || cmd.startsWith(HEREDOC);
  if (!AUTHOR_CMDS.has(cmd) && !literal) return [];
  const out: ShellWrite[] = [];
  const bodies = heredocBodies(stmt, ctx);
  for (const m of stmt.matchAll(REDIRECT)) {
    const file = target(lit(m[2]!, ctx));
    if (!file) continue;
    let lines: string[] = [];
    if (bodies.length > 0) lines = linesOf(bodies[0]!);
    else if (literal) lines = linesOf(lit(new RegExp(`^${QUOTE}\\d+${QUOTE}`).exec(cmd)?.[0] ?? '', ctx));
    else if (cmd === 'echo' || cmd === 'printf' || cmd === 'write-output') {
      const text = args
        .filter((a) => !/^-[a-zA-Z]+$/.test(a) && !/^1?>/.test(a) && !a.includes(m[2]!))
        .map((a) => lit(a, ctx))
        .join(' ');
      lines = linesOf(text);
    }
    out.push({ file, lines });
  }
  return out;
}

function teeWrites(stmt: string, args: readonly string[], ctx: Ctx): ShellWrite[] {
  const bodies = heredocBodies(stmt, ctx);
  return args
    .filter((a) => !a.startsWith('-') && !a.includes(HEREDOC) && !/^[<>]/.test(a))
    .map((a) => target(lit(a, ctx)))
    .filter((f): f is string => f !== null)
    .map((file) => ({ file, lines: bodies.length > 0 ? linesOf(bodies[0]!) : [] }));
}

/** sed -i / perl -pi: files are the arguments after the script. */
function inPlaceWrites(args: readonly string[], ctx: Ctx): ShellWrite[] {
  if (!args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) return [];
  const files: string[] = [];
  let scriptGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-e' || a === '-f' || a === '--expression' || a === '--file') {
      scriptGiven = true;
      i++;
      continue;
    }
    if (a.startsWith('-')) {
      if (/^-[a-zA-Z]*e$/.test(a)) {
        scriptGiven = true;
        i++;
      }
      continue;
    }
    if (!scriptGiven) {
      scriptGiven = true;
      continue;
    }
    files.push(a);
  }
  return files.map((a) => target(lit(a, ctx))).filter((f): f is string => f !== null).map((file) => ({ file, lines: [] }));
}

/** Python / Node scripts that write text files: the file-like literals they name. */
function scriptWrites(stmt: string, cmd: string, args: readonly string[], ctx: Ctx): ShellWrite[] {
  const isPy = PY_CMD.test(cmd);
  if (!isPy && !JS_CMD.test(cmd)) return [];
  const scripts = heredocBodies(stmt, ctx);
  for (let i = 0; i < args.length - 1; i++) {
    if (['-c', '-e', '--eval', '-p', '--print'].includes(args[i]!)) scripts.push(lit(args[i + 1]!, ctx));
  }
  const files = new Set<string>();
  for (const s of scripts) {
    if (!(isPy ? PY_WRITE : JS_WRITE).test(s)) continue;
    for (const m of s.replace(SCRIPT_READS, ' ').matchAll(SCRIPT_PATH)) {
      const value = m[2]!;
      // A string with spaces and no folder separator is prose ("see the README.md"), not a path.
      if (value.includes(' ') && !/[\\/]/.test(value)) continue;
      const f = target(value);
      if (f) files.add(f);
    }
  }
  return [...files].map((file) => ({ file, lines: [] }));
}

function psWrites(args: readonly string[], ctx: Ctx): ShellWrite[] {
  let raw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.toLowerCase();
    if (PS_PATH_PARAMS.has(a)) {
      raw = args[i + 1];
      break;
    }
    if (PS_VALUE_PARAMS.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith('-') && raw === undefined) raw = args[i];
  }
  const file = raw === undefined ? null : psTarget(raw, ctx);
  return file ? [{ file, lines: [] }] : [];
}

function psTarget(raw: string, ctx: Ctx): string | null {
  const v = /^\$(\w+)$/.exec(raw.trim());
  return target(v ? (ctx.vars.get(v[1]!.toLowerCase()) ?? '$') : lit(raw, ctx));
}

/** Commands passed to a nested shell: `bash -c "..."`, `bash -lc "..."`, `powershell -Command "..."`. */
function nestedCommands(cmd: string, args: readonly string[], ctx: Ctx): string[] {
  if (!NESTED_SHELLS.has(cmd)) return [];
  // PowerShell: -c, -co ... -command. POSIX shells: -c alone or in a cluster of short options (-lc, -ec).
  const flag = cmd.startsWith('p') ? /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i : /^-[a-zA-Z]*c[a-zA-Z]*$/;
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (flag.test(args[i]!)) out.push(lit(args[i + 1]!, ctx));
  }
  return out;
}

/**
 * The folder a `cd` / `pushd` / `Set-Location` moves to: the literal path, or '' when it cannot be
 * read (`cd`, `cd ~`, `cd $DIR`, `cd -`, `popd`). Undefined for any other command.
 */
function cdTarget(cmd: string, args: readonly string[], ctx: Ctx): string | undefined {
  if (cmd === 'popd') return '';
  if (!CD_CMDS.has(cmd)) return undefined;
  let raw: string | undefined;
  for (let i = 0; i < args.length && raw === undefined; i++) {
    const a = args[i]!;
    if (/^-(?:path|literalpath)$/i.test(a)) raw = args[i + 1];
    else if (!a.startsWith('-')) raw = a;
  }
  const to = raw === undefined ? '' : lit(raw, ctx).trim();
  return to === '' || to.includes(REDACTED) || /[$`~%*?{}\u0001\u0002]/.test(to) ? '' : to;
}

/** `to` seen from folder `dir`: absolute paths as they are, relative ones joined ('' = a folder not known). */
function within(dir: string, to: string): string {
  if (dir === '' || isAbsoluteAnywhere(to)) return to;
  return posix.join(dir.replace(/\\/g, '/'), to.replace(/\\/g, '/'));
}

interface ShellRun {
  writes: ShellWrite[];
  /** The folder the command ends in ('' = not known). */
  dir: string;
}

function runShell(command: string, startDir: string, depth: number): ShellRun {
  const { text: noHeredocs, bodies } = extractHeredocs(command);
  const { text, quoted } = maskQuotes(noHeredocs);
  const ctx: Ctx = { quoted, bodies, vars: new Map() };
  for (const m of text.matchAll(new RegExp(`\\$(\\w+)\\s*=\\s*${QUOTE}(\\d+)${QUOTE}`, 'g'))) {
    ctx.vars.set(m[1]!.toLowerCase(), quoted[Number(m[2])] ?? '');
  }
  const out: ShellWrite[] = [];
  let dir = startDir;
  for (const stmt of text.split(/\n|;|&&|\|\||\|/)) {
    const ws = words(stmt);
    const cmd = commandName(ws[0]);
    const args = ws.slice(1);
    const cd = cdTarget(cmd, args, ctx);
    if (cd !== undefined) {
      dir = cd === '' ? '' : within(dir, cd);
      continue;
    }
    const found = [...redirects(stmt, cmd, args, ctx), ...scriptWrites(stmt, cmd, args, ctx)];
    if (cmd === 'tee') found.push(...teeWrites(stmt, args, ctx));
    if (cmd === 'sed' || cmd === 'perl') found.push(...inPlaceWrites(args, ctx));
    if (PS_WRITE_CMDS.has(cmd)) found.push(...psWrites(args, ctx));
    for (const m of stmt.matchAll(PS_FILE_API)) {
      const file = psTarget(m[1]!, ctx);
      if (file) found.push({ file, lines: [] });
    }
    for (const w of found) out.push({ file: within(dir, w.file), lines: w.lines });
    // A nested shell starts in this folder; its own `cd` does not change ours.
    if (depth < MAX_DEPTH) for (const inner of nestedCommands(cmd, args, ctx)) out.push(...runShell(inner, dir, depth + 1).writes);
  }
  return { writes: out, dir };
}

/**
 * Files one shell command writes (see the header for what counts). `cwd`: the folder it runs in,
 * when known; relative targets are then returned absolute.
 */
export function shellWrites(command: string, cwd: string | null = null): ShellWrite[] {
  return runShell(command, cwd ?? '', 0).writes;
}

const FEEDS_SHELL = new RegExp(`(?:^|[|;&(]\\s*)(?:sudo\\s+)?(?:bash|sh|zsh|pwsh|powershell)(?:\\.exe)?\\b[^\\n]*${HEREDOC}\\d+${HEREDOC}|${HEREDOC}\\d+${HEREDOC}[^\\n]*\\|\\s*(?:bash|sh|zsh)\\b`);

/**
 * The command without the text of its heredocs: that text is data (a file's content, a commit
 * message), so `git commit` written into a script or a doc is not a commit. A heredoc fed to a
 * shell (`bash <<EOF`, `cat <<EOF | sh`) runs, so its text stays.
 */
export function withoutHeredocText(command: string): string {
  const { text, bodies } = extractHeredocs(command);
  if (bodies.length === 0) return command;
  return text
    .split('\n')
    .map((line) => line.replace(HEREDOC_IN, (_, n: string) => (FEEDS_SHELL.test(line) ? `\n${bodies[Number(n)] ?? ''}\n` : '')))
    .join('\n');
}

const SHELL_INPUT_TOOLS = new Set(['Bash', 'PowerShell']);

/** The shell command of a call: set by the adapter, or the raw input of a shell tool it did not parse. */
export function commandOf(call: ToolCall): string | null {
  if (call.command !== undefined) return call.command;
  const c = call.input['command'];
  return SHELL_INPUT_TOOLS.has(call.name) && typeof c === 'string' ? c : null;
}

/** One key per file however it is spelled (`/c/p/a.ts` = `C:\p\a.ts`); without case, as on Windows and macOS. */
const fileKey = (p: string): string => pathKey(p).toLowerCase();

/**
 * Files written by the successful shell commands of a task, one entry per file (lines merged).
 * `cwd`: the project folder the agent's shell starts in, when known. A `cd` carries over to the
 * next commands (the shell keeps its folder); a subagent's commands start from `cwd` each time.
 */
export function taskShellWrites(task: Task, cwd: string | null = null): ShellWrite[] {
  const failed = new Set<string>();
  for (const e of task.events) {
    if (e.kind !== 'tool_result') continue;
    for (const r of e.results) if (r.isError || r.rejectedByUser) failed.add(r.toolUseId);
  }
  const start = cwd ?? '';
  let dir = start;
  const byFile = new Map<string, ShellWrite>();
  for (const e of task.events) {
    if (e.kind !== 'assistant') continue;
    for (const call of (e as AssistantEvent).toolCalls) {
      if (failed.has(call.id)) continue;
      const cmd = commandOf(call);
      if (cmd === null) continue;
      const run = runShell(cmd, e.isSidechain ? start : dir, 0);
      if (!e.isSidechain) dir = run.dir;
      for (const w of run.writes) {
        const key = fileKey(w.file);
        const prev = byFile.get(key);
        byFile.set(key, prev ? { file: prev.file, lines: [...prev.lines, ...w.lines] } : w);
      }
    }
  }
  return [...byFile.values()];
}

/**
 * True when `file` is one of `known`, so it is not counted twice. Two absolute paths must be the
 * same file; when one is relative (its folder not known) it matches the end of the other.
 */
export function sameFileAsAny(file: string, known: readonly string[]): boolean {
  const f = fileKey(file);
  const fAbs = isAbsoluteAnywhere(file);
  return known.some((k) => {
    const n = fileKey(k);
    if (n === f) return true;
    const nAbs = isAbsoluteAnywhere(k);
    if (fAbs && nAbs) return false;
    return fAbs ? f.endsWith('/' + n) : n.endsWith('/' + f);
  });
}
