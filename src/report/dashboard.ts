/**
 * The dashboard shell around the report (P6): headline answer, key-number
 * tiles, section navigation, light/dark/auto theme, a "share mode" that
 * blurs project names, paths and prompts for screenshots, a table filter, and
 * print styles.
 *
 * Still ONE self-contained offline file: inline CSS and one inline script, a
 * Content-Security-Policy that forbids every network fetch (no external
 * scripts, styles, fonts, images or connections), and everything readable
 * with JavaScript off (the script only adds the toggles, sorting and filter).
 *
 * Share mode is a visual mask for screenshots. The file itself still contains
 * the names: share a screenshot, not the HTML file.
 */
import { MIN_TASKS_FOR_COMPARISON, buildSetupRows, type ScoredTask } from './aggregate.ts';
import type { ReportAnswers } from './answers-html.ts';
import { findSavings, savingsHeadline } from './savings.ts';
import { buildStrata } from './truth.ts';

/** Blocks every network request from the page; inline style/script only. */
export const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export interface Tile {
  label: string;
  value: string;
  note: string;
}

export interface NavItem {
  id: string;
  label: string;
}

const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c] as string);

const money = (x: number): string => (x === 0 ? '$0.00' : x < 0.01 ? '<$0.01' : `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export function kpiTiles(tasks: readonly ScoredTask[], sessions: number, answers: ReportAnswers | null | undefined): Tile[] {
  const rows = buildSetupRows([...tasks]);
  const enough = rows.filter((r) => r.enoughData).length;
  const projects = new Set(tasks.map((t) => t.projectPath ?? '')).size;
  const priced = tasks.map((t) => t.cost.usd).filter((c): c is number => c !== null);
  const total = priced.reduce((a, b) => a + b, 0);
  const unpriced = tasks.length - priced.length;
  const survived = tasks
    .map((t) => t.truth?.survival)
    .filter((s): s is NonNullable<typeof s> => !!s && s.status === 'measured')
    .flatMap((s) => s.checkpoints.filter((c) => c.days === 30 && c.rate !== null).map((c) => c.rate as number));
  const ranked = (answers?.cards ?? []).flatMap((c) => c.levels.flatMap((l) => l.answers)).filter((a) => a.status === 'clear-best' || a.status === 'top-group').length;
  return [
    { label: 'Tasks', value: tasks.length.toLocaleString('en-US'), note: `${sessions.toLocaleString('en-US')} session${sessions === 1 ? '' : 's'} · ${projects} project${projects === 1 ? '' : 's'}` },
    { label: 'Setups', value: String(rows.length), note: `${enough} with ${MIN_TASKS_FOR_COMPARISON}+ tasks (comparable)` },
    { label: 'API-price equivalent', value: priced.length ? money(total) : '—', note: unpriced ? `${unpriced} task${unpriced === 1 ? '' : 's'} unpriced` : 'all tasks priced' },
    {
      label: '30-day code survival',
      value: survived.length ? `${Math.round((survived.reduce((a, b) => a + b, 0) / survived.length) * 100)}%` : '—',
      note: survived.length ? `mean over ${survived.length} task${survived.length === 1 ? '' : 's'}` : 'not measured yet',
    },
    { label: 'Controlled answers', value: String(ranked), note: ranked ? 'project × task-type cells ranked from graded replays' : 'no graded replays ranked yet' },
  ];
}

export function tilesHtml(tiles: readonly Tile[]): string {
  return `<section class="tiles" aria-label="Key numbers">${tiles
    .map((t) => `<div class="tile"><div class="tile-label">${esc(t.label)}</div><div class="tile-value">${esc(t.value)}</div><div class="tile-note">${esc(t.note)}</div></div>`)
    .join('')}</section>`;
}

/**
 * The one sentence at the top: the recommendation when there is one, else
 * what the data can and cannot say yet, and the next step.
 */
export function headline(tasks: readonly ScoredTask[], answers: ReportAnswers | null | undefined): { title: string; body: string } {
  const rec = answers?.cards.find((c) => c.levels.some((l) => l.answers.some((a) => a.recommended)));
  if (rec) return { title: 'What to use', body: rec.headline.startsWith(rec.projectLabel) ? rec.headline : `${rec.projectLabel}: ${rec.headline}` };
  if (tasks.length === 0) return { title: 'No tasks yet', body: 'Run `benchstick scan` after a few sessions with your coding tools.' };
  const rows = buildSetupRows([...tasks]);
  const enough = rows.filter((r) => r.enoughData);
  const saving = enough.length >= 2 ? savingsHeadline(findSavings(buildStrata([...tasks]))) : null;
  if (saving) return saving;
  if (enough.length >= 2) {
    return {
      title: 'Observational comparison ready',
      body: `${enough.length} setups have ${MIN_TASKS_FOR_COMPARISON}+ tasks, so the tables below compare them (from your logs, not controlled). For a recommendation you can act on, replay a few tasks: \`benchstick harvest\`, then \`benchstick run --dry-run\`.`,
    };
  }
  const top = rows[0];
  const need = top ? Math.max(0, MIN_TASKS_FOR_COMPARISON - top.summary.tasks) : MIN_TASKS_FOR_COMPARISON;
  return {
    title: 'Not enough data to compare yet',
    body:
      rows.length < 2
        ? `All ${tasks.length} task${tasks.length === 1 ? '' : 's'} used one setup, so there is nothing to compare from logs. Replay a few tasks with other setups for a controlled comparison.`
        : `No two setups have ${MIN_TASKS_FOR_COMPARISON}+ tasks yet${need ? ` (the busiest needs ${need} more)` : ''}. Keep working and scan again, or replay a few tasks for a controlled comparison.`,
  };
}

