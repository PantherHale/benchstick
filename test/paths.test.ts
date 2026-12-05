import { test } from 'node:test';
import assert from 'node:assert/strict';
import { displayPath, isUnder, pathKey, pathSpeller, sameProject } from '../src/paths.ts';

test('pathKey: one key for every spelling of a Windows path; POSIX paths keep their case', () => {
  const key = 'c:/users/me/app';
  for (const p of ['C:\\Users\\Me\\App', 'c:\\users\\me\\app\\', 'C:/Users/Me/App/', '/c/Users/Me/App', '/mnt/c/Users/Me/App', 'C:\\Users\\Me\\x\\..\\App']) {
    assert.equal(pathKey(p), key, p);
  }
  assert.equal(pathKey('/home/Me/App/'), '/home/Me/App');
  assert.equal(pathKey('./src/a.ts'), 'src/a.ts');
  assert.equal(pathKey('\\\\server\\Share\\x'), '//server/share/x');
  assert.equal(pathKey('/'), '/');
});

test('isUnder: inside the folder or the folder itself; a sibling with the same prefix is not', () => {
  assert.equal(isUnder('C:\\Users\\Me\\App\\src\\a.ts', 'c:\\users\\me\\app'), true);
  assert.equal(isUnder('c:\\users\\me\\app', 'C:\\Users\\Me\\App\\'), true);
  assert.equal(isUnder('C:\\Users\\Me\\App-old\\a.ts', 'C:\\Users\\Me\\App'), false);
  assert.equal(isUnder('/home/me/App/a.ts', '/home/me/app'), false, 'Linux paths are case-sensitive');
  assert.equal(isUnder('C:\\x\\a.ts', 'C:\\'), true);
});

test('sameProject and the speller: one project per folder, shown with an upper-case drive', () => {
  assert.equal(sameProject('C:\\Users\\Me\\App', 'c:\\users\\me\\app'), true);
  assert.equal(sameProject('C:\\Users\\Me\\App', 'app'), true, 'by last folder name, without case on Windows');
  assert.equal(sameProject('/home/me/App', 'app'), false);
  assert.equal(sameProject(null, 'app'), false);
  assert.equal(displayPath('c:\\Users\\me'), 'C:\\Users\\me');
  const spell = pathSpeller();
  assert.equal(spell('c:\\Users\\Me\\App'), 'C:\\Users\\Me\\App');
  assert.equal(spell('C:\\users\\me\\app\\'), 'C:\\Users\\Me\\App', 'the first spelling seen wins');
  assert.equal(spell(null), null);
});
