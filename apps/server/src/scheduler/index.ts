import type { Pool } from 'pg';

const TICK_INTERVAL_MS = 60_000;
// Same key for every process connected to the app's database.
const SCHEDULER_LOCK_KEY = 0x46616d696c794d6en;

export interface SchedulerJob {
  name: string;
  run(now: Date): Promise<void>;
  /** Minimum time between runs of this job in this process; omitted runs it on every tick. */
  everyMs?: number;
}

export function createScheduler({ db, now, jobs, lockKey = SCHEDULER_LOCK_KEY }: {
  db: { $client: Pick<Pool, 'connect'> };
  now: () => Date;
  jobs: ReadonlyArray<SchedulerJob>;
  lockKey?: bigint;
}) {
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<boolean> | undefined;
  // A failed run counts too, so a broken job retries at its own pace rather than every tick.
  const lastRun = new Map<string, number>();
  const due = (job: SchedulerJob, at: Date) => {
    const last = lastRun.get(job.name);
    return job.everyMs === undefined || last === undefined || at.getTime() - last >= job.everyMs;
  };

  async function runTick(): Promise<boolean> {
    // PostgreSQL advisory locks are scoped to this session, not the pool.
    const client = await db.$client.connect();
    let discard = true;
    try {
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired', [lockKey],
      );
      if (!lock?.acquired) {
        discard = false;
        return false;
      }
      try {
        const at = now();
        const errors: Error[] = [];
        for (const job of jobs) {
          if (!due(job, at)) continue;
          lastRun.set(job.name, at.getTime());
          try {
            await job.run(at);
          } catch (cause) {
            errors.push(new Error(`Scheduler job ${job.name} failed`, { cause }));
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Scheduler tick failed');
        return true;
      } finally {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]);
        discard = false;
      }
    } finally {
      client.release(discard);
    }
  }

  function tick(): Promise<boolean> {
    if (active) return Promise.resolve(false);
    active = runTick().finally(() => { active = undefined; });
    return active;
  }

  return {
    tick,
    start() {
      timer ??= setInterval(() => {
        void tick().catch(error => {
          const jobs = error instanceof AggregateError ? error.errors.map((job: Error) => job.message) : [];
          console.error('Scheduler tick failed', ...jobs);
        });
      }, TICK_INTERVAL_MS);
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      // The interval callback (or manual caller) handles errors from this promise.
      await active?.catch(() => {});
    },
  };
}
