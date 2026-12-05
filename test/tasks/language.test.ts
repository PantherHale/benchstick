import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage, englishHeuristicsApply, proseOf } from '../../src/tasks/language.ts';

test('English prompts', () => {
  for (const p of [
    'Can you fix the login button? It does not work on Safari.',
    'no, that is wrong, use the other function',
    'Please add tests for the parser and update the README.',
    'it still fails with the same error',
  ]) {
    assert.equal(detectLanguage(p), 'en', p);
  }
});

test('non-English prompts (Latin script and other scripts)', () => {
  for (const p of [
    'Bitte mach das nicht so, das ist falsch und funktioniert nicht',
    "Ce n'est pas bon, je veux une autre couleur pour le bouton",
    'No funciona, por favor arregla el botón con una solución mejor',
    'bhai yeh button kaam nahi kar raha hai, isko theek karo abhi',
    'ボタンが動かないので直してください',
    'кнопка не работает, исправь пожалуйста',
    'यह बटन काम नहीं कर रहा है',
  ]) {
    assert.equal(detectLanguage(p), 'other', p);
  }
});

test('too short or code-only is unknown', () => {
  assert.equal(detectLanguage('ok'), 'unknown');
  assert.equal(detectLanguage('lgtm'), 'unknown');
  assert.equal(detectLanguage('```\nconst x = 1;\n```'), 'unknown');
  assert.equal(detectLanguage(''), 'unknown');
});

test('code, paths and URLs do not decide the language', () => {
  // German prose with English code inside stays German.
  assert.equal(detectLanguage('Das funktioniert nicht, bitte ändern: ```js\nif (the && is) { return this }\n```'), 'other');
  const prose = proseOf('see /home/dev/app/src/index.ts and https://example.com/the/docs and `the code`');
  assert.ok(!prose.includes('/home/dev'));
  assert.ok(!prose.includes('example.com'));
  assert.ok(!prose.includes('the code'));
});

test('englishHeuristicsApply treats unknown as English', () => {
  assert.equal(englishHeuristicsApply('ok'), true);
  assert.equal(englishHeuristicsApply('fix the bug in the parser please'), true);
  assert.equal(englishHeuristicsApply('isko theek karo bhai, yeh kaam nahi kar raha'), false);
});
