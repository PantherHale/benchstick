import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTempOrDevice, sameFileAsAny, shellWrites, taskShellWrites } from '../../src/tasks/shell-writes.ts';
import { assistant, bash, fail, ok, prompt, rejected, resetClock, task, toolCall, toolResult } from '../helpers/build-session.ts';

const files = (cmd: string): string[] => shellWrites(cmd).map((w) => w.file);

test('heredocs written to a file count, with their lines', () => {
  assert.deepEqual(shellWrites("cat > src/app.ts <<'EOF'\nexport const a = 1;\nexport const b = 2;\nEOF"), [
    { file: 'src/app.ts', lines: ['export const a = 1;', 'export const b = 2;'] },
  ]);
  assert.deepEqual(shellWrites("cd /c/proj && cat >> docs/design/LEDGER.md <<'EOF'\n## Request 3\n\nnotes\nEOF"), [
    { file: '/c/proj/docs/design/LEDGER.md', lines: ['## Request 3', 'notes'] },
  ]);
  assert.deepEqual(files('cat <<EOF > config.yml\na: 1\nEOF'), ['config.yml']);
  assert.deepEqual(files("cat >Server.luau<<'EOF'\nlocal x = 1\nEOF"), ['Server.luau'], 'no spaces around > and <<');
  assert.deepEqual(files('cat <<-EOF > deploy.sh\n\techo hi\n\tEOF'), ['deploy.sh'], '<<- allows an indented end line');
  assert.deepEqual(files('tee -a CHANGELOG.md <<EOF\n- fixed\nEOF'), ['CHANGELOG.md']);
  assert.deepEqual(files('cat > "my docs/notes.md" <<EOF\nx\nEOF'), ['my docs/notes.md'], 'a quoted target');
});

test('echo, printf and tee into a code, docs or config file count', () => {
  assert.deepEqual(shellWrites('printf "._manager/\\n" > .gitignore && git add -A && git commit -q -m "init"'), [
    { file: '.gitignore', lines: ['._manager/'] },
  ]);
  assert.deepEqual(shellWrites("echo 'print(1)' >> tools/run.py"), [{ file: 'tools/run.py', lines: ['print(1)'] }]);
  assert.deepEqual(files('echo "- item" | tee -a TODO.md'), ['TODO.md']);
});

test('in-place edits count the files after the script', () => {
  assert.deepEqual(files("sed -i 's/a/b/g' BUILD_WORKFLOW.md README.md"), ['BUILD_WORKFLOW.md', 'README.md']);
  assert.deepEqual(files("sed -i.bak -e 's/a/b/' -e 's/c/d/' src/a.ts"), ['src/a.ts']);
  assert.deepEqual(files("perl -pi -e 's/x/y/' src/a.ts"), ['src/a.ts']);
  assert.deepEqual(files("sed -n '1,20p' src/a.ts"), [], 'not in place: prints only');
});

test('Python and Node scripts that write files count the files they name', () => {
  const py = "cd /c/proj && python - <<'EOF'\np='api/base.py'; s=open(p,encoding='utf-8').read()\ns=s.replace('a','b')\nopen(p,'w',encoding='utf-8').write(s)\nEOF";
  assert.deepEqual(files(py), ['/c/proj/api/base.py'], 'after cd, the path is read from that folder');
  assert.deepEqual(files("python3 -c \"import pathlib; pathlib.Path('src/x.py').write_text('1')\""), ['src/x.py']);
  assert.deepEqual(files("node -e 'const fs=require(\"fs\"); fs.writeFileSync(\"src/x.js\", \"1\")'"), ['src/x.js']);
  assert.deepEqual(files("python - <<'EOF'\nprint(open('README.md').read())\nEOF"), [], 'a script that only reads');
  assert.deepEqual(files("python - <<'EOF'\nopen('out.md','w').write('see the README.md')\nEOF"), ['out.md'], 'prose with spaces is not a path');
});

test('PowerShell writes count with a literal path or a variable holding one', () => {
  const ps = "$p = 'C:\\Users\\dev\\app\\main.ts'\n@'\nconst a = 1;\n'@ | Set-Content -Path $p -Encoding utf8";
  assert.deepEqual(files(ps), ['C:\\Users\\dev\\app\\main.ts']);
  assert.deepEqual(files("Set-Content 'notes.md' 'hello'"), ['notes.md']);
  assert.deepEqual(files("'x' | Out-File -FilePath report.md"), ['report.md']);
  assert.deepEqual(files("[IO.File]::WriteAllText('src/b.ts', $text)"), ['src/b.ts']);
  assert.deepEqual(files('Set-Content -Path (Join-Path $root $f) -Value $v'), [], 'a computed path is not guessed');
  assert.deepEqual(files('powershell -Command "Set-Content -Path notes.md -Value hi"'), ['notes.md'], 'nested shell');
  assert.deepEqual(files("bash -c \"cat > a.sh <<'EOF'\necho hi\nEOF\""), ['a.sh']);
});

