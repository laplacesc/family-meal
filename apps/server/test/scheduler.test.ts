import { describe, expect, it } from 'vitest';
import { createScheduler } from '../src/scheduler';
import { testDb } from './fixtures/database';

const { db } = testDb();
const NOW = new Date('2026-03-01T08:00:00Z');

/** Each test uses its own key so test files running in parallel never contend for the same lock. */
let nextKey = BigInt(Math.floor(Math.random() * 1e9)) * 1000n;
const freshKey = () => nextKey++;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

describe('scheduler', () => {
  it('runs every job in order with the injected clock in a single tick', async () => {
    const calls: string[] = [];
    const scheduler = createScheduler({
      db,
      now: () => NOW,
      lockKey: freshKey(),
      jobs: [
        { name: 'a', run: async at => { calls.push('a@' + at.toISOString()); } },
        { name: 'b', run: async at => { calls.push('b@' + at.toISOString()); } },
      ],
    });
    expect(await scheduler.tick()).toBe(true);
    expect(calls).toEqual(['a@' + NOW.toISOString(), 'b@' + NOW.toISOString()]);
  });

  it('runs a job with everyMs only once that much time has passed since its last run', async () => {
    const calls: string[] = [];
    let clock = NOW.getTime();
    const scheduler = createScheduler({
      db,
      now: () => new Date(clock),
      lockKey: freshKey(),
      jobs: [
        { name: 'often', run: async () => { calls.push('often'); } },
        { name: 'hourly', everyMs: 3_600_000, run: async () => { calls.push('hourly'); } },
      ],
    });
    await scheduler.tick();
    clock += 59 * 60_000;
    await scheduler.tick();
    clock += 60_000;
    await scheduler.tick();
    expect(calls).toEqual(['often', 'hourly', 'often', 'often', 'hourly']);
  });

  it('lets only one of two instances on the same database run jobs in a tick', async () => {
    const lockKey = freshKey();
    const hold = gate();
    const started = gate();
    const runs: string[] = [];
    const first = createScheduler({
      db, now: () => NOW, lockKey,
      jobs: [{ name: 'slow', run: async () => { runs.push('first'); started.open(); await hold.opened; } }],
    });
    const second = createScheduler({
      db, now: () => NOW, lockKey,
      jobs: [{ name: 'slow', run: async () => { runs.push('second'); } }],
    });

    const firstTick = first.tick();
    await started.opened;
    try {
      expect(await second.tick()).toBe(false);
    } finally {
      hold.open();
    }
    expect(await firstTick).toBe(true);
    expect(runs).toEqual(['first']);

    // The lock is released afterwards, so the other instance can take the next round.
    expect(await second.tick()).toBe(true);
    expect(runs).toEqual(['first', 'second']);
  });

  it('skips a tick while the previous tick of the same instance is still running', async () => {
    const hold = gate();
    const started = gate();
    let runs = 0;
    const scheduler = createScheduler({
      db, now: () => NOW, lockKey: freshKey(),
      jobs: [{ name: 'slow', run: async () => { runs += 1; started.open(); await hold.opened; } }],
    });
    const firstTick = scheduler.tick();
    await started.opened;
    try {
      expect(await scheduler.tick()).toBe(false);
    } finally {
      hold.open();
    }
    await firstTick;
    expect(runs).toBe(1);
  });

  it('keeps running the remaining jobs when one fails, reports the failure, and releases the lock', async () => {
    const lockKey = freshKey();
    const calls: string[] = [];
    const scheduler = createScheduler({
      db, now: () => NOW, lockKey,
      jobs: [
        { name: 'broken', run: async () => { throw new Error('boom'); } },
        { name: 'healthy', run: async () => { calls.push('healthy'); } },
      ],
    });
    await expect(scheduler.tick()).rejects.toMatchObject({ errors: [expect.objectContaining({ message: 'Scheduler job broken failed' })] });
    expect(calls).toEqual(['healthy']);

    const other = createScheduler({ db, now: () => NOW, lockKey, jobs: [{ name: 'x', run: async () => { calls.push('other'); } }] });
    expect(await other.tick()).toBe(true);
    expect(calls).toEqual(['healthy', 'other']);
  });

  it('stop waits for a running tick to finish', async () => {
    const hold = gate();
    const started = gate();
    let finished = false;
    const scheduler = createScheduler({
      db, now: () => NOW, lockKey: freshKey(),
      jobs: [{ name: 'slow', run: async () => { started.open(); await hold.opened; finished = true; } }],
    });
    const tick = scheduler.tick();
    await started.opened;
    const stopped = scheduler.stop();
    hold.open();
    await stopped;
    expect(finished).toBe(true);
    await tick;
  });
});
