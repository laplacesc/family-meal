import { subscriptionsBodySchema } from '@family-meal/shared';
import type { NotificationType } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client';
import type { Access } from '../households/access';
import { subscriptionGrants } from './schema';

/** Upper bound on stored one-time grants per user and template; extra accepts are not banked. */
export const MAX_SUBSCRIPTION_GRANTS = 50;

export function registerNotificationRoutes(app: FastifyInstance, { db, access, templates }: {
  db: Database;
  access: Access;
  templates: Record<NotificationType, string>;
}) {
  app.get('/subscriptions/templates', { preHandler: access.requireUser }, () => ({ templates }));
  app.post('/subscriptions', { preHandler: access.requireUser }, async (request, reply) => {
    const { accepted } = subscriptionsBodySchema.parse(request.body);
    // Quota is per WeChat template, so types that share one template bank a single unit together.
    const templateIds = [...new Set(accepted.map(type => templates[type]))].sort();
    if (templateIds.length > 0) {
      await db.insert(subscriptionGrants)
        .values(templateIds.map(templateId => ({ userId: request.user.id, templateId, remaining: 1 })))
        // In ON DUPLICATE KEY UPDATE a bare column name is the existing row's value.
        .onDuplicateKeyUpdate({
          set: { remaining: sql`least(${subscriptionGrants.remaining} + 1, ${MAX_SUBSCRIPTION_GRANTS})` },
        });
    }
    return reply.code(204).send();
  });
}
