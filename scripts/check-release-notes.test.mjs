import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkReleaseNotes } from './check-release-notes.mjs';

test('accepts valid notes', () => {
  assert.doesNotThrow(() => checkReleaseNotes('## 修复\n- a\n\n## 贡献者\nb\n', 'v1.2.3'));
});

for (const [name, text, message] of [
  ['a version heading', '# v1.2.3\n\n## 修复\n- a\n\n## 贡献者\nb', /must start with/],
  ['sections out of order', '## 修复\n- a\n\n## 升级\n- b\n\n## 贡献者\nc', /sections must be/],
  ['an unknown section', '## 下载\n- a\n\n## 贡献者\nb', /sections must be/],
  ['an empty section', '## 修复\n\n## 贡献者\nb', /section 修复 is empty/],
]) {
  test(`rejects ${name}`, () => assert.throws(() => checkReleaseNotes(text, 'v1.2.3'), message));
}
