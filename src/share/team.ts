/**
 * Team mode (P8): share results inside a team WITHOUT sharing code or prompts.
 *
 * Each person exports a "team bundle" (one JSON file) and passes it around
 * however the team likes (chat, a shared drive, a repo). `benchstick team merge`
 * combines bundles into one team view. Nothing is uploaded by Benchstick.
 *
 * A bundle holds only:
 *  - `scan`: anonymous aggregate rows (src/share/anonymous.ts),
 *  - `cards`: SHAREABLE Task Cards v1 (spec/task-card-v1.schema.json forbids
 *    request text, follow-ups, file names, commits, commands, rule details),
 *  - a member alias the person picks, an optional team project label, the
 *    export day, and the producer version.
 * Every bundle is checked on export AND on merge (a bundle from someone else
 * is untrusted input: unknown fields are rejected, not ignored).
 *
 * Merged numbers:
 *  - scan rows with the same tool/model/type/band/stack are pooled (task
 *    counts add; rates are task-weighted; the cost is a task-weighted mean of
 *    medians, labelled "approx."). Still observational.
 *  - replay results: pairwise comparisons from cards (same task, same run
 *    index, two setups of the same level), Bradley-Terry with a cluster
 *    bootstrap over cards. Fewer than 5 cards behind a level: no ranking.
 *
 * Pure and offline (no fs here; the command does the file I/O).
 */
import { BRAND } from '../brand.ts';
import { bootstrapBT, pairKey, type Comparison } from '../stats/bradley-terry.ts';
import { validateTaskCard } from '../spec/card.ts';
import { assertAnonymousRow, NotAnonymousError, type AnonRow } from './anonymous.ts';

export const TEAM_BUNDLE_KIND = `${BRAND.slug}-team-bundle`;
export const TEAM_BUNDLE_VERSION = 1;
export const MIN_TEAM_RANK_CARDS = 5;

const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface TeamBundle {
  kind: string;
  bundleVersion: number;
  member: string;
  project: string | null;
  createdOn: string;
  producer: { name: string; version: string };
  scan: AnonRow[];
  cards: Record<string, unknown>[];
}

export function isSafeLabel(s: string): boolean {
  return SAFE_LABEL.test(s);
}

export function makeBundle(input: {
  member: string;
  project?: string | null;
  scan: AnonRow[];
  cards: Record<string, unknown>[];
  version: string;
  now?: Date;
}): TeamBundle {
  const b: TeamBundle = {
    kind: TEAM_BUNDLE_KIND,
    bundleVersion: TEAM_BUNDLE_VERSION,
    member: input.member,
    project: input.project ?? null,
    createdOn: (input.now ?? new Date()).toISOString().slice(0, 10),
    producer: { name: BRAND.slug, version: input.version },
    scan: input.scan,
    cards: input.cards,
  };
  const problems = checkBundle(b);
  if (problems.length) throw new NotAnonymousError(`refusing to build a bundle that fails its own check: ${problems.join('; ')}`);
  return b;
}

