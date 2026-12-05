/**
 * Minimal unified-diff reader for the patches replay stores
 * (`git diff --cached --binary --no-renames`). Pure.
 *
 * Gives, per file: its path, whether it was added / deleted / modified /
 * binary, and the lines added. Enough for rule checks (banned patterns,
 * attribution) and for showing judges a patch.
 */

export interface PatchFile {
  path: string;
  status: 'added' | 'deleted' | 'modified';
  binary: boolean;
  added: string[];
  removed: string[];
}

function unquote(p: string): string {
  if (p.startsWith('"') && p.endsWith('"')) {
    // git quotes paths with special characters, using C-style escapes.
    return p
      .slice(1, -1)
      .replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
      .replace(/\\(.)/g, (_, c: string) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\' })[c] ?? c);
  }
  return p;
}

function stripPrefix(p: string): string {
  const u = unquote(p.trim());
  return u.replace(/^[ab]\//, '');
}

export function parsePatch(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git (\S+|"[^"]*") (\S+|"[^"]*")$/.exec(line);
      const path = m ? stripPrefix(m[2] as string) : line.slice(11);
      cur = { path, status: 'modified', binary: false, added: [], removed: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) cur.status = 'added';
      else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
      else if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) cur.binary = true;
      else if (line.startsWith('+++ ')) {
        const p = line.slice(4);
        if (p !== '/dev/null') cur.path = stripPrefix(p);
      } else if (line.startsWith('@@')) inHunk = true;
      continue;
    }
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
    else if (line.startsWith('GIT binary patch')) {
      cur.binary = true;
      inHunk = false;
    }
  }
  return files;
}

/** All added lines, with the file they belong to. */
export function addedLines(files: readonly PatchFile[]): Array<{ file: string; line: string }> {
  const out: Array<{ file: string; line: string }> = [];
  for (const f of files) for (const l of f.added) out.push({ file: f.path, line: l });
  return out;
}
