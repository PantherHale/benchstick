import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFollowUp,
  explainFollowUp,
  normalizeFollowUp,
  CORRECTION_PHRASES,
  CORRECTION_PATTERNS,
  CONTINUATION_PHRASES,
  NON_CORRECTION_PHRASES,
} from '../../src/signals/corrections.ts';

function expectAll(kind: 'correction' | 'continuation' | 'new_goal', texts: string[], ctx = {}) {
  for (const t of texts) {
    const e = explainFollowUp(t, ctx);
    assert.equal(e.kind, kind, `${JSON.stringify(t)} -> ${e.kind} (${e.reason}; normalized=${JSON.stringify(e.normalized)})`);
  }
}

describe('classifyFollowUp: corrections', () => {
  it('detects strong leading markers', () => {
    expectAll('correction', [
      'no',
      'No.',
      'no!!',
      'No, that is the wrong file',
      'no that breaks the build',
      'nope',
      'Nope, try something else',
      'nah, not like that',
      'Wrong.',
      'wrong file',
      'stop',
      'STOP!',
      'stop changing the tests',
      'undo that',
      'Revert',
      'revert your last change',
      'roll back the migration change',
    ]);
  });

  it('detects phrases anywhere in the prompt', () => {
    expectAll('correction', [
      "That's not what I asked for",
      'thats not right',
      'This is not what I wanted, use the existing helper',
      'not like that, put it in the header',
      'Please undo the last edit',
      'can you revert those changes',
      'you broke the login page',
      'It is still broken',
      "it still doesn't render",
      'still doesnt work',
      'the tests still fail',
      'still getting the same 500',
      "It doesn't work",
      'didnt work',
      'it is not working',
      'why did you delete the config?',
      'Why would you add a dependency for that',
      "don't do that",
      'do not do it that way',
      'I said use pnpm',
      'I told you not to touch the migrations',
      'like I said, the port is 8080',
      'it fails again',
      'the build is broken again',
      'getting the same error',
      "that's incorrect",
      'the regex is incorrect',
      'you forgot the closing tag',
      'you missed a case in the switch',
      "you didn't update the docs",
      'put it back the way it was',
    ]);
  });

  it('records which markers matched', () => {
    const e = explainFollowUp('No, you broke it again');
    assert.equal(e.kind, 'correction');
    assert.ok(e.correctionMarkers.includes('leading_no'));
    assert.ok(e.correctionMarkers.includes('you broke'));
  });

  it('handles curly apostrophes', () => {
    assert.equal(classifyFollowUp('that’s not what I meant'), 'correction');
    assert.equal(classifyFollowUp('it doesn’t work'), 'correction');
  });
});

describe('classifyFollowUp: false positives that must NOT be corrections', () => {
  it('no problem / no worries / nothing else / not a problem', () => {
    for (const t of ['no problem', 'No worries!', 'nothing else', 'no problem, thanks', "that's not a problem", 'no worries, take your time']) {
      assert.notEqual(classifyFollowUp(t), 'correction', t);
    }
  });

  it('words containing "no" or "know"', () => {
    for (const t of [
      'now add a dark mode toggle',
      'I know, go ahead',
      'note: the API is rate limited, add a backoff',
      'add a notification badge to the navbar',
      'nodes should be sorted by depth',
      'add a nonce to the CSP header',
    ]) {
      assert.notEqual(classifyFollowUp(t), 'correction', t);
    }
  });

  it('"no" not followed by a rebuttal word', () => {
    assert.notEqual(classifyFollowUp('no tests exist for the parser yet, write some'), 'correction');
    assert.notEqual(classifyFollowUp('No need to add tests for this one'), 'correction');
    assert.notEqual(classifyFollowUp('no-op handlers should be removed from the router'), 'correction');
  });

  it('"don\'t forget to also add tests" is an instruction, not a correction (documented choice)', () => {
    assert.equal(classifyFollowUp("don't forget to also add tests"), 'new_goal');
    assert.equal(classifyFollowUp('do not forget to update the changelog'), 'new_goal');
  });

  it('ignores markers inside fenced code blocks and inline code', () => {
    assert.notEqual(
      classifyFollowUp('add this function:\n```js\nif (!ok) throw new Error("wrong input, no retry");\n// undo stack\n```'),
      'correction',
    );
    assert.notEqual(classifyFollowUp('rename `undoLastChange` to `revertLastChange`'), 'correction');
    assert.notEqual(classifyFollowUp('add an `isWrong` flag to the response'), 'correction');
  });

  it('ignores markers inside quotes', () => {
    assert.notEqual(classifyFollowUp('make the button say "Undo" instead of "Back"'), 'correction');
    assert.notEqual(classifyFollowUp('> no, it is wrong\nreply to this review comment politely'), 'correction');
    assert.notEqual(classifyFollowUp('change the toast to “Something went wrong”'), 'correction');
  });

  it('undo/revert/stop/again as features or neutral words', () => {
    for (const t of [
      'implement undo and redo in the editor',
      'add a stop button to the player',
      'stop the dev server and start it on port 4000',
      'run the tests again',
      'do it again for the other two endpoints',
      "what's wrong with this function? it returns null for empty arrays",
      'is there anything wrong with my tsconfig?',
    ]) {
      assert.notEqual(classifyFollowUp(t), 'correction', t);
    }
  });

  it('a bare "no" answering an assistant question is not a correction', () => {
    assert.equal(classifyFollowUp('no', { assistantAskedQuestion: true }), 'continuation');
    assert.equal(classifyFollowUp('nope, leave the docs', { assistantAskedQuestion: true }), 'continuation');
    // but a real complaint still is, even after a question
    assert.equal(classifyFollowUp("no, that's not what I asked", { assistantAskedQuestion: true }), 'correction');
    assert.equal(classifyFollowUp('it still fails', { assistantAskedQuestion: true }), 'correction');
  });
});

