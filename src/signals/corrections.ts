/**
 * Follow-up prompt classifier.
 *
 * Decides whether a human follow-up prompt (any prompt after the one that opened
 * a task) is:
 *   - 'correction'   the user is unhappy with what was just done ("no, that's wrong",
 *                    "it still doesn't work", "why did you delete that?")
 *   - 'continuation' a short acknowledgement / go-ahead / pick ("yes", "lgtm", "option 2")
 *   - 'new_goal'     everything else (a new instruction).
 *
 * THIS IS AN ENGLISH-ONLY KEYWORD HEURISTIC AND WILL BE WRONG SOMETIMES.
 * It does not understand sarcasm, other languages, most typos (only apostrophe-less
 * contractions, stretched letters, and near-misses of "continue"/"proceed" are
 * repaired), or context it is not given.
 * Every marker list below is exported so a reader (or the report) can see exactly
 * what counts. Known failure modes are listed at the bottom of this header.
 *
 * Pre-processing (see `normalizeFollowUp`):
 *   - fenced code blocks (``` or ~~~, even unterminated) and inline `code` are removed,
 *     so "no" / "wrong" / "undo" inside pasted code or logs does not count;
 *   - quoted lines ("> ...") and double-quoted spans ("..." / “...”) are removed, so
 *     `rename the button to "Undo"` is not a correction;
 *   - Claude Code placeholders like "[Pasted text #1 +40 lines]" and "[Image #1]" are removed;
 *   - lower-cased, curly apostrophes straightened, whitespace collapsed,
 *     common apostrophe-less contractions repaired ("doesnt" -> "doesn't");
 *   - chat style evened out: letters repeated 3+ times squeezed to 2 ("brooo" -> "broo",
 *     "proceeed" -> "proceed"), shorthand expanded (CHAT_SHORTHAND: "u" -> "you",
 *     "pls"/"pleasee" -> "please", "nahh" -> "nah"), and address words removed
 *     (ADDRESS_WORD_RE: "bro", "broo", "man", "mann", "dude", "bruh"). Removing "man"
 *     also removes the noun ("the man in the photo"); that has not mattered for
 *     classification, but it does show in `normalized`.
 *
 * Order: correction markers first, then option picks ("1", "option 2"), then
 * acknowledgements. An acknowledgement prompt is a continuation when it has at most
 * CONTINUATION_MAX_WORDS words, at most CONTINUATION_MAX_REMAINDER_WORDS words remain
 * after the leading acknowledgement(s) ("sure, use postgres"), and no NEW_GOAL_PATTERNS
 * match ("ok now add X", "great, also update the README", "yes, add tests").
 *
 * Decisions worth knowing:
 *   - "don't forget to also add tests" is NOT a correction: it is an additive
 *     instruction, not dissatisfaction with what was done. Only "don't do ..." /
 *     "do not do ..." count; "don't change X" / "don't touch X" do not (they are as
 *     often pre-emptive instructions as complaints).
 *   - "again" only counts next to a failure word ("it fails again", "broken again",
 *     "same error again"); "do it again" / "run the tests again" do not.
 *   - A leading "no" counts only when followed by punctuation, end of text, or a
 *     word that typically starts a rebuttal ("no that's...", "no, use..."); "no tests
 *     exist yet" does not. "no problem", "no worries", "no need", "no thanks",
 *     "nothing else", "not a problem" are removed before matching.
 *   - If the caller says the assistant's last message asked a question
 *     (`ctx.assistantAskedQuestion`), a bare leading "no" is an ANSWER, not a
 *     correction ("Should I also update the docs?" -> "no"), and any short
 *     (<= CONTINUATION_MAX_WORDS) reply without new-goal markers is a continuation
 *     ("use postgres").
 *   - Text that is empty after stripping (e.g. only a pasted code block / log) is a
 *     'continuation': it is almost always "here is the output" for the current goal.
 *     It is NOT counted as a correction even though a pasted stack trace usually
 *     means "still broken" — we cannot tell.
 *
 * Blunt quality complaints count as corrections: negative judgments after "is"/"looks"
 * ("it is shit", "looks total ai", "looks too blocky"; not "so it doesn't look ai"), "not good"/"not great",
 * "same as before", "ai slop" (not "less/no/non/anti ai slop"), "the problem is", "what is this?" (not "what is this
 * file for?"), "this is X ... I want it Y" (not "this is how I want it"), swearing (except "holy shit" / "the shit").
 *
 * Known failure modes:
 *   - Scope complaints without a marker are missed: "only review please, nothing more".
 *   - Bare bug reports are 'new_goal' by design: "the screen is black", "right now the
 *     app crashes on start" (they read the same whether Claude caused them or not).
 *   - "the problem is ..." / "this is X, I want it Y" opening a brand-new request in a
 *     follow-up is counted as a correction.
 *   - Polite or indirect dissatisfaction is missed: "hmm, I'd rather use tabs",
 *     "use X instead", "actually, let's keep the old name", "can you make it smaller".
 *   - Unfenced pasted logs/errors containing "error ... again", "wrong", "failed again"
 *     are counted as corrections.
 *   - "what's wrong with X?" is excluded, but "something is wrong with the parser,
 *     look at it" as an opening of a new investigation counts as a correction.
 *   - Short instructions without an acknowledgement ("run the tests again",
 *     "commit it") are 'new_goal' unless the assistant just asked a question.
 *   - Non-English prompts are almost always 'new_goal'.
 */

