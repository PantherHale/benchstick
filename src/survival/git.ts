/**
 * A minimal, read-only git object reader in pure TypeScript.
 *
 * Why not run `git`? Scan promises no network, and the runtime offline guard
 * blocks every subprocess (a subprocess could reach the network and would
 * escape every in-process check). Reading `.git` directly keeps that promise
 * with no exception: this file uses only node:fs, node:path and node:zlib.
 *
 * Supported:
 *  - repository discovery from any path inside the work tree, including
 *    `.git` files (worktrees, submodules) and `commondir`
 *  - refs: HEAD (symbolic or detached), loose refs, packed-refs
 *  - objects: loose objects, pack files (idx v1 and v2, 64-bit offsets),
 *    OFS_DELTA and REF_DELTA chains, objects/info/alternates
 *  - commits (tree, parents, committer/author time), trees, blobs
 *
 * Not supported (fails with GitReadError, never guesses):
 *  - SHA-256 repositories (extensions.objectformat = sha256)
 *  - reftable ref storage (extensions.refstorage = reftable)
 *  - promisor/partial clones where an object is missing locally
 *  - pack .rev / multi-pack-index are not needed and are ignored
 *
 * Every read is bounded by the size of the object being read; pack files are
 * read with positioned reads, never loaded whole.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inflateSync } from 'node:zlib';

export class GitReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitReadError';
  }
}

export type ObjectType = 'commit' | 'tree' | 'blob' | 'tag';

export interface GitObject {
  type: ObjectType;
  data: Buffer;
}

export interface Commit {
  sha: string;
  tree: string;
  parents: string[];
  /** Committer time, seconds since epoch. */
  committerTime: number;
  authorTime: number;
}

export interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
  isTree: boolean;
}

const TYPE_BY_NUM: Record<number, ObjectType> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };
const OFS_DELTA = 6;
const REF_DELTA = 7;
const SHA_RE = /^[0-9a-f]{40}$/;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Apply a git delta to `base`. */
export function applyDelta(base: Buffer, delta: Buffer): Buffer {
  let p = 0;
  const readSize = (): number => {
    let result = 0;
    let mult = 1;
    let c: number;
    do {
      if (p >= delta.length) throw new GitReadError('truncated delta header');
      c = delta[p++]!;
      result += (c & 0x7f) * mult;
      mult *= 128;
    } while (c & 0x80);
    return result;
  };
  const baseSize = readSize();
  if (baseSize !== base.length) throw new GitReadError(`delta base size mismatch (${baseSize} != ${base.length})`);
  const resultSize = readSize();
  const out = Buffer.allocUnsafe(resultSize);
  let o = 0;
  while (p < delta.length) {
    const c = delta[p++]!;
    if (c & 0x80) {
      let off = 0;
      let size = 0;
      if (c & 0x01) off += delta[p++]!;
      if (c & 0x02) off += delta[p++]! * 0x100;
      if (c & 0x04) off += delta[p++]! * 0x10000;
      if (c & 0x08) off += delta[p++]! * 0x1000000;
      if (c & 0x10) size += delta[p++]!;
      if (c & 0x20) size += delta[p++]! * 0x100;
      if (c & 0x40) size += delta[p++]! * 0x10000;
      if (size === 0) size = 0x10000;
      if (off + size > base.length || o + size > resultSize) throw new GitReadError('delta copy out of range');
      base.copy(out, o, off, off + size);
      o += size;
    } else if (c !== 0) {
      if (p + c > delta.length || o + c > resultSize) throw new GitReadError('delta insert out of range');
      delta.copy(out, o, p, p + c);
      o += c;
      p += c;
    } else {
      throw new GitReadError('delta opcode 0 is reserved');
    }
  }
  if (o !== resultSize) throw new GitReadError(`delta result size mismatch (${o} != ${resultSize})`);
  return out;
}

class PackFile {
  private fd: number | null = null;
  private readonly fanout: Uint32Array;
  private readonly shas: Buffer;
  private readonly offsets: number[];
  /** All object offsets ascending, plus the end-of-data offset, to bound each entry. */
  private readonly sortedOffsets: number[];
  private readonly count: number;
  readonly idxPath: string;
  readonly packPath: string;

