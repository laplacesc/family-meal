import { ERROR_CODES } from '@family-meal/shared';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/client';
import { AppError } from '../errors';
import type { Access } from '../households/access';
import type { Scheduler } from './index';

export const OUTBOX_JOB = 'send-outbox';
/** A tick asked for sooner than this after the previous one does nothing (design D7). */
export const TICK_MIN_INTERVAL_MS = 5 * 60 * 1000;
/** How long a send after a user's action waits for a tick that holds the lock. */
const SEND_AFTER_RESPONSE_WAIT_MS = 5000;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by a handler whose transaction enqueued notifications; sent once the response is out. */
    notificationsEnqueued: boolean;
  }
}

/** Marks that this request's committed changes left notifications in the outbox. */
export function flagNotifications(request: FastifyRequest) {
  request.notificationsEnqueued = true;
}

export interface NotificationFlush {
  /** Resolves once every send started by a finished response has ended; for tests and shutdown. */
  settled(): Promise<void>;
}

/**
 * Sends the outbox right after a response whose handler called `flagNotifications`, so a rejection or a start
 * of the meal reaches people without waiting for the next wake-up. Fastify applies hooks only to routes registered
 * after them: call this before registering the route modules.
 */
export function registerNotificationFlush(app: FastifyInstance, { scheduler, now }: {
  scheduler: Scheduler;
  now: () => Date;
}): NotificationFlush {
  const pending = new Set<Promise<void>>();
  app.decorateRequest('notificationsEnqueued', false);
  app.addHook('onResponse', (request, reply, done) => {
    // Only a response that succeeded means the enqueueing transaction committed.
    if (!request.notificationsEnqueued || reply.statusCode >= 400) return done();
    const send = scheduler.runJob(OUTBOX_JOB, now(), SEND_AFTER_RESPONSE_WAIT_MS).then(
      () => undefined,
      (error: unknown) => {
        // Still pending in the outbox; the next tick retries.
        request.log.warn({ errorType: error instanceof Error ? error.name : typeof error }, 'Sending notifications after response failed');
      },
    ).finally(() => pending.delete(send));
    pending.add(send);
    done();
  });
  return { settled: () => Promise.all(pending).then(() => undefined) };
}

/** Wake-up endpoints (design D7, D12). */
export function registerSchedulerRoutes(app: FastifyInstance, { db, scheduler, access, now }: {
  db: Database;
  scheduler: Scheduler;
  access: Access;
  now: () => Date;
}) {
  /**
   * Like `/healthz`, but also waits for the database to answer, which wakes a paused serverless database. The mini
   * program calls it on launch so the first real request finds both container and database warm.
   */
  app.get('/healthz/db', async (_request, reply) => {
    try {
      await db.execute(sql`SELECT 1`);
    } catch {
      return reply.code(503).send({ status: 'database unavailable' });
    }
    return { status: 'ok' };
  });

  /**
   * Called by the mini program when it starts, which does not wait for the answer. The work is done before
   * responding, as WeChat Cloud Run advises, so the instance cannot be scaled in mid-tick.
   */
  app.post('/internal/tick', { preHandler: access.requireUser }, async (request, reply) => {
    // Requests that did not come through callContainer carry no x-wx-source header.
    if (typeof request.headers['x-wx-source'] !== 'string') throw new AppError(403, ERROR_CODES.FORBIDDEN, '仅限小程序调用');
    try {
      const result = await scheduler.runTick(now());
      return reply.code(200).send({ status: result });
    } catch (error) {
      const jobs = error instanceof AggregateError ? error.errors.map((job: Error) => job.message) : [];
      request.log.error({ jobs }, 'Scheduler tick failed');
      return reply.code(200).send({ status: 'failed' });
    }
  });
}