export type FollowUpKind = 'correction' | 'continuation' | 'new_goal';

export interface FollowUpContext {
  /** True when the assistant's most recent message (before this prompt) ended with a question. */
  assistantAskedQuestion?: boolean;
}

export interface FollowUpExplanation {
  kind: FollowUpKind;
  /** Names of the correction markers that matched (empty unless kind is 'correction' or a leading "no" was overridden). */
  correctionMarkers: string[];
  /** Why it was classified as it was, for debugging/tests. */
  reason: string;
  /** The normalized text that was matched against. */
  normalized: string;
}

/** Maximum word count for an acknowledgement-style prompt to count as a continuation. */
export const CONTINUATION_MAX_WORDS = 8;

/**
 * Phrases removed before correction matching because they contain a correction-looking
 * word but are not complaints.
 */
export const NON_CORRECTION_PHRASES: readonly string[] = [
  'no problem',
  'no problemo',
  'no prob',
  'no probs',
  'no worries',
  'no rush',
  'no hurry',
  'no need',
  'no thanks',
  'no thank you',
  'no further',
  'no more questions',
  'no idea',
  'nothing else',
  'not a problem',
  "that's not a problem",
  'not an issue',
  "that's not an issue",
  'not bad',
  "don't forget",
  'do not forget',
  "don't worry",
  'whether or not',
  'or not',
  'if not',
];

/** Words that, at the very start of the prompt, signal a rebuttal. "no"/"nope"/"nah" have extra rules. */
export const CORRECTION_LEADING_WORDS: readonly string[] = ['no', 'nope', 'nah', 'wrong', 'stop', 'undo', 'revert'];

/** Words that may follow a leading "no" (besides punctuation/end) for it to count as a rebuttal. */
export const LEADING_NO_FOLLOWERS: readonly string[] = [
  'that', "that's", 'this', "this's", 'it', "it's", 'you', 'i', 'we', 'the', 'not', "don't", 'do', 'dont',
  'wait', 'stop', 'please', 'actually', 'use', 'just', 'wrong', 'no', 'nope', 'undo', 'revert', 'go',
  'leave', 'keep', 'put', 'change', 'why', 'what', 'thats', 'its', 'man', 'dude', 'stupid', 'bad', 'never',
];

