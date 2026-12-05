/**
 * Blind judging: what a judge sees of a solution is its patch only (never
 * the tool's chat output, which names itself), with
 *  - secrets redacted (same redactor as everything else),
 *  - AI attribution lines removed ("Co-Authored-By: ...", "Generated with ..."),
 *  - model / company / tool names replaced by "[name]",
 *  - the same size limit for both solutions.
 *
 * Honest limit: this hides labels, not style. A judge may still recognise a
 * model by how it writes code; order swapping and the cross-company panel
 * are the other halves of the defence.
 */
import { redactText } from '../../privacy/redact.ts';

const BRANDS =
  /\b(?:claude(?:[- ]code)?|anthropic|opus|sonnet|haiku|fable|openai|chatgpt|gpt[-\w.]*|codex(?:[- ]cli)?|gemini(?:[- ]cli)?|bard|grok|xai|x\.ai|deepseek|qwen\w*|llama\w*|mistral|mixtral|codestral|devstral|kimi|moonshot|copilot|cursor|aider|ollama)\b/gi;

const ATTRIBUTION_LINE = /^[+\- ]?\s*(?:\/\/|#|\*|<!--)?\s*(?:co-authored-by:|generated (?:with|by)\b|🤖)/i;

export const DEFAULT_MAX_PATCH_CHARS = 40_000;

export function anonymizePatch(patch: string, maxChars = DEFAULT_MAX_PATCH_CHARS): { text: string; truncated: boolean } {
  if (patch.trim() === '') return { text: '(no changes)', truncated: false };
  const lines = redactText(patch)
    .split('\n')
    .filter((l) => !ATTRIBUTION_LINE.test(l))
    // binary payloads tell a judge nothing
    .filter((l) => !/^[A-Za-z0-9+/]{60,}={0,2}$/.test(l) && !/^[a-z]\S{60,}$/i.test(l))
    .map((l) => l.replace(BRANDS, '[name]'));
  let text = lines.join('\n');
  let truncated = false;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n[... ${text.length - maxChars} more characters not shown ...]`;
    truncated = true;
  }
  return { text, truncated };
}
