import type { Database } from '../db/client';
import { jobRuns } from './schema';

/** Same name for every process connected to the app's database. */
export const SCHEDULER_LOCK_NAME = 'family-meal:tick';
/** `job_runs` row that records when a whole tick last started; the throttle reads it. */
const TICK_ROW = '__tick';

export interface SchedulerJob {
  name: string;
  run(now: Date): Promise<void>;
  /** Minimum time between runs of this job; omitted runs it on every tick. */
  everyMs?: number;
}

/** ran: jobs were run; busy: another instance holds the lock; throttled: the last tick is too recent. */
export type TickResult = 'ran' | 'busy' | 'throttled';

export interface Scheduler {
  /** Runs every due job once; at most one tick across all instances at a time, none sooner than `minIntervalMs`. */
  runTick(now: Date): Promise<TickResult>;
  /** Runs one job now, outside the tick throttle, waiting up to `waitMs` for the lock; `busy` if it never came. */
  runJob(name: string, now: Date, waitMs?: number): Promise<'ran' | 'busy'>;
}

/**
 * Scheduled work done on demand (design D7). Both entry points take the same MySQL named lock, so a job never
 * runs twice at once across instances. Run times live in `job_runs`, not in memory, because instances are
 * created and destroyed between wake-ups. A job's run time is written before it runs, so a failing job retries
 * at its own pace instead of on every tick.
 */
export function createScheduler({ db, jobs, minIntervalMs = 0, lockName = SCHEDULER_LOCK_NAME }: {
  db: Database;
  jobs: ReadonlyArray<SchedulerJob>;
  /** A tick that starts sooner than this after the previous one does nothing. */
  minIntervalMs?: number;
  lockName?: string;
}): Scheduler {
  const record = (name: string, at: Date) =>
    db.insert(jobRuns).values({ name, lastRunAt: at }).onDuplicateKeyUpdate({ set: { lastRunAt: at } });

  /** Runs `work` while holding the named lock; undefined when the lock did not come within `waitMs`. */
  async function withLock<T>(waitMs: number, work: () => Promise<T>): Promise<T | undefined> {
    // GET_LOCK belongs to one connection, so hold a dedicated one; the jobs themselves use the pool.
    const lockConnection = await db.$client.promise().getConnection();
    try {
      const [rows] = await lockConnection.query('SELECT GET_LOCK(?, ?) AS acquired', [lockName, waitMs / 1000]);
      const acquired = Array.isArray(rows) && rows.length > 0 && 'acquired' in rows[0] && rows[0].acquired === 1;
      if (!acquired) return undefined;
      try {
        return await work();
      } finally {
        await lockConnection.query('SELECT RELEASE_LOCK(?)', [lockName]);
      }
    } finally {
      lockConnection.release();
    }
  }

  async function runTick(now: Date): Promise<TickResult> {
    const result = await withLock(0, async (): Promise<TickResult> => {
      const last = new Map((await db.select().from(jobRuns)).map(row => [row.name, row.lastRunAt.getTime()]));
      const previousTick = last.get(TICK_ROW);
      // A previous tick "in the future" (clock skew between instances) does not throttle: better run than stall.
      const sincePrevious = previousTick === undefined ? Infinity : now.getTime() - previousTick;
      if (sincePrevious >= 0 && sincePrevious < minIntervalMs) return 'throttled';
      await record(TICK_ROW, now);
      const errors: Error[] = [];
      for (const job of jobs) {
        const previous = last.get(job.name);
        if (job.everyMs !== undefined && previous !== undefined && now.getTime() - previous < job.everyMs) continue;
        await record(job.name, now);
        try {
          await job.run(now);
        } catch (cause) {
          errors.push(new Error(`Scheduler job ${job.name} failed`, { cause }));
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Scheduler tick failed');
      return 'ran';
    });
    return result ?? 'busy';
  }

  async function runJob(name: string, now: Date, waitMs = 0): Promise<'ran' | 'busy'> {
    const job = jobs.find(candidate => candidate.name === name);
    if (!job) throw new Error(`Unknown scheduler job ${name}`);
    const result = await withLock(waitMs, async () => {
      await job.run(now);
      return 'ran' as const;
    });
    return result ?? 'busy';
  }

  return { runTick, runJob };
}