/** Plain phrases matched anywhere (word-bounded) in the normalized text. */
export const CORRECTION_PHRASES: readonly string[] = [
  // "that's not ..."
  "that's not",
  'that is not',
  "that isn't",
  "this isn't",
  'this is not',
  "it's not what",
  'not like that',
  'not what i asked',
  'not what i wanted',
  'not what i meant',
  'not what i expected',
  'not what i said',
  'not what i requested',
  // explicit wrongness
  "that's incorrect",
  'that is incorrect',
  'incorrect',
  // broken / not working
  'you broke',
  "you've broken",
  'you have broken',
  'broke it',
  'broke everything',
  'broke the',
  'broke my',
  "it's broken",
  'is broken now',
  'now broken',
  'broken now',
  "doesn't work",
  'does not work',
  "didn't work",
  'did not work',
  "isn't working",
  'is not working',
  'not working',
  "doesn't compile",
  "won't compile",
  "doesn't build",
  "didn't fix",
  'did not fix',
  "doesn't fix",
  "didn't help",
  'not fixed',
  // blame / reminders
  'why did you',
  "why didn't you",
  'why would you',
  'why are you',
  'why have you',
  'why is it still',
  'why does it still',
  'i said',
  'as i said',
  'like i said',
  'i told you',
  'i asked you to',
  'i asked for',
  "i didn't ask",
  'i did not ask',
  'i never asked',
  'you forgot',
  'you missed',
  "you didn't",
  'you did not',
  "you haven't",
  'you ignored',
  // don't do
  "don't do",
  'do not do',
  // undo / revert with an object
  'change it back',
  'put it back',
  'revert back',
  // blunt quality complaints
  'not good',
  'not great',
  'not real',
  'not realistic',
  'same as before',
  'same as earlier',
  'the problem is',
  'the issue is',
  // repeated instructions
  'i am saying',
  "i'm saying",
  'i keep saying',
  'i keep telling',
  'i already said',
  'i already told',
];

/** Lookbehind that skips a judgment stated as a goal: "so it doesn't look ai", "should not look cheap". */
const NOT_NEGATED = "(?<!\\b(?:not|doesn't|don't|won't|isn't|never|shouldn't|wouldn't|no longer)\\s)";

/** Words that may sit between "is"/"looks" and a negative judgment ("looks too like blocky"). */
export const JUDGMENT_MODIFIERS: readonly string[] = [
  'so', 'very', 'really', 'too', 'kinda', 'kind of', 'total', 'totally', 'just', 'super', 'pretty', 'like', 'still', 'a bit', 'bit',
];

/** Negative judgments that, after "is"/"looks"/"feels", mark a complaint ("it is shit", "looks blocky"). */
export const NEGATIVE_JUDGMENTS: readonly string[] = [
  'shit\\w*', 'crap\\w*', 'bad', 'ugly', 'terrible', 'awful', 'horrible', 'trash', 'garbage', 'cheap', 'fake',
  'blocky', 'generic', 'cartoon\\w*', 'cartton\\w*', 'weird', 'boring', 'plain', 'cropped', 'messy', 'cluttered',
];

export interface MarkerPattern {
  name: string;
  re: RegExp;
}