describe('classifyFollowUp: continuations', () => {
  it('short acknowledgements and go-aheads', () => {
    expectAll('continuation', [
      'yes',
      'Yes!',
      'yesss',
      'ok',
      'OK.',
      'okay',
      'go ahead',
      'Go ahead and do it',
      'continue',
      'please continue',
      'proceed',
      'do it',
      'looks good',
      'LGTM',
      'thanks',
      'thank you!',
      'perfect',
      'great, thanks',
      'sounds good',
      'yes please',
      'ok thanks, looks good',
      'yes, fix it',
      'sure, use postgres',
      'yep, implement the plan',
      'no problem',
      'nothing else',
    ]);
  });

  it('option picks', () => {
    expectAll('continuation', ['1', '2.', 'option 2', 'Option B', '#3', 'b', 'the second one', 'first', "let's go with the second option", 'both']);
  });

  it('empty after stripping code (pasted output) is a continuation', () => {
    assert.equal(classifyFollowUp('```\nTypeError: x is undefined\n```'), 'continuation');
    assert.equal(classifyFollowUp(''), 'continuation');
  });

  it('short answers to an assistant question', () => {
    assert.equal(classifyFollowUp('use postgres', { assistantAskedQuestion: true }), 'continuation');
    assert.equal(classifyFollowUp('use postgres'), 'new_goal');
  });
});

describe('classifyFollowUp: new goals', () => {
  it('acknowledgement plus a new instruction', () => {
    expectAll('new_goal', [
      'ok now add a dark mode toggle',
      'great, also update the README',
      'yes and then add tests for the parser',
      'thanks! can you add pagination to the list view',
      'ok, add rate limiting to the API',
    ]);
  });

  it('plain instructions and long prompts', () => {
    expectAll('new_goal', [
      'Add a CSV export to the reports page',
      'refactor the auth middleware to use async/await',
      'why is the homepage slow to load?',
      'yes, but before that I want you to look carefully at the database layer and explain the indexes',
      'right now the app crashes on start',
    ]);
  });

  it('a long new goal stays new_goal even with a question context', () => {
    assert.equal(
      classifyFollowUp('let us switch to the billing page and add a monthly invoice download button', { assistantAskedQuestion: true }),
      'new_goal',
    );
  });
});

describe('normalizeFollowUp and exported lists', () => {
  it('strips code, quotes, placeholders; lower-cases; repairs contractions', () => {
    assert.equal(normalizeFollowUp('Look at `foo()` and ```\nno\n``` THATS it [Pasted text #1 +40 lines]'), "look at and that's it");
    assert.equal(normalizeFollowUp('unterminated ```\nwrong stuff'), 'unterminated');
  });

  it('exports inspectable marker lists', () => {
    assert.ok(CORRECTION_PHRASES.includes('you forgot'));
    assert.ok(CORRECTION_PATTERNS.some((p) => p.name === 'leading_no'));
    assert.ok(CONTINUATION_PHRASES.includes('lgtm'));
    assert.ok(NON_CORRECTION_PHRASES.includes("don't forget"));
  });
});

describe('classifyFollowUp: informal, slangy and misspelled feedback (invented examples)', () => {
  it('detects blunt quality complaints with address words and stretched letters', () => {
    expectAll('correction', [
      'Bro that green is not good broo pick something warmer and bolder please .',
      'Nahh broo the shadow is shit man . ALso the menu should slide in from the leftplease',
      'Brooo the app looks total ai man . Like the gradients and all man . It is shit man',
      'Remove this man this looks shit  . Also man the logo is cut off',
      'Broo every card has the same layout and ai slop colors mann . I need u to change the layout',
      'So man it is good but not great yet .',
      'Please fix bakcend issues mann ok shit??',
    ]);
  });

  it('detects "same as before", "what is this", "the problem is", "not visible"', () => {
    expectAll('correction', [
      'Broo the chart is same as before and it is  not good man . It takes a lot of time to load man make it fast pleasee',
      'Bro now the button is just a grey box man what is this I want it rounded',
      'Bro the layout is really good but the problem is the icons look too like pixelated and not sharp . make them crisp',
      'But they are not visisble on the page man',
    ]);
  });

  it('detects "this is X, I want it Y" and repeated-instruction complaints', () => {
    expectAll('correction', [
      'Mna this is like comic style I want it clean looking serious one man',
      'Brro When I am saying u to do not run the build again man .',
      'Broo not for the header man I want it only where the cards already are man please revert the heaedr man',
    ]);
  });

  it('treats misspelled and slangy go-aheads as continuations', () => {
    expectAll('continuation', ['cotniue pleasee', 'contniue', 'continue man', 'continu bro', 'okk bro go ahead', 'yess man', 'proceeed pls']);
  });

  it('does not turn praise, neutral questions or normal instructions into corrections', () => {
    for (const t of [
      'this looks great man',
      'holy shit this looks amazing',
      'what is this file for?',
      'the man in the hero image should face left',
      'make the footer text more visible on mobile',
      'add a not found page',
      'it is good bro, now add the pricing section',
      'Please review pr 12 nicely',
      'the problem with caching here is interesting, explain it',
      'It should look premium and not Ai slop',
      'make the login page more advanced and less ai slop please',
      'Can u write me a short non ai slop intro email',
      "redesign the whole settings page so it doesn't look AI",
      'Here is the mockup. This is how I want it man',
    ]) {
      assert.notEqual(classifyFollowUp(t), 'correction', t);
    }
  });
});
