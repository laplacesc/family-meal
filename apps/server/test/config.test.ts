import { expect, it } from 'vitest';
import { loadConfig } from '../src/config';

it('names missing settings without printing supplied secrets', () => {
  const load = () => loadConfig({ WECHAT_APP_SECRET: 'sensitive-value' });
  expect(load).toThrow(/DATABASE_URL.*WECHAT_APP_ID.*COS_BUCKET.*WECHAT_TEMPLATE_MEAL_CLAIMED/);
  expect(load).not.toThrow(/sensitive-value/);
});

it('rejects an unusable template field mapping and names it', () => {
  expect(() => loadConfig({ WECHAT_TEMPLATE_FIELDS: '{"meal_served":{"bogus":"x"}}' }))
    .toThrow(/WECHAT_TEMPLATE_FIELDS（WECHAT_TEMPLATE_FIELDS 无效：.*meal_served/);
});