/** Problems with a bundle (empty = fine). Strict: unknown fields are problems. */
export function checkBundle(x: unknown): string[] {
  const out: string[] = [];
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return ['not a JSON object'];
  const b = x as Record<string, unknown>;
  const allowed = ['kind', 'bundleVersion', 'member', 'project', 'createdOn', 'producer', 'scan', 'cards'];
  const extra = Object.keys(b).filter((k) => !allowed.includes(k));
  if (extra.length) out.push(`unexpected field(s): ${extra.join(', ')}`);
  if (b['kind'] !== TEAM_BUNDLE_KIND) out.push(`kind must be "${TEAM_BUNDLE_KIND}"`);
  if (b['bundleVersion'] !== TEAM_BUNDLE_VERSION) out.push(`bundleVersion must be ${TEAM_BUNDLE_VERSION}`);
  if (typeof b['member'] !== 'string' || !SAFE_LABEL.test(b['member'])) out.push('member must be a short alias (letters, digits, space, _ . -)');
  if (!(b['project'] === null || (typeof b['project'] === 'string' && SAFE_LABEL.test(b['project'])))) out.push('project must be null or a short label');
  if (typeof b['createdOn'] !== 'string' || !DAY.test(b['createdOn'])) out.push('createdOn must be YYYY-MM-DD');
  const p = b['producer'];
  if (typeof p !== 'object' || p === null || typeof (p as Record<string, unknown>)['name'] !== 'string' || typeof (p as Record<string, unknown>)['version'] !== 'string' || Object.keys(p).length !== 2) {
    out.push('producer must be {name, version}');
  }
  if (!Array.isArray(b['scan'])) out.push('scan must be an array');
  else
    b['scan'].forEach((r, i) => {
      try {
        assertAnonymousRow(r, `scan[${i}]`);
      } catch (e) {
        out.push((e as Error).message);
      }
    });
  if (!Array.isArray(b['cards'])) out.push('cards must be an array');
  else
    b['cards'].forEach((c, i) => {
      const errs = validateTaskCard(c);
      if (errs.length) out.push(`cards[${i}]: not a valid Task Card v1 (${errs[0]?.path || '(root)'} ${errs[0]?.message ?? ''})`);
      else if ((c as Record<string, unknown>)['visibility'] !== 'shareable') out.push(`cards[${i}]: only shareable Task Cards may be in a team bundle`);
      else if (hasExtensionField(c)) out.push(`cards[${i}]: "x-" extension fields are not allowed in team bundles (they could carry any text)`);
    });
  return out;
}

function hasExtensionField(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasExtensionField);
  if (typeof v !== 'object' || v === null) return false;
  return Object.entries(v).some(([k, x]) => k.startsWith('x-') || hasExtensionField(x));
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

export interface TeamScanRow extends AnonRow {
  members: number;
  /** Cost is a task-weighted mean of each member's median. */
  costIsApprox: boolean;
}

export interface TeamRankRow {
  setup: string;
  level: 'model' | 'setup';
  cards: number;
  winRate: number;
  winRateLow: number;
  winRateHigh: number;
}

export interface TeamLevelRanking {
  level: 'model' | 'setup';
  cards: number;
  status: 'ranked' | 'not-enough-data';
  rows: TeamRankRow[];
  /** "A is better than B" only when the 95% interval of P(A beats B) is above 0.5. */
  clearlyBetter: string[];
}

export interface TeamSummary {
  members: string[];
  projects: string[];
  bundles: number;
  cards: number;
  duplicateCards: number;
  scan: TeamScanRow[];
  replay: TeamLevelRanking[];
  caveats: string[];
}

type Num = number | null;
function weighted(pairs: Array<[Num, number]>): Num {
  const ok = pairs.filter((p): p is [number, number] => p[0] !== null);
  const w = ok.reduce((a, [, n]) => a + n, 0);
  return w === 0 ? null : Math.round((ok.reduce((a, [v, n]) => a + v * n, 0) / w) * 100) / 100;
}

export function mergeScanRows(perMember: Array<{ member: string; rows: AnonRow[] }>): TeamScanRow[] {
  const groups = new Map<string, Array<{ member: string; row: AnonRow }>>();
  for (const m of perMember) {
    for (const row of m.rows) {
      const key = `${row.tool}|${row.model}|${row.taskType}|${row.band}|${row.stack}`;
      groups.set(key, [...(groups.get(key) ?? []), { member: m.member, row }]);
    }
  }
  const out: TeamScanRow[] = [];
  for (const g of groups.values()) {
    const first = g[0]!.row;
    const tasks = g.reduce((a, x) => a + x.row.tasks, 0);
    const w = (k: keyof AnonRow): Num => weighted(g.map((x) => [x.row[k] as Num, x.row.tasks]));
    out.push({
      tool: first.tool,
      model: first.model,
      taskType: first.taskType,
      band: first.band,
      stack: first.stack,
      tasks,
      correctionRate: w('correctionRate'),
      interruptRate: w('interruptRate') ?? 0,
      ruleViolationRate: w('ruleViolationRate'),
      survival7: w('survival7'),
      survival30: w('survival30'),
      medianCostUsd: w('medianCostUsd'),
      members: new Set(g.map((x) => x.member)).size,
      costIsApprox: g.length > 1,
    });
  }
  return out.sort((a, b) => b.tasks - a.tasks || `${a.tool}${a.model}`.localeCompare(`${b.tool}${b.model}`));
}

