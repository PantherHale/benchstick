/**
 * Setup specs for `benchstick run --setups ...`.
 *
 *   claude-code:<model>          Claude Code headless (setup level), Anthropic API
 *   codex:<model>                Codex CLI `codex exec` (setup level), OpenAI API
 *   gemini-cli:<model>           Gemini CLI headless (setup level), Gemini API
 *   agent:<provider>:<model>     Benchstick's neutral agent (model level), any provider
 *
 * Examples: claude-code:claude-opus-5-5, codex:gpt-6.2-sol,
 * gemini-cli:gemini-3-pro, agent:xai:grok-5, agent:ollama:qwen3-coder:30b.
 *
 * Pure parsing: no I/O besides the provider list passed in.
 */
import { companyOf, findProvider } from '../adapters/providers/registry.ts';
import type { ProviderConfig } from '../adapters/providers/types.ts';
import type { RunnerId, SetupSpec } from './types.ts';
import { splitVariant, type VariantDef } from './variants.ts';

export class SetupSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupSpecError';
  }
}

/** The provider each real tool talks to (it uses that company's API key). */
export const TOOL_PROVIDER: Readonly<Record<Exclude<RunnerId, 'agent'>, string>> = Object.freeze({
  'claude-code': 'anthropic',
  codex: 'openai',
  'gemini-cli': 'google',
});

const RUNNER_ALIASES: Readonly<Record<string, RunnerId>> = Object.freeze({
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  'codex-cli': 'codex',
  'gemini-cli': 'gemini-cli',
  gemini: 'gemini-cli',
  agent: 'agent',
  neutral: 'agent',
});

export function parseSetup(spec: string, providers: readonly ProviderConfig[], variants: ReadonlyMap<string, VariantDef> = new Map()): SetupSpec {
  const { base, variant: variantName } = splitVariant(spec.trim());
  if (variantName !== null) {
    const v = variants.get(variantName);
    if (!v) throw new SetupSpecError(`Unknown variant "${variantName}" in setup "${spec}" (define it in ~/.benchstick/variants.json)`);
    const plain = parseSetup(base, providers);
    if (plain.runner === 'agent') throw new SetupSpecError(`Setup "${spec}": the neutral agent takes no add-ons; variants are for real tools`);
    return { ...plain, id: `${plain.id}+${variantName}`, variant: v };
  }
  const s = spec.trim();
  const i = s.indexOf(':');
  if (i <= 0) throw new SetupSpecError(`Setup "${spec}" must look like claude-code:<model>, codex:<model>, gemini-cli:<model> or agent:<provider>:<model>`);
  const runner = RUNNER_ALIASES[s.slice(0, i).toLowerCase()];
  if (!runner) throw new SetupSpecError(`Unknown runner "${s.slice(0, i)}" in setup "${spec}" (known: claude-code, codex, gemini-cli, agent)`);
  let rest = s.slice(i + 1);
  let providerId: string;
  if (runner === 'agent') {
    const j = rest.indexOf(':');
    if (j <= 0) throw new SetupSpecError(`Neutral-agent setup "${spec}" must be agent:<provider>:<model>`);
    providerId = rest.slice(0, j);
    rest = rest.slice(j + 1);
  } else {
    providerId = TOOL_PROVIDER[runner];
  }
  const model = rest.trim();
  if (model === '') throw new SetupSpecError(`Setup "${spec}" has no model`);
  let provider: ProviderConfig;
  try {
    provider = findProvider(providers, providerId);
  } catch (err) {
    throw new SetupSpecError((err as Error).message);
  }
  const id = runner === 'agent' ? `agent:${provider.id}:${model}` : `${runner}:${model}`;
  return {
    id,
    runner,
    provider: provider.id,
    model,
    company: companyOf(provider, model),
    level: runner === 'agent' ? 'model' : 'setup',
    local: provider.local,
  };
}

/** Parse a comma-separated list; duplicates are removed (first spelling wins). */
export function parseSetups(list: string, providers: readonly ProviderConfig[], variants: ReadonlyMap<string, VariantDef> = new Map()): SetupSpec[] {
  const out: SetupSpec[] = [];
  const seen = new Set<string>();
  for (const part of list.split(',')) {
    if (part.trim() === '') continue;
    const s = parseSetup(part, providers, variants);
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  if (out.length === 0) throw new SetupSpecError('No setups given (--setups claude-code:<model>,codex:<model>,...)');
  return out;
}
