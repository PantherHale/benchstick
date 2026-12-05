/**
 * Author badges (P8): a skill / plugin / MCP / agent author proves their
 * add-on helps, with a small SVG badge plus the evidence file behind it.
 *
 * Only CONTROLLED evidence is accepted (replay of the same tasks with and
 * without the add-on, src/recommend/impact.ts controlledImpact), with at least
 * MIN_CONTROLLED_TASKS tasks. Observational scan numbers never make a badge.
 * The wording comes from the measured interval, not from the author:
 *   helps            whole 95% interval of P(with beats without) above 50%
 *   hurts            whole interval below 50%
 *   no clear effect  otherwise
 * The evidence file says the tasks were the author's own; a badge is a
 * claim about those tasks, not a guarantee for anyone else's code.
 *
 * Pure: returns strings; the command writes the files.
 */
import { BRAND } from '../brand.ts';
import { MIN_CONTROLLED_TASKS, type ControlledImpact } from '../recommend/impact.ts';

export const BADGE_EVIDENCE_KIND = `${BRAND.slug}-addon-badge`;

export class BadgeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadgeRefused';
  }
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;

export function badgeMessage(c: ControlledImpact): { message: string; color: string } {
  if (c.verdict === 'not enough data' || c.pWin === null || c.pLow === null || c.pHigh === null) {
    throw new BadgeRefused(`not enough controlled data for "${c.variant}": ${c.tasks} task(s), need ${MIN_CONTROLLED_TASKS}+ replayed with and without the add-on`);
  }
  const range = `${pct(c.pLow)}-${pct(c.pHigh)}`;
  if (c.verdict === 'helps') return { message: `helps: wins ${pct(c.pWin)} (${range}), ${c.tasks} tasks`, color: '#2e7d32' };
  if (c.verdict === 'hurts') return { message: `hurts: wins ${pct(c.pWin)} (${range}), ${c.tasks} tasks`, color: '#c62828' };
  return { message: `no clear effect, ${c.tasks} tasks`, color: '#616161' };
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Rough text width for Verdana 11px (enough for a badge; no font metrics needed). */
function textWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[ilj.,:;|!'()]/.test(ch) ? 3.5 : /[mwMW%]/.test(ch) ? 10 : /[A-Z0-9]/.test(ch) ? 7.5 : 6.5;
  return Math.ceil(w);
}

export function badgeSvg(label: string, message: string, color: string): string {
  const lw = textWidth(label) + 12;
  const mw = textWidth(message) + 12;
  const w = lw + mw;
  const title = esc(`${label}: ${message}`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    `<rect width="${lw}" height="20" fill="#3b3b3b"/>`,
    `<rect x="${lw}" width="${mw}" height="20" fill="${color}"/>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">`,
    `<text x="${lw / 2}" y="14">${esc(label)}</text>`,
    `<text x="${lw + mw / 2}" y="14">${esc(message)}</text>`,
    `</g></svg>`,
  ].join('');
}

export interface BadgeOutput {
  svg: string;
  evidence: Record<string, unknown>;
  markdown: string;
}

export function buildBadge(c: ControlledImpact, opts: { version: string; now?: Date; svgFile?: string; evidenceFile?: string }): BadgeOutput {
  const { message, color } = badgeMessage(c);
  const label = `${BRAND.slug} ${c.addon.name}`.slice(0, 48);
  const svg = badgeSvg(label, message, color);
  const evidence = {
    kind: BADGE_EVIDENCE_KIND,
    version: 1,
    createdOn: (opts.now ?? new Date()).toISOString().slice(0, 10),
    producer: { name: BRAND.slug, version: opts.version },
    addon: c.addon,
    variant: c.variant,
    comparedWith: c.bases,
    method:
      'Replay of the same past tasks with and without the add-on (same tool and model). One quality verdict per task and run ' +
      '(finished > tests/acceptance > rule violations > blind judge > visual). P(with beats without) with a 95% bootstrap interval over tasks.',
    tasks: c.tasks,
    runPairs: c.pairs,
    wins: c.wins,
    losses: c.losses,
    ties: c.ties,
    pWithBeatsWithout: c.pWin,
    interval95: [c.pLow, c.pHigh],
    medianCostRatio: c.costRatio,
    taskTypes: c.taskTypes,
    verdict: c.verdict,
    caveat: "Measured on the badge author's own tasks. Results on other code can differ; run your own replay to check.",
  };
  const svgFile = opts.svgFile ?? 'badge.svg';
  const evidenceFile = opts.evidenceFile ?? 'badge-evidence.json';
  const markdown = `[![${esc(`${label}: ${message}`)}](${svgFile})](${evidenceFile})`;
  return { svg, evidence, markdown };
}
