import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createScheduler } from '../src/scheduler';
import { testDb } from './fixtures/database';

const { db } = testDb();
const NOW = new Date('2026-03-01T08:00:00Z');
const MINUTE = 60_000;

/** Each test uses its own lock name so test files running in parallel never contend for the same lock. */
const freshLock = () => `test:${randomUUID()}`;
/** Each test uses its own job names so `job_runs` rows of other tests do not count. */
const freshName = (label: string) => `${label}-${randomUUID().slice(0, 8)}`;

// Executor form on purpose: the server compiles against the ES2022 lib, which has no Promise.withResolvers.
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

describe('scheduler', () => {
  it('runs every job in order with the given time in a single tick', async () => {
    const calls: string[] = [];
    const [a, b] = [freshName('a'), freshName('b')];
    const scheduler = createScheduler({
      db,
      lockName: freshLock(),
      jobs: [
        { name: a, run: async at => { calls.push('a@' + at.toISOString()); } },
        { name: b, run: async at => { calls.push('b@' + at.toISOString()); } },
      ],
    });
    expect(await scheduler.runTick(NOW)).toBe('ran');
    expect(calls).toEqual(['a@' + NOW.toISOString(), 'b@' + NOW.toISOString()]);
  });

  it('runs a job with everyMs only once that much time has passed, remembered across instances', async () => {
    const calls: string[] = [];
    const [often, hourly] = [freshName('often'), freshName('hourly')];
    const jobs = [
      { name: often, run: async () => { calls.push('often'); } },
      { name: hourly, everyMs: 60 * MINUTE, run: async () => { calls.push('hourly'); } },
    ];
    // A new scheduler per wake-up, as on Cloud Run where every instance starts with empty memory.
    const wake = (at: number) => createScheduler({ db, lockName: freshLock(), jobs }).runTick(new Date(at));
    await wake(NOW.getTime());
    await wake(NOW.getTime() + 59 * MINUTE);
    await wake(NOW.getTime() + 60 * MINUTE);
    expect(calls).toEqual(['often', 'hourly', 'often', 'often', 'hourly']);
  });

  it('does nothing when the previous tick started less than minIntervalMs ago', async () => {
    const calls: string[] = [];
    // The throttle reads a shared row, so this test's ticks run with a clock far from the others'.
    const base = new Date('2030-01-01T00:00:00Z').getTime();
    const scheduler = createScheduler({
      db, lockName: freshLock(), minIntervalMs: 5 * MINUTE,
      jobs: [{ name: freshName('j'), run: async () => { calls.push('run'); } }],
    });
    expect(await scheduler.runTick(new Date(base))).toBe('ran');
    expect(await scheduler.runTick(new Date(base + 4 * MINUTE))).toBe('throttled');
    expect(await scheduler.runTick(new Date(base + 5 * MINUTE))).toBe('ran');
    expect(calls).toEqual(['run', 'run']);
  });

  it('lets only one of two instances on the same database work at a time', async () => {
    const lockName = freshLock();
    const hold = gate();
    const started = gate();
    const runs: string[] = [];
    const name = freshName('slow');
    const first = createScheduler({
      db, lockName,
      jobs: [{ name, run: async () => { runs.push('first'); started.open(); await hold.opened; } }],
    });
    const second = createScheduler({ db, lockName, jobs: [{ name, run: async () => { runs.push('second'); } }] });

    const firstTick = first.runTick(NOW);
    await started.opened;
    try {
      expect(await second.runTick(NOW)).toBe('busy');
      expect(await second.runJob(name, NOW)).toBe('busy');
    } finally {
      hold.open();
    }
    expect(await firstTick).toBe('ran');
    expect(runs).toEqual(['first']);

    // The lock is released afterwards, so the other instance can take the next round.
    expect(await second.runJob(name, NOW)).toBe('ran');
    expect(runs).toEqual(['first', 'second']);
  });

  it('runJob waits for a running tick to release the lock', async () => {
    const lockName = freshLock();
    const hold = gate();
    const started = gate();
    const runs: string[] = [];
    const name = freshName('job');
    const scheduler = createScheduler({
      db, lockName,
      jobs: [{ name, run: async () => { runs.push('run'); if (runs.length === 1) { started.open(); await hold.opened; } } }],
    });
    const tick = scheduler.runTick(NOW);
    await started.opened;
    const waiting = scheduler.runJob(name, NOW, 5000);
    hold.open();
    expect(await waiting).toBe('ran');
    await tick;
    expect(runs).toEqual(['run', 'run']);
  });

  it('keeps running the remaining jobs when one fails, reports the failure, and releases the lock', async () => {
    const lockName = freshLock();
    const calls: string[] = [];
    const scheduler = createScheduler({
      db, lockName,
      jobs: [
        { name: freshName('broken'), run: async () => { throw new Error('boom'); } },
        { name: freshName('healthy'), run: async () => { calls.push('healthy'); } },
      ],
    });
    await expect(scheduler.runTick(NOW)).rejects.toMatchObject({ errors: [expect.objectContaining({ message: expect.stringMatching(/^Scheduler job broken-.* failed$/) })] });
    expect(calls).toEqual(['healthy']);

    const other = createScheduler({ db, lockName, jobs: [{ name: freshName('x'), run: async () => { calls.push('other'); } }] });
    expect(await other.runTick(NOW)).toBe('ran');
    expect(calls).toEqual(['healthy', 'other']);
  });
});
