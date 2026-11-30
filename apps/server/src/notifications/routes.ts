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
    const templateTypes = [...new Set(accepted)].sort();
    if (templateTypes.length > 0) {
      await db.insert(subscriptionGrants)
        .values(templateTypes.map(templateType => ({ userId: request.user.id, templateType, remaining: 1 })))
        .onConflictDoUpdate({
          target: [subscriptionGrants.userId, subscriptionGrants.templateType],
          set: { remaining: sql`least(${subscriptionGrants.remaining} + 1, ${MAX_SUBSCRIPTION_GRANTS})` },
        });
    }
    return reply.code(204).send();
  });
}
