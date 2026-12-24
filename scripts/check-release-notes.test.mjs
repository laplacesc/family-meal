import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseTitle } from './check-release-notes.mjs';

const notes = (sections, heading = '# v1.2.3 — 2026-12-24') => `${heading}\n\n${sections}`;

test('returns the title of valid notes', () => {
  assert.equal(releaseTitle(notes('## 修复\n- a\n\n## 贡献者\nb\n'), 'v1.2.3'), 'v1.2.3 — 2026-12-24');
});

for (const [name, text, message] of [
  ['another tag', notes('## 修复\n- a\n\n## 贡献者\nb', '# v1.2.4 — 2026-12-24'), /must start with/],
  ['a malformed date', notes('## 修复\n- a\n\n## 贡献者\nb', '# v1.2.3 — 2026-12'), /must start with/],
  ['sections out of order', notes('## 修复\n- a\n\n## 升级\n- b\n\n## 贡献者\nc'), /sections must be/],
  ['an unknown section', notes('## 下载\n- a\n\n## 贡献者\nb'), /sections must be/],
  ['an empty section', notes('## 修复\n\n## 贡献者\nb'), /section 修复 is empty/],
]) {
  test(`rejects ${name}`, () => assert.throws(() => releaseTitle(text, 'v1.2.3'), message));
}
