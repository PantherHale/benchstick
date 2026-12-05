/**
 * Which company made a model: the neutrality rule "a model never judges its
 * own company's output" needs this for judges AND contestants.
 *
 * Hosted providers know their company (provider config). Local servers
 * (Ollama, LM Studio, vLLM) and routers do not, so the model id is matched
 * against known model families (gpt-oss -> openai, gemma -> google, qwen ->
 * alibaba, llama -> meta ...). That is a guess and is marked as one; you can
 * pin it with `benchstick models add <provider> <model> --company NAME`.
 */
import { companyOf } from '../../adapters/providers/registry.ts';
import type { ProviderConfig } from '../../adapters/providers/types.ts';
import type { ModelEntry } from '../../adapters/providers/registry.ts';
import type { JudgeSpec } from '../types.ts';

const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude|anthropic/i, 'anthropic'],
  [/gpt-oss|\bgpt|chatgpt|codex|openai|(^|[/:-])o[1-9](-|$)/i, 'openai'],
  [/gemini|gemma|google/i, 'google'],
  [/grok|x-ai|\bxai\b/i, 'xai'],
  [/llama|meta-/i, 'meta'],
  [/qwen|qwq|alibaba/i, 'alibaba'],
  [/deepseek/i, 'deepseek'],
  [/mistral|mixtral|codestral|devstral|magistral|ministral|pixtral/i, 'mistral'],
  [/kimi|moonshot/i, 'moonshot'],
  [/\bglm|zhipu|z-ai/i, 'zhipu'],
  [/\bphi-?\d/i, 'microsoft'],
  [/granite/i, 'ibm'],
  [/command-r|cohere|\baya\b/i, 'cohere'],
  [/nemotron/i, 'nvidia'],
  [/minimax/i, 'minimax'],
];

const VAGUE = new Set(['local', 'router', 'unknown', '']);

/** Company from the model id alone, or null. */
export function inferCompany(model: string): string | null {
  for (const [re, c] of FAMILIES) if (re.test(model)) return c;
  return null;
}

/** Best company for a (provider company, model) pair; `guessed` when it came from the model name or is unknown. */
export function effectiveCompany(company: string, model: string, pinned?: string): { company: string; guessed: boolean } {
  if (pinned) return { company: pinned.toLowerCase(), guessed: false };
  if (!VAGUE.has(company)) return { company, guessed: false };
  const inferred = inferCompany(model);
  return inferred ? { company: inferred, guessed: true } : { company: 'unknown', guessed: true };
}

export function judgeSpec(provider: ProviderConfig, model: string, models: readonly ModelEntry[] = []): JudgeSpec {
  const pinned = models.find((m) => m.provider === provider.id && m.model === model)?.company;
  const base = companyOf(provider, model);
  const c = effectiveCompany(base, model, pinned);
  return { ref: `${provider.id}:${model}`, provider: provider.id, model, company: c.company, local: provider.local, companyGuessed: c.guessed };
}