/** Patterned markers matched against the normalized text. */
export const CORRECTION_PATTERNS: readonly MarkerPattern[] = [
  {
    name: 'leading_no',
    re: new RegExp(
      `^(?:no+|nope|nah)(?:$|\\s*[,.!;:?\\u2014\\u2013]|\\s+(?:${LEADING_NO_FOLLOWERS.map(escapeRe).join('|')})\\b)`,
    ),
  },
  { name: 'leading_nope', re: /^(?:nope|nah)\b/ },
  {
    name: 'wrong',
    re: /(?<!\b(?:what's|what is|whats|nothing|nothing is|anything|anything is|there anything)\s)\bwrong\b/,
  },
  { name: 'leading_stop', re: /^stop(?:$|\s*[,.!;:—]|\s+(?:it|that|this|please|now|right now)\b|\s+\w+ing\b)/ },
  {
    name: 'stop_doing',
    re: /\b(?:please stop|stop (?:doing|changing|adding|removing|touching|editing|modifying|deleting|creating|making|using|it|that|this))\b/,
  },
  { name: 'leading_undo_revert', re: /^(?:undo|revert|roll ?back)\b/ },
  {
    name: 'undo_revert',
    re: /\b(?:(?:please|pls|can you|could you|you should|just|now) (?:undo|revert|roll back)\b|(?:undo|revert|roll back) (?:that|this|it|those|these|your|the|what you|everything|all of)\b)/,
  },
  {
    name: 'still_failing',
    re: /\bstill (?:doesn't|does not|don't|do not|isn't|is not|not|no|fail\w*|broken|crash\w*|error\w*|get|getting|see|seeing|shows?|showing|happen\w*|wrong|the same|there|has|have|missing|empty|throws?|throwing|returns?|returning|hangs?|hanging)\b/,
  },
  {
    name: 'failed_again',
    re: /\b(?:fail(?:s|ed|ing)?|broke|broken|error(?:s|ed)?|crash(?:es|ed|ing)?|same (?:error|issue|problem|thing|bug)|happen(?:s|ed|ing)?|wrong|not working|doesn't work)\b(?:\s+\S+){0,3}?\s+again\b/,
  },
  { name: 'same_error', re: /\bsame (?:error|issue|problem|bug|failure|exception)\b/ },
  {
    name: 'negative_judgment',
    re: new RegExp(
      `${NOT_NEGATED}\\b(?:is|are|looks?|looking|it's|that's|feels?|seems?)\\s+(?:(?:${JUDGMENT_MODIFIERS.join('|')})\\s+){0,3}(?:${NEGATIVE_JUDGMENTS.join('|')})\\b`,
    ),
  },
  {
    name: 'looks_ai',
    re: new RegExp(`${NOT_NEGATED}\\b(?:looks?|looking|feels?|seems?)\\s+(?:(?:${JUDGMENT_MODIFIERS.join('|')})\\s+){0,3}ai\\b`),
  },
  { name: 'profanity', re: /(?<!\b(?:holy|the) )\b(?:shit\w*|crap|crappy|wtf|ffs|sucks)\b/ },
  { name: 'what_is_this', re: /\bwhat (?:the (?:hell|heck|fuck) )?is this(?=[\s?!.]*(?:$|(?:i|you|shit|crap)\b))/ },
  { name: 'not_visible', re: /\bnot (?:vis\w*ble|showing|appearing|loading|rendering|displaying)\b/ },
  { name: 'ai_slop', re: /(?<!\b(?:not|no|non|less|anti|without|zero)[\s-]+(?:\w+\s+)?)\bai[\s-]+slop\b/ },
  { name: 'is_x_want_y', re: /\b(?:this|it|that)(?:'s| is| looks| feels)\b(?! how\b)[^.!?]{0,60}?\bi (?:want|need) (?:it|this|that)\b/ },
];

/** Acknowledgement phrases that, at the start of a short prompt, make it a continuation. */
export const CONTINUATION_PHRASES: readonly string[] = [
  'yes', 'yeah', 'yep', 'yup', 'ya', 'y', 'sure', 'ok', 'okay', 'k', 'kk', 'alright', 'all right', 'fine',
  'go ahead', 'go for it', 'go on', 'continue', 'proceed', 'do it', 'do that', 'keep going', 'carry on',
  'looks good', 'look good', 'looks great', 'lgtm', 'sgtm', 'thanks', 'thank you', 'thx', 'ty', 'perfect',
  'great', 'nice', 'cool', 'awesome', 'excellent', 'sounds good', 'sounds great', 'good', 'good job',
  'nice work', 'well done', 'correct', 'exactly', 'agreed', 'agree', 'approved', 'approve',
  'ship it', 'next', 'done', 'works', 'it works', 'that works', 'works now', 'all good', 'makes sense',
  'got it', 'no problem', 'no worries', 'nothing else', "that's all", "that's it", "that's fine",
  'fine by me', 'please do', 'please continue', 'please proceed', 'yes please',
];

/** Patterns that mark a short prompt as picking one of the assistant's offered options. */
export const CHOICE_PATTERNS: readonly MarkerPattern[] = [
  { name: 'number', re: /^(?:(?:option|choice|number|approach|#)\s*)?\d{1,2}(?:\s+(?:please|pls|thanks))?$/ },
  { name: 'letter', re: /^(?:option|choice|approach)\s+[a-e](?:\s+(?:please|pls|thanks))?$/ },
  { name: 'bare_letter', re: /^\(?[a-e]\)?$/ },
  {
    name: 'ordinal',
    re: /^(?:(?:let's go with|go with|use|i'll take|take)\s+)?(?:the\s+)?(?:first|second|third|fourth|last|1st|2nd|3rd|4th|former|latter)(?:\s+(?:one|option|approach|choice|plan))?(?:\s+(?:please|pls))?$/,
  },
  { name: 'both', re: /^(?:both|all of them|all three|both of them)(?:\s+(?:please|pls))?$/ },
];

/** Verbs that, with a non-pronoun object, turn an acknowledgement into a new instruction ("ok, now add tests"). */
export const NEW_GOAL_VERBS: readonly string[] = [
  'add', 'create', 'implement', 'write', 'build', 'make', 'refactor', 'fix', 'update', 'change', 'remove',
  'delete', 'rename', 'move', 'install', 'setup', 'set up', 'migrate', 'deploy', 'convert', 'replace',
  'extract', 'investigate', 'look at', 'check', 'explain', 'document',
];

/** Words that may follow a NEW_GOAL_VERB without making it a new goal ("yes, fix it"). */
export const NEW_GOAL_VERB_PRONOUNS: readonly string[] = [
  'it', 'that', 'this', 'them', 'those', 'these', 'the plan', 'the changes', 'the change', 'the fix',
  'everything', 'all', 'as planned', 'as suggested', 'as proposed', 'accordingly', 'please',
];

/** Patterns that make a prompt a new goal even when it starts with an acknowledgement. */
export const NEW_GOAL_PATTERNS: readonly MarkerPattern[] = [
  { name: 'now_also', re: /\b(?:now|also|additionally|another|plus|after that|and then)\s+\w+/ },
  {
    name: 'imperative_with_object',
    re: new RegExp(
      `\\b(?:${NEW_GOAL_VERBS.map(escapeRe).join('|')})\\b(?!\\s+(?:${NEW_GOAL_VERB_PRONOUNS.map(escapeRe).join('|')})\\b)\\s+[a-z0-9]`,
    ),
  },
  { name: 'request', re: /\b(?:can you|could you|would you|please|i want|i need|let's|lets)\s+(?!continue|proceed|go ahead|go with|do it|do that|keep going)\w+\s+\w+/ },
];

const CONTRACTIONS: Record<string, string> = {
  doesnt: "doesn't",
  dont: "don't",
  didnt: "didn't",
  isnt: "isn't",
  wasnt: "wasn't",
  wont: "won't",
  cant: "can't",
  thats: "that's",
  whats: "what's",
  youve: "you've",
  havent: "haven't",
  arent: "aren't",
  shouldnt: "shouldn't",
  couldnt: "couldn't",
  wouldnt: "wouldn't",
  ive: "i've",
  lets: "let's",
};

/** Chat shorthand expanded before matching. Keys are whole words after letter-squeezing. */
export const CHAT_SHORTHAND: Record<string, string> = {
  u: 'you',
  ur: 'your',
  pls: 'please',
  plz: 'please',
  pleas: 'please',
  pleasee: 'please',
  plss: 'please',
  plzz: 'please',
  nahh: 'nah',
  noo: 'no',
};

/** Address words removed before matching ("bro", "broo", "brro", "bruh", "man", "mann", "mna", "dude"). */
export const ADDRESS_WORD_RE = /\b(?:b+r+o+h?|bru+h+|m+a+n+|mna|dude+)\b[,!]*/g;

/** Go-ahead words matched even when misspelled (edit distance <= FUZZY_MAX_DISTANCE): "cotniue", "continu". */
export const FUZZY_CONTINUATION_WORDS: readonly string[] = ['continue', 'proceed'];
export const FUZZY_MAX_DISTANCE = 2;
const FUZZY_MIN_LENGTH = 5;

/** Optimal-string-alignment edit distance (insert, delete, substitute, swap adjacent). */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

function fuzzyContinuationWord(word: string): boolean {
  if (word.length < FUZZY_MIN_LENGTH) return false;
  return FUZZY_CONTINUATION_WORDS.some((w) => word[0] === w[0] && editDistance(word, w) <= FUZZY_MAX_DISTANCE);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseRe(phrase: string): RegExp {
  return new RegExp(`(?:^|[^a-z0-9'])${escapeRe(phrase)}(?=$|[^a-z0-9'])`);
}

const CORRECTION_PHRASE_RES = CORRECTION_PHRASES.map((p) => ({ name: p, re: phraseRe(p) }));
// Longest first so "no thank you" is removed before "no thanks" could partially match, etc.
const NON_CORRECTION_RES = [...NON_CORRECTION_PHRASES]
  .sort((a, b) => b.length - a.length)
  .map((p) => new RegExp(`(^|[^a-z0-9'])${escapeRe(p)}(?=$|[^a-z0-9'])`, 'g'));
const CONTINUATION_SORTED = [...CONTINUATION_PHRASES].sort((a, b) => b.length - a.length);

/**
 * Strip code, quotes and placeholders; lower-case; normalize apostrophes and whitespace.
 * Exported for tests and for anyone who wants to see what the classifier sees.
 */
export function normalizeFollowUp(text: string): string {
  let t = text;
  t = t.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  t = t.replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ');
  t = t.replace(/`[^`\n]*`/g, ' ');
  t = t
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  t = t.replace(/"[^"\n]*"/g, ' ').replace(/“[^”\n]*”/g, ' ');
  t = t.replace(/\[(?:pasted text|image)[^\]]*\]/gi, ' ');
  t = t.replace(/[‘’ʼ]/g, "'");
  t = t.toLowerCase();
  t = t.replace(/([a-z])\1{2,}/g, '$1$1');
  t = t.replace(/\b[a-z]+\b/g, (w) => CONTRACTIONS[w] ?? CHAT_SHORTHAND[w] ?? w);
  t = t.replace(ADDRESS_WORD_RE, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function wordsOf(t: string): string[] {
  return t
    .replace(/[^a-z0-9'#\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function stripLeadingPunct(t: string): string {
  return t.replace(/^[\s,.!;:?—–-]+/, '');
}

function correctionMarkers(norm: string): string[] {
  let t = norm;
  for (const re of NON_CORRECTION_RES) t = t.replace(re, '$1 ');
  t = stripLeadingPunct(t.replace(/\s+/g, ' ').trim());
  const hits: string[] = [];
  for (const p of CORRECTION_PATTERNS) if (p.re.test(t)) hits.push(p.name);
  for (const p of CORRECTION_PHRASE_RES) if (p.re.test(t)) hits.push(p.name);
  return hits;
}

/** Max words left over after the leading acknowledgement(s) for a prompt to stay a continuation ("yes, use postgres"). */
export const CONTINUATION_MAX_REMAINDER_WORDS = 4;

const ACK_FILLER_RE = /^(?:please|pls|oh|ah|hmm|um|well|and|so|then|but|ok so)\b[\s,!.;:-]*/;

/**
 * Consume leading acknowledgement phrases (and fillers between them).
 * Returns null if the text does not start with an acknowledgement, else the remainder.
 */
function consumeAcks(t: string): string | null {
  let s = t;
  let consumed = false;
  for (let guard = 0; guard < 20; guard++) {
    s = s.replace(/^[\s,!.;:-]+/, '');
    const filler = ACK_FILLER_RE.exec(s);
    if (filler && filler[0].length > 0 && filler[0].length < s.length) {
      s = s.slice(filler[0].length);
      continue;
    }
    const loose = /^(?:y+e+[sp]+|o+k+(?:a+y+)?)(?=$|[^a-z0-9'])/.exec(s);
    if (loose) {
      s = s.slice(loose[0].length);
      consumed = true;
      continue;
    }
    const firstWord = /^[a-z]+(?=$|[^a-z0-9'])/.exec(s);
    if (firstWord && fuzzyContinuationWord(firstWord[0])) {
      s = s.slice(firstWord[0].length);
      consumed = true;
      continue;
    }
    const hit = CONTINUATION_SORTED.find((p) => s === p || (s.startsWith(p) && /[^a-z0-9']/.test(s.charAt(p.length))));
    if (hit === undefined) break;
    s = s.slice(hit.length);
    consumed = true;
  }
  return consumed ? s.replace(/^[\s,!.;:-]+/, '').trim() : null;
}

function hasNewGoalMarker(t: string): string | null {
  for (const p of NEW_GOAL_PATTERNS) if (p.re.test(t)) return p.name;
  return null;
}

/** Classify with an explanation of what matched. */
export function explainFollowUp(text: string, ctx: FollowUpContext = {}): FollowUpExplanation {
  const normalized = normalizeFollowUp(text);
  if (normalized.replace(/[^a-z0-9]/g, '') === '') {
    return { kind: 'continuation', correctionMarkers: [], reason: 'empty after stripping code/quotes', normalized };
  }

  let markers = correctionMarkers(normalized);
  if (ctx.assistantAskedQuestion) {
    // A leading "no"/"nope" right after a question is an answer, not a complaint.
    const rest = markers.filter((m) => m !== 'leading_no' && m !== 'leading_nope');
    if (rest.length === 0 && markers.length > 0) {
      markers = [];
    }
  }
  if (markers.length > 0) {
    return { kind: 'correction', correctionMarkers: markers, reason: `correction markers: ${markers.join(', ')}`, normalized };
  }

  const plain = normalized.replace(/[!.?,;:\s]+$/, '');
  const wordCount = wordsOf(plain).length;

  for (const c of CHOICE_PATTERNS) {
    if (c.re.test(plain)) {
      return { kind: 'continuation', correctionMarkers: [], reason: `choice: ${c.name}`, normalized };
    }
  }

  const goal = hasNewGoalMarker(plain);
  if (wordCount <= CONTINUATION_MAX_WORDS && goal === null) {
    const remainder = consumeAcks(plain);
    if (remainder !== null && wordsOf(remainder).length <= CONTINUATION_MAX_REMAINDER_WORDS) {
      return { kind: 'continuation', correctionMarkers: [], reason: 'short acknowledgement', normalized };
    }
    if (ctx.assistantAskedQuestion) {
      return { kind: 'continuation', correctionMarkers: [], reason: 'short answer to an assistant question', normalized };
    }
  }
  return {
    kind: 'new_goal',
    correctionMarkers: [],
    reason: goal !== null ? `new-goal marker: ${goal}` : wordCount > CONTINUATION_MAX_WORDS ? 'long prompt' : 'not an acknowledgement',
    normalized,
  };
}

/**
 * Classify a follow-up prompt. English-only heuristic; see the file header for rules
 * and known failure modes.
 */
export function classifyFollowUp(text: string, ctx: FollowUpContext = {}): FollowUpKind {
  return explainFollowUp(text, ctx).kind;
}
