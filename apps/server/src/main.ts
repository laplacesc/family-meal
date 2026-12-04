import type { NotificationType } from '@family-meal/shared';
import { buildApp } from './app';
import { loadConfig } from './config';
import { connectDb } from './db/client';
import { deleteUnusedImages, recheckPendingImages } from './dishes/images';
import { registerDishRoutes } from './dishes/routes';
import { registerWechatEvents } from './dishes/wechat-events';
import { deleteExpiredSessions } from './households/access';
import { registerHouseholdRoutes } from './households/routes';
import { expirePendingMeals, hasActiveMeals, registerMealRoutes } from './meals/routes';
import { sendOutboxJob } from './notifications/outbox';
import { registerNotificationRoutes } from './notifications/routes';
import { createCloudStorage } from './providers/cloud-storage';
import { createWechatProviders } from './providers/wechat';
import { registerReviewRoutes } from './reviews/routes';
import { createScheduler } from './scheduler';
import { OUTBOX_JOB, TICK_MIN_INTERVAL_MS, registerNotificationFlush, registerSchedulerRoutes } from './scheduler/routes';

const config = loadConfig(process.env);
const now = () => new Date();
const { db, pool } = connectDb(config.DATABASE_URL);
const wechat = createWechatProviders({
  appid: config.WECHAT_APP_ID,
  secret: config.WECHAT_APP_SECRET,
  apiBase: config.WECHAT_API_BASE,
});
const checker = wechat.contentChecker;
const storage = createCloudStorage({
  bucket: config.CLOUD_STORAGE_BUCKET,
  region: config.CLOUD_STORAGE_REGION,
  apiBase: config.WECHAT_API_BASE,
  secretId: config.CLOUD_STORAGE_SECRET_ID,
  secretKey: config.CLOUD_STORAGE_SECRET_KEY,
});
const templates: Record<NotificationType, string> = {
  order_rejected: config.WECHAT_TEMPLATE_ORDER_REJECTED,
  meal_time_changed: config.WECHAT_TEMPLATE_MEAL_TIME_CHANGED,
  meal_cancelled: config.WECHAT_TEMPLATE_MEAL_CANCELLED,
  meal_served: config.WECHAT_TEMPLATE_MEAL_SERVED,
  meal_claimed: config.WECHAT_TEMPLATE_MEAL_CLAIMED,
};

const HOUR_MS = 60 * 60 * 1000;

// Order matters: expiring meals enqueues notifications that the outbox job sends in the same tick.
const scheduler = createScheduler({
  db,
  minIntervalMs: TICK_MIN_INTERVAL_MS,
  jobs: [
    { name: 'recheck-images', run: at => recheckPendingImages({ db, storage, checker }, at).then(() => undefined) },
    { name: 'expire-meals', run: at => expirePendingMeals(db, at).then(() => undefined) },
    {
      name: OUTBOX_JOB,
      run: at => sendOutboxJob({ db, sender: wechat.subscribeSender, templates, fields: config.WECHAT_TEMPLATE_FIELDS, now: at }),
    },
    // Housekeeping only: both scan a whole table, and nothing waits on them.
    { name: 'delete-expired-sessions', everyMs: HOUR_MS, run: at => deleteExpiredSessions(db, at).then(() => undefined) },
    { name: 'delete-unused-images', everyMs: HOUR_MS, run: at => deleteUnusedImages({ db, storage }, at).then(() => undefined) },
  ],
});

const app = buildApp({ logger: true });
// Before the route modules: Fastify hooks only reach routes registered after them.
const flush = registerNotificationFlush(app, { scheduler, now });
const access = registerHouseholdRoutes(app, { db, auth: wechat.auth, checker, storage, now, hasActiveMeals });
registerSchedulerRoutes(app, { db, scheduler, access, now });
registerDishRoutes(app, { db, storage, checker, access, now });
registerWechatEvents(app, { db, token: config.WECHAT_EVENTS_TOKEN, appid: config.WECHAT_APP_ID });
registerMealRoutes(app, { db, checker, storage, access, now });
registerReviewRoutes(app, { db, checker, access, now });
registerNotificationRoutes(app, { db, access, templates });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void (async () => {
      await app.close();
      await flush.settled();
      await pool.end();
    })();
  });
}
await storage.ready();
await app.listen({ host: config.HOST, port: config.PORT });
