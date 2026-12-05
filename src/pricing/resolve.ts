/**
 * Model id resolution: map whatever id a log contains to a price entry.
 *
 * Normalization strips packaging only (provider/region prefixes, ARN paths,
 * dates, Bedrock version suffixes, context-window tags). It never guesses
 * across models or families: if the normalized id is not exactly a table
 * entry's id or alias, the result is null and the model is reported as
 * unpriced. There is no default price.
 */
import type { PriceEntry } from './prices.ts';

const REGION_PREFIX = /^(?:us|eu|apac|ap|global|jp|au|ca|us-gov)\./;

/** Normalize a raw model id to its canonical first-party form. */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  // ARN / resource paths: ".../inference-profile/us.anthropic.claude-x" or
  // "publishers/anthropic/models/claude-x".
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  // Bracketed tags such as "[1m]" (context-window selector in Claude Code).
  id = id.replace(/\[[^\]]*\]/g, '').trim();
  // Region prefix (Bedrock cross-region inference profiles), then provider.
  id = id.replace(REGION_PREFIX, '');
  id = id.replace(/^anthropic\./, '');
  // Vertex "@date" / "@latest".
  const at = id.indexOf('@');
  if (at >= 0) id = id.slice(0, at);
  // Bedrock version suffixes: "-v1:0", "-v2", ":0".
  id = id.replace(/-v\d+(?::\d+)?$/, '');
  id = id.replace(/:\d+$/, '');
  // Snapshot dates and "-latest".
  id = id.replace(/-\d{8}$/, '');
  id = id.replace(/-latest$/, '');
  // Router spelling of Claude versions: "claude-opus-4.5" -> "claude-opus-4-5"
  // (OpenRouter writes "anthropic/claude-opus-4.5"). Only for Claude ids:
  // other companies use dots in their real ids ("gpt-6.2-sol", "gemini-2.5-pro").
  if (id.startsWith('claude-')) id = id.replace(/\./g, '-');
  return id;
}

const indexCache = new WeakMap<readonly PriceEntry[], Map<string, PriceEntry>>();

function buildIndex(table: readonly PriceEntry[]): Map<string, PriceEntry> {
  const byId = new Map<string, PriceEntry>();
  const byAlias = new Map<string, PriceEntry>();
  for (const e of table) {
    const id = normalizeModelId(e.model);
    if (!byId.has(id)) byId.set(id, e);
    for (const a of e.aliases ?? []) {
      const na = normalizeModelId(a);
      if (!byAlias.has(na)) byAlias.set(na, e);
    }
  }
  // Exact model ids win over aliases.
  const index = new Map(byAlias);
  for (const [k, v] of byId) index.set(k, v);
  return index;
}

export function resolveModel(modelId: string, table: readonly PriceEntry[]): PriceEntry | null {
  let index = indexCache.get(table);
  if (!index) {
    index = buildIndex(table);
    indexCache.set(table, index);
  }
  const id = normalizeModelId(modelId);
  if (id === '') return null;
  return index.get(id) ?? null;
}
