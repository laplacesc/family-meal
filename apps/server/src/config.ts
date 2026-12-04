import { z } from 'zod';
import { parseTemplateFields } from './notifications/template-fields';

const required = z.string().trim().min(1);
const configSchema = z.object({
  // Cloud Run reaches the container on its own network interface; local `.env` sets 127.0.0.1.
  HOST: required.default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^mysql$/ }),
  WECHAT_APP_ID: required,
  WECHAT_APP_SECRET: required,
  // Only for message push to a public URL; Cloud Run's internal push carries no signature (design D10).
  WECHAT_EVENTS_TOKEN: required.optional(),
  // WeChat Cloud Run object storage bucket; credentials come from the open API at runtime.
  CLOUD_STORAGE_BUCKET: required.regex(/^[a-z0-9-]+-\d+$/),
  CLOUD_STORAGE_REGION: required.regex(/^[a-z0-9-]+$/),
  // Local development only: `getauth` answers inside Cloud Run, so a static key pair stands in elsewhere.
  CLOUD_STORAGE_SECRET_ID: required.optional(),
  CLOUD_STORAGE_SECRET_KEY: required.optional(),
  // Cloud Run sets http:// so WeChat APIs stay inside the container's open-API sidecar.
  WECHAT_API_BASE: z.url().default('https://api.weixin.qq.com').transform(value => value.replace(/\/+$/, '')),
  WECHAT_TEMPLATE_ORDER_REJECTED: required,
  WECHAT_TEMPLATE_MEAL_TIME_CHANGED: required,
  WECHAT_TEMPLATE_MEAL_CANCELLED: required,
  WECHAT_TEMPLATE_MEAL_SERVED: required,
  WECHAT_TEMPLATE_MEAL_CLAIMED: required,
  WECHAT_TEMPLATE_FIELDS: required.transform((value, ctx) => {
    try {
      return parseTemplateFields(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message });
      return z.NEVER;
    }
  }),
});

export function loadConfig(env: NodeJS.ProcessEnv) {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    // Custom issues carry messages that name keys only; built-in ones may echo the rejected value.
    const keys = [...new Set(result.error.issues.map(issue =>
      issue.code === 'custom' ? `${issue.path.join('.')}（${issue.message}）` : issue.path.join('.')))];
    throw new Error('环境变量缺失或无效：' + keys.join(', '));
  }
  return result.data;
}