export function headlineHtml(h: { title: string; body: string }): string {
  return `<section class="headline" aria-label="Headline"><div class="headline-kicker">${esc(h.title)}</div><p class="private">${esc(h.body).replace(/`([^`]+)`/g, '<code>$1</code>')}</p></section>`;
}

export function navHtml(items: readonly NavItem[]): string {
  return `<nav class="toc" aria-label="Sections"><ul>${items.map((i) => `<li><a href="#${esc(i.id)}">${esc(i.label)}</a></li>`).join('')}</ul></nav>`;
}

export function toolbarHtml(): string {
  return `<div class="toolbar" role="toolbar" aria-label="View">
<button type="button" class="tb" data-action="theme" aria-label="Colour theme" hidden>Theme: auto</button>
<button type="button" class="tb" data-action="share" aria-pressed="false" hidden>Share mode: off</button>
<button type="button" class="tb" data-action="print" hidden>Print</button>
<label class="filter" hidden><span>Filter tables</span><input type="search" data-action="filter" placeholder="setup, model, project…" autocomplete="off"></label>
</div>`;
}

/** Sections that exist in the rendered body, in page order, for the navigation. */
export function sectionsIn(body: string, labels: Readonly<Record<string, string>>): NavItem[] {
  const out: NavItem[] = [];
  for (const m of body.matchAll(/<section id="([a-z0-9-]+)"/g)) {
    const id = m[1] as string;
    if (labels[id] && !out.some((x) => x.id === id)) out.push({ id, label: labels[id] });
  }
  return out;
}

export const DASHBOARD_CSS = `
:root{--tile:#ffffff;--shadow:0 1px 2px rgba(0,0,0,.05);--focus:#2b5fd9;--good:#1f7a4d;--hl-bg:#eef3ff;--hl-line:#c9d7fb}
@media (prefers-color-scheme: dark){:root:not([data-theme=light]){--tile:#1c1c20;--shadow:none;--focus:#8fb0ff;--good:#6fcf9b;--hl-bg:#18203a;--hl-line:#2f3f6e}}
:root[data-theme=light]{--bg:#fbfbfa;--fg:#1d1d1f;--muted:#6b6b70;--line:#e3e3e0;--card:#ffffff;--accent:#2b5fd9;--warn-bg:#fff7e0;--warn-line:#e7c35a;--tag-bg:#ececea;--tag-fg:#55555a;--row-alt:#f6f6f4;--tile:#ffffff;--hl-bg:#eef3ff;--hl-line:#c9d7fb}
:root[data-theme=dark]{--bg:#141416;--fg:#e8e8ea;--muted:#9a9aa2;--line:#2c2c31;--card:#1c1c20;--accent:#8fb0ff;--warn-bg:#2a2414;--warn-line:#8a7130;--tag-bg:#2c2c31;--tag-fg:#b5b5bc;--row-alt:#19191c;--tile:#1c1c20;--shadow:none;--hl-bg:#18203a;--hl-line:#2f3f6e}
html{scroll-behavior:smooth}
.layout{max-width:1320px;margin:0 auto;display:grid;grid-template-columns:200px minmax(0,1fr);gap:24px;padding:0 16px}
.layout main{max-width:none;margin:0;padding:24px 0 64px;min-width:0}
.toc{position:sticky;top:0;align-self:start;padding:28px 0;max-height:100vh;overflow:auto}
.toc ul{list-style:none;margin:0;padding:0}
.toc a{display:block;padding:5px 10px;border-radius:6px;color:var(--muted);text-decoration:none;font-size:13px}
.toc a:hover,.toc a[aria-current=true]{color:var(--fg);background:var(--tag-bg)}
.topbar{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;justify-content:space-between}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.tb{font:inherit;font-size:12px;padding:5px 10px;border:1px solid var(--line);border-radius:999px;background:var(--card);color:var(--fg);cursor:pointer}
.tb[aria-pressed=true]{background:var(--accent);border-color:var(--accent);color:var(--bg)}
.tb:focus-visible,.filter input:focus-visible,.toc a:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.filter{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--muted)}
.filter input{font:inherit;font-size:13px;padding:5px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);min-width:200px}
.headline{margin:20px 0 0;padding:16px 18px;border:1px solid var(--hl-line);background:var(--hl-bg);border-radius:10px}
.headline-kicker{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--accent)}
.headline p{margin:4px 0 0;font-size:16px;font-weight:500}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:16px 0 0}
.tile{background:var(--tile);border:1px solid var(--line);border-radius:10px;padding:12px 14px;box-shadow:var(--shadow)}
.tile-label{font-size:12px;color:var(--muted)}
.tile-value{font-size:24px;font-weight:650;font-variant-numeric:tabular-nums;margin-top:2px}
.tile-note{font-size:12px;color:var(--muted);margin-top:2px}
section[id]{scroll-margin-top:12px}
body.share .private,body.share td.prompt,body.share .path{filter:blur(6px);user-select:none}
tr.filtered{display:none}
.foot{margin-top:48px;color:var(--muted);font-size:12px;border-top:1px solid var(--line);padding-top:12px}
@media (max-width:860px){.layout{grid-template-columns:minmax(0,1fr)}.toc{display:none}.filter input{min-width:0;width:100%}.filter{flex:1 1 100%}}
@media print{.toc,.toolbar{display:none!important}.layout{display:block;padding:0}body{background:#fff;color:#000}.scroll{overflow:visible;border:0}th{position:static}details{display:block}details>*{display:block}a{color:inherit;text-decoration:none}section{break-inside:avoid-page}}
`;

/**
 * One inline script: table sorting (unchanged from P0), theme toggle, share
 * mode, table filter, print, and highlighting the current section in the nav.
 * localStorage is optional (wrapped in try/catch; private windows work).
 */
export const DASHBOARD_SCRIPT = `
(function(){
var root=document.documentElement,body=document.body;
function store(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){return null}}
document.querySelectorAll('[data-action]').forEach(function(el){var w=el.closest('label')||el;w.hidden=false});
var themes=['auto','light','dark'],theme=store('ys-theme')||'auto';
function applyTheme(){if(theme==='auto')root.removeAttribute('data-theme');else root.setAttribute('data-theme',theme);var b=document.querySelector('[data-action=theme]');if(b)b.textContent='Theme: '+theme}
applyTheme();
var tb=document.querySelector('[data-action=theme]');
if(tb)tb.addEventListener('click',function(){theme=themes[(themes.indexOf(theme)+1)%themes.length];store('ys-theme',theme);applyTheme()});
var sb=document.querySelector('[data-action=share]');
if(sb)sb.addEventListener('click',function(){var on=!body.classList.contains('share');body.classList.toggle('share',on);sb.setAttribute('aria-pressed',on?'true':'false');sb.textContent='Share mode: '+(on?'on':'off')});
var pb=document.querySelector('[data-action=print]');
if(pb)pb.addEventListener('click',function(){window.print()});
var fi=document.querySelector('[data-action=filter]');
if(fi)fi.addEventListener('input',function(){var q=fi.value.trim().toLowerCase();document.querySelectorAll('table.sortable tbody tr').forEach(function(r){r.classList.toggle('filtered',q!==''&&r.textContent.toLowerCase().indexOf(q)<0)})});
document.querySelectorAll('table.sortable').forEach(function(t){
  t.querySelectorAll('th[data-sortable]').forEach(function(th){
    th.tabIndex=0;
    function sort(){
      var b=t.tBodies[0];if(!b)return;
      var asc=th.getAttribute('aria-sort')!=='ascending';
      t.querySelectorAll('th').forEach(function(x){x.removeAttribute('aria-sort')});
      th.setAttribute('aria-sort',asc?'ascending':'descending');
      var idx=Array.prototype.indexOf.call(th.parentNode.children,th);
      var rows=Array.prototype.slice.call(b.rows);
      rows.sort(function(r1,r2){
        var a=r1.cells[idx].getAttribute('data-v'),c=r2.cells[idx].getAttribute('data-v');
        var na=parseFloat(a),nc=parseFloat(c);
        var r=(!isNaN(na)&&!isNaN(nc))?na-nc:String(a).localeCompare(String(c));
        return asc?r:-r;
      });
      rows.forEach(function(r){b.appendChild(r)});
    }
    th.addEventListener('click',sort);
    th.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();sort()}});
  });
});
var links=Array.prototype.slice.call(document.querySelectorAll('.toc a'));
if('IntersectionObserver' in window&&links.length){
  var io=new IntersectionObserver(function(es){es.forEach(function(e){if(!e.isIntersecting)return;links.forEach(function(a){a.setAttribute('aria-current',a.getAttribute('href')==='#'+e.target.id?'true':'false')})})},{rootMargin:'0px 0px -70% 0px'});
  links.forEach(function(a){var s=document.getElementById(a.getAttribute('href').slice(1));if(s)io.observe(s)});
}
})();
`;
