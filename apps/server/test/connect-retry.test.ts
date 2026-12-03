import { describe, expect, it } from 'vitest';
import { isTransientConnectError, retryConnect, withConnectRetry } from '../src/db/connect-retry';
import type { ConnectablePool } from '../src/db/connect-retry';

const resuming = () => Object.assign(new Error('CynosDB serverless instance is resuming, please try connecting again.'), { code: 'ER_UNKNOWN_ERROR' });
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

/** A clock that only advances when `sleep` is called, so the budget arithmetic is exact. */
function fakeClock() {
  let t = 0;
  const waits: number[] = [];
  return { waits, now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; } };
}

describe('retryConnect', () => {
  it('succeeds on the third attempt after two resuming failures, waiting 0.5s then 1s', async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await retryConnect(async () => {
      if (++calls < 3) throw resuming();
      return 'connected';
    }, clock);
    expect(result).toBe('connected');
    expect(calls).toBe(3);
    expect(clock.waits).toEqual([500, 1000]);
  });

  it('gives up with the original error once the 10 second budget cannot fit another attempt', async () => {
    const clock = fakeClock();
    let calls = 0;
    const failure = refused();
    await expect(retryConnect(async () => { calls++; throw failure; }, clock)).rejects.toBe(failure);
    // 0.5 + 1 + 2 = 3.5s waited; a 4s wait plus a 3s attempt would end at 10.5s, past the budget.
    expect(clock.waits).toEqual([500, 1000, 2000]);
    expect(calls).toBe(4);
    expect(clock.now()).toBeLessThanOrEqual(10_000);
  });

  it('does not retry errors that are not about establishing the connection', async () => {
    const clock = fakeClock();
    let calls = 0;
    const denied = Object.assign(new Error("Access denied for user 'root'"), { code: 'ER_ACCESS_DENIED_ERROR' });
    await expect(retryConnect(async () => { calls++; throw denied; }, clock)).rejects.toBe(denied);
    expect(calls).toBe(1);
    expect(clock.waits).toEqual([]);
  });
});

describe('isTransientConnectError', () => {
  it.each([
    ['resuming message', resuming(), true],
    ['refused socket', refused(), true],
    ['lost connection', Object.assign(new Error('lost'), { code: 'PROTOCOL_CONNECTION_LOST' }), true],
    ['bad password', Object.assign(new Error('denied'), { code: 'ER_ACCESS_DENIED_ERROR' }), false],
    ['syntax error', Object.assign(new Error('You have an error in your SQL syntax'), { code: 'ER_PARSE_ERROR' }), false],
    ['not an error', 'boom', false],
  ])('%s', (_name, error, expected) => {
    expect(isTransientConnectError(error)).toBe(expected);
  });
});

describe('withConnectRetry', () => {
  it('retries the pool\'s connect and hands the connection to the caller', async () => {
    const clock = fakeClock();
    let calls = 0;
    const pool: ConnectablePool<string> = {
      getConnection(callback) {
        calls++;
        if (calls < 3) callback(resuming(), undefined as never);
        else callback(null, 'conn');
      },
    };
    withConnectRetry(pool, clock);
    const connection = await new Promise<string>((resolve, reject) => {
      pool.getConnection((error, conn) => (error ? reject(error) : resolve(conn)));
    });
    expect(connection).toBe('conn');
    expect(calls).toBe(3);
  });
});
