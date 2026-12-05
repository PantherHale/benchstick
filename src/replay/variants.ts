/**
 * Setup variants (P8): the same tool + model, with or without one add-on
 * (skill, plugin, MCP server, agent, instructions, hook). This is what makes a
 * CONTROLLED add-on comparison possible: replay `claude-code:<model>` and
 * `claude-code:<model>+<variant>` on the same tasks, and the only difference
 * is the add-on.
 *
 * Defined in ~/.benchstick/variants.json:
 *   {
 *     "review-skill": {
 *       "addon": { "kind": "skill", "name": "code-review" },
 *       "copy": [{ "from": "/abs/path/to/skills/code-review", "to": ".claude/skills/code-review" }],
 *       "args": []
 *     },
 *     "my-plugin": {
 *       "addon": { "kind": "plugin", "name": "my-plugin" },
 *       "copy": [{ "from": "/abs/path/to/my-plugin", "to": "addons/my-plugin" }],
 *       "args": ["--plugin-dir", "{home}/addons/my-plugin"]
 *     }
 *   }
 * `copy` puts files into the run's isolated HOME before the tool starts (the
 * real home is hidden by the sandbox, so paths into it would not work);
 * `to` must be relative and stay inside that HOME. `args` are appended to the
 * tool's command (placeholders as in runners.json: {home} {workspace} {model}).
 * Whether a given tool honours a given flag or folder is the TOOL's behaviour,
 * not verified by Benchstick: check one run's output before trusting results.
 *
 * Only real-tool setups take variants; the neutral agent has no add-ons by design.
 * Pure parsing + one file read.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';

export const ADDON_KINDS = ['skill', 'plugin', 'mcp', 'agent', 'instructions', 'hook', 'other'] as const;
export type AddonKind = (typeof ADDON_KINDS)[number];

export interface VariantDef {
  name: string;
  addon: { kind: AddonKind; name: string };
  copy: Array<{ from: string; to: string }>;
  args: string[];
}

export const VARIANT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export class VariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VariantError';
  }
}

export function parseVariants(json: unknown, source = 'variants.json'): Map<string, VariantDef> {
  const out = new Map<string, VariantDef>();
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new VariantError(`${source}: must be an object of variants`);
  for (const [name, raw] of Object.entries(json)) {
    const where = `${source}: variant "${name}"`;
    if (!VARIANT_NAME.test(name)) throw new VariantError(`${where}: name must be lowercase letters, digits, . _ - (max 40)`);
    if (typeof raw !== 'object' || raw === null) throw new VariantError(`${where}: must be an object`);
    const r = raw as Record<string, unknown>;
    const addon = r['addon'] as Record<string, unknown> | undefined;
    if (!addon || typeof addon['name'] !== 'string' || addon['name'].trim() === '' || !ADDON_KINDS.includes(addon['kind'] as AddonKind)) {
      throw new VariantError(`${where}: addon must be {kind: ${ADDON_KINDS.join('|')}, name}`);
    }
    const copy: VariantDef['copy'] = [];
    for (const c of Array.isArray(r['copy']) ? r['copy'] : []) {
      const from = (c as Record<string, unknown>)?.['from'];
      const to = (c as Record<string, unknown>)?.['to'];
      if (typeof from !== 'string' || !isAbsolute(from)) throw new VariantError(`${where}: copy.from must be an absolute path`);
      if (typeof to !== 'string' || isAbsolute(to) || normalize(to).startsWith('..') || to.trim() === '') throw new VariantError(`${where}: copy.to must be a relative path inside the run HOME`);
      copy.push({ from, to: normalize(to) });
    }
    const args = r['args'] === undefined ? [] : r['args'];
    if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) throw new VariantError(`${where}: args must be a list of strings`);
    out.set(name, { name, addon: { kind: addon['kind'] as AddonKind, name: addon['name'].trim() }, copy, args: args as string[] });
  }
  return out;
}

/** Missing file = no variants. */
export function loadVariants(file: string): Map<string, VariantDef> {
  if (!existsSync(file)) return new Map();
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new VariantError(`${file}: not valid JSON (${(e as Error).message})`);
  }
  return parseVariants(json, file);
}

/** "claude-code:opus+review-skill" -> { base: "claude-code:opus", variant: "review-skill" }. */
export function splitVariant(setupId: string): { base: string; variant: string | null } {
  const i = setupId.lastIndexOf('+');
  if (i <= 0) return { base: setupId, variant: null };
  const v = setupId.slice(i + 1);
  return VARIANT_NAME.test(v) ? { base: setupId.slice(0, i), variant: v } : { base: setupId, variant: null };
}
