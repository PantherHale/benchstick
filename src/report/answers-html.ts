/**
 * P5 section of the HTML report: recommendation cards, the cost-vs-quality
 * chart (inline SVG, no script, no network) and the company scoreboard.
 * Computed from the same database as everything else in the report.
 */
import { companyScoreboard, paretoFront, projectCards, type ParetoResult, type ProjectCard, type Scoreboard } from '../recommend/answers.ts';
import { observationalFindings } from '../recommend/observational.ts';
import { ALL, buildCells, LEVEL_LABELS, type RankInput } from '../recommend/rank.ts';
import type { Store } from '../store/db.ts';
import type { ScoredTask } from './aggregate.ts';

export interface ReportAnswers {
  cards: ProjectCard[];
  fronts: ParetoResult[];
  scoreboard: Scoreboard;
}

const esc = (v: unknown): string =>
  String(v).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]!);

export function buildReportAnswers(input: RankInput, scanTasks: readonly ScoredTask[], resamples = 500): ReportAnswers | null {
  if (input.grades.length === 0) return null;
  const cells = buildCells(input, { resamples });
  const projectCells = cells.filter((c) => c.project !== ALL);
  const projects = [...new Set(projectCells.map((c) => c.project))];
  return {
    cards: projectCards(projectCells, observationalFindings(scanTasks, projects)),
    fronts: projectCells.filter((c) => c.taskType === ALL && c.status === 'ranked').map(paretoFront),
    scoreboard: companyScoreboard(cells.filter((c) => c.project === ALL && c.taskType !== ALL)),
  };
}

export function answersFromStore(store: Store, scanTasks: readonly ScoredTask[]): ReportAnswers | null {
  const grades = store.loadRunGrades();
  if (grades.length === 0) return null;
  return buildReportAnswers(
    { grades, pairs: store.loadJudgePairs(), replayTasks: store.loadReplayTasks().map((t) => t.task), replayRuns: store.loadReplayRuns() },
    scanTasks,
  );
}

/** Scatter: x = median cost (log scale when the range is wide), y = win rate with its 95% interval. */
export function paretoSvg(f: ParetoResult): string {
  const pts = f.points;
  if (pts.length === 0) return '';
  const W = 560;
  const H = 260;
  const L = 48;
  const R = 16;
  const T = 14;
  const B = 36;
  const costs = pts.map((p) => p.setup.medianCostUsd!);
  const lo = Math.min(...costs);
  const hi = Math.max(...costs);
  const useLog = lo > 0 && hi / lo > 20;
  const tx = (c: number): number => {
    if (hi === lo) return L + (W - L - R) / 2;
    const t = useLog ? (Math.log(c) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)) : (c - lo) / (hi - lo);
    return L + t * (W - L - R);
  };
  const ty = (q: number): number => T + (1 - q) * (H - T - B);
  const front = pts.filter((p) => p.onFront).sort((a, b) => a.setup.medianCostUsd! - b.setup.medianCostUsd!);
  const line = front.length > 1 ? `<polyline class="front" points="${front.map((p) => `${tx(p.setup.medianCostUsd!).toFixed(1)},${ty(p.setup.winRate).toFixed(1)}`).join(' ')}"/>` : '';
  const marks = pts
    .map((p) => {
      const x = tx(p.setup.medianCostUsd!).toFixed(1);
      return (
        `<line class="ci" x1="${x}" x2="${x}" y1="${ty(p.setup.winRateHigh).toFixed(1)}" y2="${ty(p.setup.winRateLow).toFixed(1)}"/>` +
        `<circle class="${p.onFront ? 'on' : 'off'}" cx="${x}" cy="${ty(p.setup.winRate).toFixed(1)}" r="5"><title>${esc(p.setup.id)}: ${Math.round(p.setup.winRate * 100)}% (${Math.round(p.setup.winRateLow * 100)}–${Math.round(p.setup.winRateHigh * 100)}%), $${p.setup.medianCostUsd!.toFixed(2)}</title></circle>` +
        // Labels near the right edge go on the left of the dot, so they are not cut off.
        (Number(x) > W - R - 110
          ? `<text x="${(Number(x) - 8).toFixed(1)}" y="${(ty(p.setup.winRate) - 6).toFixed(1)}" text-anchor="end">${esc(p.setup.model)}</text>`
          : `<text x="${(Number(x) + 8).toFixed(1)}" y="${(ty(p.setup.winRate) - 6).toFixed(1)}">${esc(p.setup.model)}</text>`)
      );
    })
    .join('');
  const axes =
    `<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/><line class="axis" x1="${L}" x2="${L}" y1="${T}" y2="${H - B}"/>` +
    `<line class="mid" x1="${L}" x2="${W - R}" y1="${ty(0.5)}" y2="${ty(0.5)}"/>` +
    `<text x="${L - 6}" y="${ty(1) + 4}" text-anchor="end">100%</text><text x="${L - 6}" y="${ty(0.5) + 4}" text-anchor="end">50%</text><text x="${L - 6}" y="${ty(0) + 4}" text-anchor="end">0%</text>` +
    `<text x="${L}" y="${H - 12}">$${lo.toFixed(2)}</text><text x="${W - R}" y="${H - 12}" text-anchor="end">$${hi.toFixed(2)}</text>` +
    `<text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle">median cost per task${useLog ? ' (log scale)' : ''} →</text>`;
  return `<svg class="pareto" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cost versus quality for ${esc(f.cell.projectLabel)}">${axes}${line}${marks}</svg>`;
}