  constructor(idxPath: string, packPath: string) {
    this.idxPath = idxPath;
    this.packPath = packPath;
    const idx = readFileSync(idxPath);
    this.fanout = new Uint32Array(256);
    let shaStart: number;
    let shaStride: number;
    if (idx.readUInt32BE(0) === 0xff744f63) {
      const version = idx.readUInt32BE(4);
      if (version !== 2) throw new GitReadError(`unsupported pack index version ${version} in ${idxPath}`);
      for (let i = 0; i < 256; i++) this.fanout[i] = idx.readUInt32BE(8 + i * 4);
      this.count = this.fanout[255]!;
      shaStart = 8 + 1024;
      shaStride = 20;
      this.shas = Buffer.from(idx.subarray(shaStart, shaStart + this.count * 20));
      const offStart = shaStart + this.count * 20 + this.count * 4;
      const largeStart = offStart + this.count * 4;
      this.offsets = new Array<number>(this.count);
      for (let i = 0; i < this.count; i++) {
        const v = idx.readUInt32BE(offStart + i * 4);
        if (v & 0x80000000) {
          const li = v & 0x7fffffff;
          const big = idx.readBigUInt64BE(largeStart + li * 8);
          this.offsets[i] = Number(big);
        } else {
          this.offsets[i] = v;
        }
      }
    } else {
      // v1: fanout, then N * (4-byte offset, 20-byte sha)
      for (let i = 0; i < 256; i++) this.fanout[i] = idx.readUInt32BE(i * 4);
      this.count = this.fanout[255]!;
      shaStart = 1024;
      shaStride = 24;
      this.shas = Buffer.allocUnsafe(this.count * 20);
      this.offsets = new Array<number>(this.count);
      for (let i = 0; i < this.count; i++) {
        const base = shaStart + i * shaStride;
        this.offsets[i] = idx.readUInt32BE(base);
        idx.copy(this.shas, i * 20, base + 4, base + 24);
      }
    }
    const packSize = statSync(packPath).size;
    this.sortedOffsets = [...this.offsets].sort((a, b) => a - b);
    this.sortedOffsets.push(packSize - 20);
  }

  /** Index of `sha` in this pack, or -1. */
  find(sha: Buffer): number {
    const first = sha[0]!;
    let lo = first === 0 ? 0 : this.fanout[first - 1]!;
    let hi = this.fanout[first]! - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cmp = this.shas.compare(sha, 0, 20, mid * 20, mid * 20 + 20);
      if (cmp === 0) return mid;
      if (cmp > 0) hi = mid - 1;
      else lo = mid + 1;
    }
    return -1;
  }

  has(sha: Buffer): boolean {
    return this.find(sha) !== -1;
  }

  offsetOf(sha: Buffer): number | null {
    const i = this.find(sha);
    return i === -1 ? null : this.offsets[i]!;
  }

  private read(position: number, length: number): Buffer {
    if (this.fd === null) this.fd = openSync(this.packPath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let done = 0;
    while (done < length) {
      const n = readSync(this.fd, buf, done, length - done, position + done);
      if (n === 0) break;
      done += n;
    }
    return done === length ? buf : buf.subarray(0, done);
  }

  private endOf(offset: number): number {
    // binary search the first sorted offset > offset
    const s = this.sortedOffsets;
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]! > offset) hi = mid;
      else lo = mid + 1;
    }
    return s[lo]!;
  }

  /**
   * Raw entry at `offset`: its type number, and either the inflated data
   * (base types) or the delta plus how to find its base.
   */
  entryAt(offset: number): { typeNum: number; data: Buffer; baseOffset?: number; baseSha?: string } {
    const end = this.endOf(offset);
    if (end <= offset) throw new GitReadError(`bad pack offset ${offset} in ${this.packPath}`);
    const raw = this.read(offset, end - offset);
    let p = 0;
    let c = raw[p++]!;
    const typeNum = (c >> 4) & 7;
    let size = c & 0x0f;
    let mult = 16;
    while (c & 0x80) {
      c = raw[p++]!;
      size += (c & 0x7f) * mult;
      mult *= 128;
    }
    let baseOffset: number | undefined;
    let baseSha: string | undefined;
    if (typeNum === OFS_DELTA) {
      c = raw[p++]!;
      let rel = c & 0x7f;
      while (c & 0x80) {
        c = raw[p++]!;
        rel = (rel + 1) * 128 + (c & 0x7f);
      }
      baseOffset = offset - rel;
    } else if (typeNum === REF_DELTA) {
      baseSha = raw.subarray(p, p + 20).toString('hex');
      p += 20;
    }
    let data: Buffer;
    try {
      data = inflateSync(raw.subarray(p));
    } catch (err) {
      throw new GitReadError(`cannot inflate pack entry at ${offset} in ${this.packPath}: ${(err as Error).message}`);
    }
    if (data.length !== size) throw new GitReadError(`pack entry size mismatch at ${offset} in ${this.packPath}`);
    return { typeNum, data, ...(baseOffset !== undefined && { baseOffset }), ...(baseSha !== undefined && { baseSha }) };
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}