test('output of other programs, temp files, devices, variables and non-code files do not count', () => {
  for (const cmd of [
    'npm test > test-output.txt 2>&1',
    'git diff > changes.diff',
    'node build.js > dist/bundle.js',
    'grep -r "x" src > matches.log',
    'echo hi > out.txt',
    "cat > /tmp/x.ts <<'EOF'\na\nEOF",
    "cat > \"C:/Users/me/AppData/Local/Temp/claude/s/scratchpad/x.py\" <<'EOF'\na\nEOF",
    'ls > /dev/null 2>&1; echo done >&2',
    'dir > NUL',
    'echo "$OUT" > "$FILE"',
    'cat > src/*.ts',
    'cat src/a.ts',
    "node -e 'const f = (a) => a > 1 ? 2 : 3; console.log(f(2))'",
    'if [ $a -gt 1 ]; then echo big; fi',
  ]) {
    assert.deepEqual(files(cmd), [], cmd);
  }
});

test('a commit message written with a heredoc is not a file write', () => {
  const cmd = "git add -A && git commit -m \"$(cat <<'EOF'\nfix: thing > other\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\n)\"";
  assert.deepEqual(files(cmd), []);
});

test('"<<" that is not a heredoc does not swallow the rest of the command', () => {
  const cmd = 'g++ -o a a.cpp && echo "int main(){ std::cout << 1; }" > main.cpp\ncat > b.ts <<EOF\nlet b = 1\nEOF';
  assert.deepEqual(files(cmd), ['main.cpp', 'b.ts']);
});

test('a task counts successful shell writes once per file; failed and rejected calls write nothing', () => {
  resetClock();
  const t = task([
    prompt('add the server script'),
    assistant({ toolCalls: [bash('b1', "cat > src/Server.luau <<'EOF'\nlocal a = 1\nEOF"), bash('b2', "cat >> src/Server.luau <<'EOF'\nlocal b = 2\nEOF")] }),
    toolResult([ok('b1'), ok('b2')]),
    assistant({ toolCalls: [bash('b3', "cat > src/Broken.luau <<'EOF'\nx\nEOF"), bash('b4', "cat > src/Rejected.luau <<'EOF'\nx\nEOF")] }),
    toolResult([fail('b3'), rejected('b4')]),
    // Claude Code's PowerShell tool: the command is only in the call's input.
    assistant({ toolCalls: [toolCall('PowerShell', { command: "Set-Content -Path 'docs/notes.md' -Value 'x'" }, { id: 'p1' })] }),
    toolResult(ok('p1')),
  ]);
  assert.deepEqual(taskShellWrites(t), [
    { file: 'src/Server.luau', lines: ['local a = 1', 'local b = 2'] },
    { file: 'docs/notes.md', lines: [] },
  ]);
});

test('a relative path is the same file as an absolute one that ends with it', () => {
  assert.equal(sameFileAsAny('src/a.ts', ['/home/dev/app/src/a.ts']), true);
  assert.equal(sameFileAsAny('src\\a.ts', ['C:\\dev\\app\\src\\a.ts']), true);
  assert.equal(sameFileAsAny('a.ts', ['/x/ba.ts']), false);
});

test('one file however the shell spells it: Git Bash /c/..., WSL /mnt/c/..., other case', () => {
  assert.equal(sameFileAsAny('/c/p/src/a.ts', ['C:\\p\\src\\a.ts']), true);
  assert.equal(sameFileAsAny('/mnt/c/p/src/a.ts', ['c:\\P\\src\\a.ts']), true);
  assert.equal(sameFileAsAny('C:/p/src/../src/a.ts', ['C:\\p\\src\\a.ts']), true);
  // Two absolute paths must be the same file; a relative one (folder unknown) may match the end.
  assert.equal(sameFileAsAny('C:/p/README.md', ['C:\\p\\docs\\README.md']), false);
  assert.equal(sameFileAsAny('C:/p/docs/README.md', ['docs/README.md']), true, 'a relative tool path (Codex)');
});

test('comments are not code: an apostrophe in a # comment does not hide the writes after it', () => {
  assert.deepEqual(files("# don't touch the tests\ncat > a.ts <<EOF\nx\nEOF\n# it's done\necho y > b.ts"), ['a.ts', 'b.ts']);
  assert.deepEqual(files("echo x > a.ts # writes a's file"), ['a.ts']);
  assert.deepEqual(files("echo 'a #not a comment' > c.ts"), ['c.ts'], '# inside quotes stays');
});

test('scripts: files only imported or read do not count as written', () => {
  assert.deepEqual(files("node - <<'EOF'\nimport x from './helper.mjs';\nimport fs from 'fs';\nfs.writeFileSync('out.md', x)\nEOF"), ['out.md']);
  assert.deepEqual(files("node -e \"require('./lib.js'); require('fs').writeFileSync('o.md', '1')\""), ['o.md']);
  assert.deepEqual(files("node -e \"const fs=require('fs'); const p=JSON.parse(fs.readFileSync('package.json','utf8')); fs.writeFileSync('out.json', '1')\""), ['out.json']);
  const py = "python - <<'EOF'\nimport json\ncfg = json.load(open('config.json'))\nsrc = open('src/a.py', encoding='utf-8').read()\nopen('src/b.py', 'w').write(src)\nEOF";
  assert.deepEqual(files(py), ['src/b.py']);
  // Read-modify-write still counts: the file is named outside the read call too.
  assert.deepEqual(files("node -e \"const fs=require('fs'); const p='src/a.ts'; fs.writeFileSync(p, fs.readFileSync(p,'utf8').replace('a','b'))\""), ['src/a.ts']);
  assert.deepEqual(files("python - <<'EOF'\nfrom pathlib import Path\nt = Path('notes.md').read_text()\nPath('src/c.py').write_text(t)\nEOF"), ['src/c.py']);
});

