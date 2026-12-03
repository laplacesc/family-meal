/** Waits before retrying a failed connect: 0.5, 1, 2, 4 seconds. */
export const CONNECT_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];
/** Everything, including the last attempt, has to fit in here; callContainer gives up after 15 seconds. */
export const CONNECT_RETRY_BUDGET_MS = 10_000;
/** Longest a single connect attempt may take; the pool's `connectTimeout` must not exceed it. */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 3000;

const TRANSIENT_CODES: Record<string, true> = {
  ECONNREFUSED: true, ECONNRESET: true, ETIMEDOUT: true, EPIPE: true, EAI_AGAIN: true, PROTOCOL_CONNECTION_LOST: true,
};

/**
 * Failures of establishing a connection that a moment later may not repeat: the serverless database is
 * still resuming ("CynosDB serverless instance is resuming"), or the network refused or dropped the socket.
 * SQL errors never reach here, because only the connect step is retried.
 */
export function isTransientConnectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && typeof error.code === 'string' && Object.hasOwn(TRANSIENT_CODES, error.code)) return true;
  return 'message' in error && typeof error.message === 'string' && /resuming/i.test(error.message);
}

export interface RetryOptions {
  delaysMs?: readonly number[];
  budgetMs?: number;
  /** Time one attempt may still take; a retry starts only if it can finish inside the budget. */
  attemptTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Runs `attempt`, retrying transient failures with the configured delays until the budget is used up. */
export async function retryConnect<T>(attempt: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const {
    delaysMs = CONNECT_RETRY_DELAYS_MS,
    budgetMs = CONNECT_RETRY_BUDGET_MS,
    attemptTimeoutMs = CONNECT_ATTEMPT_TIMEOUT_MS,
    sleep = ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
    now = Date.now,
  } = options;
  const start = now();
  for (let retry = 0; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      const delay = delaysMs[retry];
      if (delay === undefined || !isTransientConnectError(error) || now() - start + delay + attemptTimeoutMs > budgetMs) {
        throw error;
      }
      await sleep(delay);
    }
  }
}

/** The part of a mysql2 callback pool this module touches. */
export interface ConnectablePool<C> {
  getConnection(callback: (error: Error | null, connection: C) => void): void;
}

/**
 * Makes every new connection of `pool` (also the ones `pool.query` and the promise API open internally)
 * go through `retryConnect`. Idle connections are handed out at once and never fail here.
 */
export function withConnectRetry<C>(pool: ConnectablePool<C>, options?: RetryOptions): void {
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = callback => {
    retryConnect(
      () => new Promise<C>((resolve, reject) => {
        getConnection((error, connection) => (error ? reject(error) : resolve(connection)));
      }),
      options,
    ).then(
      connection => callback(null, connection),
      (error: Error) => callback(error, undefined as never),
    );
  };
}
