import { expect, it } from 'vitest';
import { loadConfig } from '../src/config';

it('names missing settings without printing supplied secrets', () => {
  const load = () => loadConfig({ WECHAT_APP_SECRET: 'sensitive-value' });
  expect(load).toThrow(/DATABASE_URL.*WECHAT_APP_ID.*CLOUD_STORAGE_BUCKET.*WECHAT_TEMPLATE_MEAL_CLAIMED/);
  expect(load).not.toThrow(/sensitive-value/);
});

it('rejects an unusable template field mapping and names it', () => {
  expect(() => loadConfig({ WECHAT_TEMPLATE_FIELDS: '{"meal_served":{"bogus":"x"}}' }))
    .toThrow(/WECHAT_TEMPLATE_FIELDS（WECHAT_TEMPLATE_FIELDS 无效：.*meal_served/);
});

it('accepts only mysql:// database URLs and never echoes the password', () => {
  const load = (url: string) => loadConfig({ DATABASE_URL: url });
  expect(() => load('postgres://postgres:pg-secret@127.0.0.1:5432/family_meal')).toThrow(/DATABASE_URL/);
  expect(() => load('postgres://postgres:pg-secret@127.0.0.1:5432/family_meal')).not.toThrow(/pg-secret/);
  // The mysql URL passes its own check: whatever is still missing must not be the database URL.
  expect(() => load('mysql://root:mysql@127.0.0.1:33069/family_meal')).not.toThrow(/DATABASE_URL/);
});
