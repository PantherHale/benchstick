/**
 * Is a prompt written in English?
 *
 * Correction detection and task-type keywords are English-only heuristics.
 * Instead of silently scoring a Hindi or German prompt as "no corrections",
 * Benchstick detects non-English prompts and marks those numbers as NOT
 * MEASURED, so they are left out of rates instead of pulling them down.
 *
 * Method (deliberately simple, no model, no dictionary file):
 *  1. Strip code (fenced blocks, inline `code`), URLs, paths and placeholders.
 *  2. If most letters are outside the Latin script -> 'other'.
 *  3. Otherwise count common English function words. Enough of them -> 'en';
 *     common function words of other Latin-script languages (de, fr, es, pt,
 *     it, nl, romanized Hindi) clearly outnumbering English ones -> 'other'.
 *  4. Too little text to tell (e.g. "ok", "lgtm", "fix it") -> 'unknown'.
 *
 * 'unknown' is treated like English by callers: short prompts are what the
 * English marker lists were written for, and they are the majority.
 *
 * Known failure modes: mixed-language prompts ("isko fix karo, the button is
 * broken") go whichever way has more function words; a long English prompt
 * written without function words ("button broken, fix") is 'unknown'.
 */

export type PromptLanguage = 'en' | 'other' | 'unknown';

const EN_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'it', 'this', 'that', 'these',
  'to', 'of', 'in', 'on', 'for', 'with', 'from', 'at', 'by', 'as', 'not', 'no', 'do', 'does', 'did',
  "don't", "doesn't", "isn't", "it's", 'can', 'you', 'i', 'we', 'my', 'me', 'please', 'should', 'would',
  'could', 'what', 'why', 'how', 'when', 'where', 'which', 'there', 'then', 'also', 'still', 'now', 'just',
  'make', 'add', 'use', 'have', 'has', 'into', 'all', 'so', 'if', 'yes', 'ok', 'okay', 'again',
]);

/** Function words of other Latin-script languages (none of them common English words). */
const OTHER_WORDS = new Set([
  // German
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'ich', 'bitte', 'mit', 'auf', 'ein', 'eine', 'noch', 'auch', 'wie',
  'warum', 'funktioniert', 'nein', 'doch', 'aber', 'oder', 'wenn', 'dann', 'sie', 'wir', 'mach',
  // French
  'le', 'la', 'les', 'et', 'est', 'pas', 'je', 'une', 'des', 'du', 'pour', 'avec', 'dans', 'ne', 'ce', 'cette',
  'mais', 'ou', 'pourquoi', 'merci', 'non', 'oui', 'il', 'nous', 'vous', 'fonctionne',
  // Spanish / Portuguese / Italian
  'el', 'los', 'las', 'es', 'y', 'que', 'por', 'para', 'con', 'una', 'del', 'pero', 'no', 'porque', 'esto',
  'esta', 'funciona', 'gracias', 'hacer', 'o', 'os', 'um', 'uma', 'não', 'nao', 'isso', 'em', 'il', 'di', 'che',
  'non', 'per', 'questo', 'perché', 'grazie',
  // Dutch
  'het', 'een', 'niet', 'en', 'van', 'dat', 'ik', 'werkt', 'maar', 'ook',
  // Romanized Hindi / Hinglish
  'hai', 'nahi', 'nahin', 'kya', 'karo', 'kar', 'ko', 'ka', 'ki', 'ke', 'mein', 'yeh', 'ye', 'woh', 'aur',
  'bhai', 'kyun', 'kaise', 'theek', 'thik', 'hota', 'raha', 'rahi', 'gaya', 'diya', 'bana', 'banao', 'abhi',
]);
// "no", "o", "il", "non" appear in OTHER_WORDS lists but "no" is also English: English wins ties below.

const MIN_WORDS = 4;

/** Text with code, URLs, paths and Claude Code placeholders removed. */
export function proseOf(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\bhttps?:\/\/\S+/g, ' ')
    .replace(/(?:^|\s)[~.]?\/[\w./-]+/g, ' ')
    .replace(/\[(?:Pasted text|Image)[^\]]*\]/g, ' ')
    .replace(/\[REDACTED:[a-z0-9-]+\]/g, ' ');
}

export function detectLanguage(text: string): PromptLanguage {
  const prose = proseOf(text);
  let latin = 0;
  let nonLatin = 0;
  for (const ch of prose) {
    if (/\p{L}/u.test(ch)) {
      if (/\p{Script=Latin}/u.test(ch)) latin++;
      else nonLatin++;
    }
  }
  if (latin + nonLatin === 0) return 'unknown';
  if (nonLatin > latin) return 'other';

  const words = prose
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[^\p{L}']+/u)
    .filter((w) => w.length > 0);
  if (words.length < MIN_WORDS) return 'unknown';
  let en = 0;
  let other = 0;
  for (const w of words) {
    const isEn = EN_WORDS.has(w);
    if (isEn) en++;
    else if (OTHER_WORDS.has(w)) other++;
  }
  if (other >= 2 && other > en * 1.5) return 'other';
  if (en >= 2 || en / words.length >= 0.2) return 'en';
  if (other >= 2) return 'other';
  return 'unknown';
}

/** True when English keyword heuristics may be applied to this text. */
export function englishHeuristicsApply(text: string): boolean {
  return detectLanguage(text) !== 'other';
}