export function answersSection(a: ReportAnswers | null | undefined): string {
  if (!a) return '';
  const cards = a.cards
    .map((c) => {
      const lv = c.levels
        .map((l) => `<h4>${esc(LEVEL_LABELS[l.level])}</h4><ul>${l.answers.map((x) => `<li class="${x.recommended ? 'rec' : 'none'}">${esc(x.sentence)}</li>`).join('')}</ul>`)
        .join('');
      const obs = c.observational.length
        ? `<h4>From your logs (observational)</h4><ul>${c.observational.map((o) => `<li>${esc(o.stratum)}: ${esc(o.finding)}</li>`).join('')}</ul>`
        : '';
      const front = a.fronts.find((f) => f.cell.project === c.project && f.cell.level === 'setup') ?? a.fronts.find((f) => f.cell.project === c.project);
      const chart = front
        ? `<figure>${paretoSvg(front)}<figcaption>Cost vs quality, all task types, ${esc(front.cell.level === 'model' ? 'neutral arena' : 'real tool')}. Filled dots are on the front; bars are 95% intervals. ${esc(front.unknownCost.length ? `Cost unknown: ${front.unknownCost.join(', ')}.` : '')}</figcaption></figure>`
        : '';
      return `<article class="card"><h3 class="private">${esc(c.projectLabel)}</h3><p><strong>${esc(c.headline)}</strong></p>${lv}${chart}${obs}</article>`;
    })
    .join('\n');
  const sb = a.scoreboard.rows.length
    ? `<h3>Company scoreboard</h3><ul>${a.scoreboard.rows.map((r) => `<li>${esc(r.level === 'model' ? '[neutral arena] ' : '[real tool] ')}${esc(r.sentence)}</li>`).join('')}</ul><p class="note">${a.scoreboard.notes.map(esc).join(' ')}</p>`
    : '';
  return `<section id="answers">
<h2>What to use</h2>
<style>#answers .card{border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;padding:12px 16px;margin:12px 0}#answers li.none{opacity:.75}
#answers svg.pareto{width:100%;max-width:560px;height:auto;font-size:11px}#answers svg text{fill:currentColor}#answers .axis{stroke:currentColor;opacity:.5}#answers .mid{stroke:currentColor;opacity:.2;stroke-dasharray:3 3}
#answers .ci{stroke:currentColor;opacity:.45}#answers circle.on{fill:#2a7de1}#answers circle.off{fill:none;stroke:#2a7de1;stroke-width:1.5}#answers .front{fill:none;stroke:#2a7de1;opacity:.5}</style>
<p class="note">Ranked with Bradley-Terry on replayed tasks (run i vs run i of the same task), 95% intervals from resampling whole tasks. Quality is decided in order: usable result, correctness, rule obedience, taste, visual; cost is kept separate. A cheaper setup is called "as good" only when the low end of its chance of beating the best is at least 40%.</p>
${cards}
${sb}
</section>`;
}