interface CardRun {
  setup: string;
  level: 'model' | 'setup';
  runIndex: number;
  completed: boolean;
  exec: Num;
  acceptance: Num;
  violations: Num;
  taste: Num;
  visual: Num;
}

function runsOf(card: Record<string, unknown>): CardRun[] {
  const runs = Array.isArray(card['runs']) ? (card['runs'] as Record<string, unknown>[]) : [];
  return runs.map((r) => {
    const setup = (r['setup'] ?? {}) as Record<string, unknown>;
    const scores = (r['scores'] ?? {}) as Record<string, unknown>;
    const rules = (r['rules'] ?? null) as Record<string, unknown> | null;
    const n = (v: unknown): Num => (typeof v === 'number' ? v : null);
    return {
      setup: String(setup['id']),
      level: setup['level'] === 'model' ? 'model' : 'setup',
      runIndex: typeof r['runIndex'] === 'number' ? r['runIndex'] : 1,
      completed: r['status'] === 'completed',
      exec: n(scores['exec']),
      acceptance: n(scores['acceptance']),
      violations: rules ? n(rules['violations']) : null,
      taste: n(scores['taste']),
      visual: n(scores['visual']),
    };
  });
}

/**
 * Same order of evidence as the local ranking (src/recommend/outcomes.ts):
 * finished > correctness (exec, then acceptance) > fewer rule violations >
 * taste > visual > tie. A layer only decides when both runs have it.
 */
export function cardVerdict(a: CardRun, b: CardRun): 1 | 0 | 0.5 {
  if (a.completed !== b.completed) return a.completed ? 1 : 0;
  const cmp = (x: Num, y: Num, higherBetter = true): 1 | 0 | null => {
    if (x === null || y === null || Math.abs(x - y) < 1e-9) return null;
    return (x > y) === higherBetter ? 1 : 0;
  };
  return cmp(a.exec, b.exec) ?? cmp(a.acceptance, b.acceptance) ?? cmp(a.violations, b.violations, false) ?? cmp(a.taste, b.taste) ?? cmp(a.visual, b.visual) ?? 0.5;
}

export function cardComparisons(cards: readonly Record<string, unknown>[], level: 'model' | 'setup'): Comparison[] {
  const out: Comparison[] = [];
  for (const card of cards) {
    const runs = runsOf(card).filter((r) => r.level === level);
    const pairs: Array<[CardRun, CardRun]> = [];
    for (const a of runs) for (const b of runs) if (a.setup < b.setup && a.runIndex === b.runIndex) pairs.push([a, b]);
    for (const [a, b] of pairs) out.push({ a: a.setup, b: b.setup, score: cardVerdict(a, b), weight: 1 / pairs.length, cluster: String(card['id']) });
  }
  return out;
}

export function rankLevel(cards: readonly Record<string, unknown>[], level: 'model' | 'setup', resamples = 500): TeamLevelRanking {
  const comps = cardComparisons(cards, level);
  const clusters = new Set(comps.map((c) => c.cluster));
  if (clusters.size < MIN_TEAM_RANK_CARDS) return { level, cards: clusters.size, status: 'not-enough-data', rows: [], clearlyBetter: [] };
  const bt = bootstrapBT(comps, { resamples });
  const cardsBySetup = new Map<string, Set<string>>();
  for (const c of comps) for (const s of [c.a, c.b]) cardsBySetup.set(s, (cardsBySetup.get(s) ?? new Set()).add(c.cluster));
  const rows = bt.players
    .map((p) => ({ setup: p.player, level, cards: cardsBySetup.get(p.player)?.size ?? 0, winRate: p.winRate, winRateLow: p.winRateLow, winRateHigh: p.winRateHigh }))
    .sort((a, b) => b.winRate - a.winRate);
  const clearlyBetter: string[] = [];
  for (const a of bt.fit.players)
    for (const b of bt.fit.players) {
      const pw = bt.pairwise.get(pairKey(a, b));
      if (a !== b && pw && pw.low > 0.5) clearlyBetter.push(`${a} beats ${b} (P=${pw.p.toFixed(2)}, 95% ${pw.low.toFixed(2)}-${pw.high.toFixed(2)})`);
    }
  return { level, cards: clusters.size, status: 'ranked', rows, clearlyBetter };
}