test('a cd moves the folder later paths are read from, within a command and across the task', () => {
  assert.deepEqual(files("cd src && sed -i 's/a/b/' parser.ts"), ['src/parser.ts']);
  assert.deepEqual(shellWrites("sed -i 's/a/b/' README.md", 'C:\\p').map((w) => w.file), ['C:/p/README.md']);
  assert.deepEqual(files("cd ~/game && cat > src/a.luau <<'EOF'\nx\nEOF"), ['src/a.luau'], 'cd ~ is not read: kept relative');
  assert.deepEqual(files("bash -c 'cd sub && echo x > a.ts' && echo y > b.ts"), ['sub/a.ts', 'b.ts'], "a nested shell's cd stays inside it");

  resetClock();
  const t = task([
    prompt('update the web app'),
    assistant({ toolCalls: [bash('c1', 'cd packages/web')] }),
    toolResult(ok('c1')),
    assistant({ toolCalls: [bash('c2', "sed -i 's/a/b/' src/a.ts")] }),
    toolResult(ok('c2')),
    assistant({ toolCalls: [bash('c3', "sed -i 's/a/b/' src/x.ts")], sidechain: true }),
    toolResult(ok('c3')),
  ]);
  assert.deepEqual(taskShellWrites(t, 'C:\\p').map((w) => w.file), ['C:/p/packages/web/src/a.ts', 'C:/p/src/x.ts'], "a subagent's shell starts in the project folder");
  assert.deepEqual(taskShellWrites(t).map((w) => w.file), ['packages/web/src/a.ts', 'src/x.ts']);
});

test('more ways agents write: no space before >, shell keywords, bash -lc, PowerShell strings, uv run and npx', () => {
  assert.deepEqual(files('echo hi>a.ts'), ['a.ts']);
  assert.deepEqual(files('echo "hi">b.ts'), ['b.ts']);
  assert.deepEqual(files('if true; then echo x > c.ts; else echo y > d.ts; fi'), ['c.ts', 'd.ts']);
  assert.deepEqual(files('for f in a; do echo x >> e.md; done'), ['e.md']);
  assert.deepEqual(files("bash -lc \"echo x > f.ts\""), ['f.ts']);
  assert.deepEqual(shellWrites('"const a = 1" > g.ts'), [{ file: 'g.ts', lines: ['const a = 1'] }], 'PowerShell: a bare string is output');
  assert.deepEqual(files("Write-Output 'x' > h.md"), ['h.md']);
  assert.deepEqual(files("Set-Content -ErrorAction Stop i.ts 'x'"), ['i.ts']);
  assert.deepEqual(files("uv run python -c \"open('j.py','w').write('1')\""), ['j.py']);
  assert.deepEqual(files("npx tsx -e \"require('fs').writeFileSync('k.ts','1')\""), ['k.ts']);
  // Still not writes: stderr, arrows, numbers.
  assert.deepEqual(files('echo x 2>err.ts'), []);
  assert.deepEqual(files('cmd 2>err.ts'), []);
});

test('temp folders are the system ones, not a temp/ folder inside the code', () => {
  for (const p of ['/tmp/a.ts', 'C:/tmp/a.ts', 'C:\\Temp\\a.ts', '/c/Temp/a.ts', 'tmp/a.ts', './tmp/a.ts', 'C:/Users/me/AppData/Local/Temp/a.ts', '/var/folders/x/a.ts', 'NUL']) {
    assert.equal(isTempOrDevice(p), true, p);
  }
  for (const p of ['src/temp/a.ts', 'C:/Users/me/app/src/tmp-utils/a.ts', 'template/a.ts', '/home/me/temperature/a.py']) {
    assert.equal(isTempOrDevice(p), false, p);
  }
});

test('perf: a huge command with many quotes and "<<" stays fast', () => {
  const big = `${"echo 'a' \"b.ts ".repeat(20_000)}\n${'x << y\n'.repeat(2_000)}python - <<'EOF'\n${"open('f','w') '".repeat(5_000)}\nEOF`;
  const t0 = Date.now();
  shellWrites(big);
  assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0} ms`);
});

test('perf: many unclosed "<<" or here-string openers do not rescan to the end each time', () => {
  const shifts = 'x = 1 << N\n'.repeat(30_000);
  const openers = '$a = @"\n'.repeat(30_000);
  const t0 = Date.now();
  shellWrites(shifts);
  shellWrites(openers);
  assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0} ms`);
});