/** Small LRU cache of decoded objects (delta bases are reused a lot). */
class Lru<V> {
  private readonly map = new Map<string, V>();
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  get(k: string): V | undefined {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: string, v: V): void {
    this.map.delete(k);
    this.map.set(k, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
}

/** Locate `.git` for a path inside a work tree. Returns null when the path is not in a repository. */
export function findRepository(startPath: string): { workTree: string; gitDir: string } | null {
  let dir = resolve(startPath);
  if (!isDir(dir)) dir = dirname(dir);
  // Walk up even through missing directories (a file may have been deleted since).
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  for (;;) {
    const dotGit = join(dir, '.git');
    if (isDir(dotGit) && existsSync(join(dotGit, 'HEAD'))) return { workTree: dir, gitDir: dotGit };
    if (isFile(dotGit)) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (m) {
        const gd = isAbsolute(m[1]!) ? m[1]! : resolve(dir, m[1]!);
        if (existsSync(join(gd, 'HEAD'))) return { workTree: dir, gitDir: gd };
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export class GitRepo {
  readonly workTree: string;
  readonly gitDir: string;
  /** Shared dir for objects/refs (differs from gitDir in linked worktrees). */
  readonly commonDir: string;
  private readonly objectDirs: string[];
  private packs: PackFile[] | null = null;
  private readonly cache = new Lru<GitObject>(512);
  private packedRefs: Map<string, string> | null = null;

  private constructor(workTree: string, gitDir: string) {
    this.workTree = workTree;
    this.gitDir = gitDir;
    const cd = join(gitDir, 'commondir');
    this.commonDir = isFile(cd) ? resolve(gitDir, readFileSync(cd, 'utf8').trim()) : gitDir;
    this.checkFormat();
    this.objectDirs = [join(this.commonDir, 'objects')];
    const alt = join(this.commonDir, 'objects', 'info', 'alternates');
    if (isFile(alt)) {
      for (const line of readFileSync(alt, 'utf8').split('\n')) {
        const t = line.trim();
        if (t && !t.startsWith('#')) this.objectDirs.push(isAbsolute(t) ? t : resolve(this.commonDir, 'objects', t));
      }
    }
  }

  /** Open the repository containing `path`, or null if there is none. */
  static open(path: string): GitRepo | null {
    const found = findRepository(path);
    return found ? new GitRepo(found.workTree, found.gitDir) : null;
  }

  private checkFormat(): void {
    const cfg = join(this.commonDir, 'config');
    if (!isFile(cfg)) return;
    const text = readFileSync(cfg, 'utf8');
    if (/^\s*objectformat\s*=\s*sha256\s*$/im.test(text)) {
      throw new GitReadError(`${this.workTree}: SHA-256 repositories are not supported yet`);
    }
    if (/^\s*refstorage\s*=\s*reftable\s*$/im.test(text)) {
      throw new GitReadError(`${this.workTree}: reftable ref storage is not supported yet`);
    }
  }

  private loadPacks(): PackFile[] {
    if (this.packs) return this.packs;
    const packs: PackFile[] = [];
    for (const od of this.objectDirs) {
      const pd = join(od, 'pack');
      if (!isDir(pd)) continue;
      for (const name of readdirSync(pd).sort()) {
        if (!name.endsWith('.idx')) continue;
        const pack = join(pd, name.slice(0, -4) + '.pack');
        if (isFile(pack)) packs.push(new PackFile(join(pd, name), pack));
      }
    }
    this.packs = packs;
    return packs;
  }

  close(): void {
    for (const p of this.packs ?? []) p.close();
    this.packs = null;
  }

  // ------------------------------------------------------------------ refs

  private readPackedRefs(): Map<string, string> {
    if (this.packedRefs) return this.packedRefs;
    const m = new Map<string, string>();
    const f = join(this.commonDir, 'packed-refs');
    if (isFile(f)) {
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        const mm = /^([0-9a-f]{40}) (\S+)$/.exec(line.trim());
        if (mm) m.set(mm[2]!, mm[1]!);
      }
    }
    this.packedRefs = m;
    return m;
  }

  /** Resolve a full ref name ("HEAD", "refs/heads/main") to a sha, following symbolic refs. */
  resolveRef(name: string, depth = 0): string | null {
    if (depth > 10) throw new GitReadError(`symbolic ref loop at ${name}`);
    if (SHA_RE.test(name)) return name;
    const perWorktree = name === 'HEAD' || name.startsWith('refs/bisect/') || name.startsWith('refs/worktree/');
    const file = join(perWorktree ? this.gitDir : this.commonDir, name);
    if (isFile(file)) {
      const text = readFileSync(file, 'utf8').trim();
      const sym = /^ref:\s*(\S+)$/.exec(text);
      if (sym) return this.resolveRef(sym[1]!, depth + 1);
      return SHA_RE.test(text) ? text : null;
    }
    return this.readPackedRefs().get(name) ?? null;
  }

  /** Target of a symbolic ref ("HEAD" -> "refs/heads/main"), or null. */
  symbolicTarget(name: string): string | null {
    const file = join(name === 'HEAD' ? this.gitDir : this.commonDir, name);
    if (!isFile(file)) return null;
    const m = /^ref:\s*(\S+)$/.exec(readFileSync(file, 'utf8').trim());
    return m ? m[1]! : null;
  }

  /**
   * The branch that represents "what you kept": origin's default branch
   * (as last fetched), else local main/master/trunk/develop, else HEAD.
   */
  trunkRef(): { ref: string; sha: string } | null {
    const candidates: string[] = [];
    const originHead = this.symbolicTarget('refs/remotes/origin/HEAD');
    if (originHead) candidates.push(originHead);
    candidates.push(
      'refs/remotes/origin/main',
      'refs/remotes/origin/master',
      'refs/heads/main',
      'refs/heads/master',
      'refs/heads/trunk',
      'refs/heads/develop',
      'HEAD',
    );
    for (const ref of candidates) {
      const sha = this.resolveRef(ref);
      if (sha) return { ref, sha };
    }
    return null;
  }

  // --------------------------------------------------------------- objects

  private readLoose(sha: string): GitObject | null {
    for (const od of this.objectDirs) {
      const p = join(od, sha.slice(0, 2), sha.slice(2));
      if (!isFile(p)) continue;
      let raw: Buffer;
      try {
        raw = inflateSync(readFileSync(p));
      } catch (err) {
        throw new GitReadError(`cannot inflate loose object ${sha}: ${(err as Error).message}`);
      }
      const nul = raw.indexOf(0);
      const header = raw.subarray(0, nul).toString('latin1');
      const [type, size] = header.split(' ');
      if (!type || !['commit', 'tree', 'blob', 'tag'].includes(type)) throw new GitReadError(`bad loose object header ${header}`);
      const data = raw.subarray(nul + 1);
      if (Number(size) !== data.length) throw new GitReadError(`loose object ${sha} size mismatch`);
      return { type: type as ObjectType, data };
    }
    return null;
  }

  private readPacked(pack: PackFile, offset: number, depth = 0): GitObject {
    if (depth > 1000) throw new GitReadError('delta chain too deep');
    const key = `${pack.packPath}@${offset}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const e = pack.entryAt(offset);
    let obj: GitObject;
    if (e.typeNum === OFS_DELTA) {
      const base = this.readPacked(pack, e.baseOffset!, depth + 1);
      obj = { type: base.type, data: applyDelta(base.data, e.data) };
    } else if (e.typeNum === REF_DELTA) {
      const base = this.readObject(e.baseSha!, depth + 1);
      obj = { type: base.type, data: applyDelta(base.data, e.data) };
    } else {
      const type = TYPE_BY_NUM[e.typeNum];
      if (!type) throw new GitReadError(`unknown pack object type ${e.typeNum}`);
      obj = { type, data: e.data };
    }
    this.cache.set(key, obj);
    return obj;
  }

  /** Read any object by sha. Throws GitReadError when it is missing. */
  readObject(sha: string, depth = 0): GitObject {
    if (!SHA_RE.test(sha)) throw new GitReadError(`not a sha: ${sha}`);
    const hit = this.cache.get(sha);
    if (hit) return hit;
    const bin = Buffer.from(sha, 'hex');
    for (const pack of this.loadPacks()) {
      const off = pack.offsetOf(bin);
      if (off !== null) {
        const obj = this.readPacked(pack, off, depth);
        this.cache.set(sha, obj);
        return obj;
      }
    }
    const loose = this.readLoose(sha);
    if (loose) {
      this.cache.set(sha, loose);
      return loose;
    }
    // A pack may have been added since we listed them (git gc ran meanwhile).
    if (this.packs !== null) {
      this.close();
      for (const pack of this.loadPacks()) {
        const off = pack.offsetOf(bin);
        if (off !== null) return this.readPacked(pack, off, depth);
      }
    }
    throw new GitReadError(`object ${sha} not found (shallow or partial clone?)`);
  }

  hasObject(sha: string): boolean {
    try {
      this.readObject(sha);
      return true;
    } catch {
      return false;
    }
  }

  readCommit(sha: string): Commit {
    let obj = this.readObject(sha);
    // Peel annotated tags.
    for (let i = 0; obj.type === 'tag' && i < 10; i++) {
      const m = /^object ([0-9a-f]{40})$/m.exec(obj.data.toString('utf8'));
      if (!m) break;
      sha = m[1]!;
      obj = this.readObject(sha);
    }
    if (obj.type !== 'commit') throw new GitReadError(`${sha} is a ${obj.type}, not a commit`);
    const text = obj.data.toString('utf8');
    const headerEnd = text.indexOf('\n\n');
    const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
    let tree = '';
    const parents: string[] = [];
    let committerTime = 0;
    let authorTime = 0;
    for (const line of header.split('\n')) {
      if (line.startsWith('tree ')) tree = line.slice(5).trim();
      else if (line.startsWith('parent ')) parents.push(line.slice(7).trim());
      else if (line.startsWith('committer ')) committerTime = parseSignatureTime(line);
      else if (line.startsWith('author ')) authorTime = parseSignatureTime(line);
    }
    if (!SHA_RE.test(tree)) throw new GitReadError(`commit ${sha} has no tree`);
    return { sha, tree, parents, committerTime, authorTime };
  }

  readTree(sha: string): TreeEntry[] {
    const obj = this.readObject(sha);
    if (obj.type !== 'tree') throw new GitReadError(`${sha} is a ${obj.type}, not a tree`);
    const d = obj.data;
    const out: TreeEntry[] = [];
    let p = 0;
    while (p < d.length) {
      const sp = d.indexOf(0x20, p);
      const nul = d.indexOf(0, sp);
      if (sp === -1 || nul === -1 || nul + 21 > d.length) throw new GitReadError(`corrupt tree ${sha}`);
      const mode = d.subarray(p, sp).toString('latin1');
      const name = d.subarray(sp + 1, nul).toString('utf8');
      const entrySha = d.subarray(nul + 1, nul + 21).toString('hex');
      out.push({ mode, name, sha: entrySha, isTree: mode === '40000' || mode === '040000' });
      p = nul + 21;
    }
    return out;
  }

  /** Blob sha at a repo-relative path ("src/a.ts") in a commit, or null when absent. */
  blobShaAt(commitSha: string, relPath: string): string | null {
    const commit = this.readCommit(commitSha);
    return this.blobShaInTree(commit.tree, relPath);
  }

  blobShaInTree(treeSha: string, relPath: string): string | null {
    const parts = relPath.split('/').filter((p) => p !== '' && p !== '.');
    let tree = treeSha;
    for (let i = 0; i < parts.length; i++) {
      const entry = this.readTree(tree).find((e) => e.name === parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry.isTree || entry.mode === '160000' ? null : entry.sha;
      if (!entry.isTree) return null;
      tree = entry.sha;
    }
    return null;
  }

  readBlob(sha: string): Buffer {
    const obj = this.readObject(sha);
    if (obj.type !== 'blob') throw new GitReadError(`${sha} is a ${obj.type}, not a blob`);
    return obj.data;
  }

  /**
   * First-parent history from `headSha`, newest first. Stops at `limit`
   * commits, at a missing parent (shallow clone), or at a commit older than
   * `stopBefore` (seconds) by more than a day of clock skew.
   */
  firstParentHistory(headSha: string, opts: { limit?: number; stopBefore?: number } = {}): Commit[] {
    const limit = opts.limit ?? 200_000;
    const out: Commit[] = [];
    let sha: string | undefined = headSha;
    const seen = new Set<string>();
    while (sha && out.length < limit && !seen.has(sha)) {
      seen.add(sha);
      let c: Commit;
      try {
        c = this.readCommit(sha);
      } catch (err) {
        if (out.length > 0 && err instanceof GitReadError) break; // shallow boundary
        throw err;
      }
      out.push(c);
      if (opts.stopBefore !== undefined && c.committerTime < opts.stopBefore - 86_400) break;
      sha = c.parents[0];
    }
    return out;
  }
}

function parseSignatureTime(line: string): number {
  const m = /> (\d+) [+-]\d{4}\s*$/.exec(line);
  return m ? Number(m[1]) : 0;
}

/** Path of `file` relative to the work tree, with forward slashes, or null when outside it. */
export function repoRelative(workTree: string, file: string): string | null {
  const rel = relative(resolve(workTree), resolve(workTree, file));
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}