export function mergeBundles(bundles: readonly TeamBundle[], opts: { resamples?: number } = {}): TeamSummary {
  const seen = new Set<string>();
  const cards: Record<string, unknown>[] = [];
  let duplicateCards = 0;
  for (const b of bundles) {
    for (const c of b.cards) {
      const id = String(c['id']);
      if (seen.has(id)) {
        duplicateCards++;
        continue;
      }
      seen.add(id);
      cards.push(c);
    }
  }
  return {
    members: [...new Set(bundles.map((b) => b.member))].sort(),
    projects: [...new Set(bundles.flatMap((b) => (b.project ? [b.project] : [])))].sort(),
    bundles: bundles.length,
    cards: cards.length,
    duplicateCards,
    scan: mergeScanRows(bundles.map((b) => ({ member: b.member, rows: b.scan }))),
    replay: (['setup', 'model'] as const).map((lv) => rankLevel(cards, lv, opts.resamples)),
    caveats: [
      'Scan rows are observational: people give harder tasks to stronger setups. Compare inside one task type and band.',
      'Different people work on different code, so pooled scan rates mix projects; replay rankings (same task, every setup) are the fair comparison.',
      'Pooled costs are task-weighted means of each member\'s median, not true medians.',
    ],
  };
}

const pct = (x: number | null): string => (x === null ? '-' : `${Math.round(x * 100)}%`);

export function renderTeamSummary(s: TeamSummary): string {
  const lines: string[] = [];
  lines.push(`${BRAND.productName} team view: ${s.bundles} bundle(s) from ${s.members.length} member(s)${s.projects.length ? `, projects: ${s.projects.join(', ')}` : ''}.`);
  lines.push(`Replay Task Cards: ${s.cards}${s.duplicateCards ? ` (${s.duplicateCards} duplicate(s) skipped)` : ''}.`);
  lines.push('');
  for (const r of s.replay) {
    const label = r.level === 'model' ? 'Model level (neutral agent)' : 'Setup level (real tools)';
    if (r.status === 'not-enough-data') {
      lines.push(`${label}: not enough data (${r.cards} card(s); need ${MIN_TEAM_RANK_CARDS}+).`);
      continue;
    }
    lines.push(`${label}, ${r.cards} card(s), win rate vs the others with 95% interval:`);
    for (const row of r.rows) lines.push(`  ${row.setup.padEnd(40)} ${pct(row.winRate).padStart(4)}  (${pct(row.winRateLow)}-${pct(row.winRateHigh)})  ${row.cards} card(s)`);
    for (const c of r.clearlyBetter) lines.push(`  clear: ${c}`);
  }
  lines.push('');
  lines.push(`Scan (observational), ${s.scan.length} group(s):`);
  lines.push('  tool + model | type/band/stack | tasks | members | corrections | survival 30d | median cost');
  for (const r of s.scan.slice(0, 40)) {
    lines.push(
      `  ${r.tool} + ${r.model} | ${r.taskType}/${r.band}/${r.stack} | ${r.tasks} | ${r.members} | ${pct(r.correctionRate)} | ${pct(r.survival30)} | ${r.medianCostUsd === null ? '-' : `$${r.medianCostUsd.toFixed(2)}${r.costIsApprox ? ' approx.' : ''}`}`,
    );
  }
  lines.push('');
  for (const c of s.caveats) lines.push(`Note: ${c}`);
  return lines.join('\n') + '\n';
}
