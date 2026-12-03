import type { WxContainerOptions, WxLoginOptions, WxNetwork, WxRequestOptions, WxResponse } from '../../src/services/api';
import type { WxStorage } from '../../src/services/session';

export const BASE = 'https://api.example.com';

export interface SentRequest {
  url: string;
  method: string;
  data: unknown;
  header: Record<string, string>;
}

/** A request that went through `wx.cloud.callContainer`. */
export interface ContainerCall {
  config: { env: string };
  path: string;
  method: string;
  data: unknown;
  header: Record<string, string>;
}

/** What the network answers: an HTTP response, or a transport failure (no HTTP response at all). */
export type Reply = WxResponse | { fail: string; errCode?: number };
export type Responder = (req: SentRequest) => Reply | Promise<Reply>;

export function json(statusCode: number, data: unknown): WxResponse {
  return { statusCode, data };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets every already-settled promise chain run, so in-flight fake responses have been delivered. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${index} (length ${items.length})`);
  }
  return item;
}

/** Stand-in for `wx.request`, `wx.cloud.callContainer` and `wx.login`; records every call. */
export class FakeWx implements WxNetwork {
  readonly requests: SentRequest[] = [];
  readonly containerCalls: ContainerCall[] = [];
  loginCalls = 0;
  /** While set, `wx.login` stays pending until this resolves. */
  loginGate: Promise<void> | null = null;
  /** When set, `wx.login` fails with this message. */
  loginFailure: string | null = null;
  private readonly respond: Responder;

  constructor(respond: Responder) {
    this.respond = respond;
  }

  request(options: WxRequestOptions): void {
    const sent: SentRequest = { url: options.url, method: options.method, data: options.data, header: options.header };
    this.requests.push(sent);
    void Promise.resolve(this.respond(sent)).then((reply) => {
      if ('fail' in reply) {
        options.fail({ errMsg: reply.fail });
      } else {
        options.success(reply);
      }
    });
  }

  /** The handler sees the same `SentRequest` shape with `url` as `BASE + path`, so one fake server serves both. */
  callContainer(options: WxContainerOptions): void {
    this.containerCalls.push({
      config: options.config, path: options.path, method: options.method, data: options.data, header: options.header,
    });
    const sent: SentRequest = { url: BASE + options.path, method: options.method, data: options.data, header: options.header };
    void Promise.resolve(this.respond(sent)).then((reply) => {
      if ('fail' in reply) {
        options.fail({ errMsg: reply.fail, errCode: reply.errCode });
      } else {
        options.success(reply);
      }
    });
  }

  login(options: WxLoginOptions): void {
    this.loginCalls += 1;
    const code = `code-${this.loginCalls}`;
    void (this.loginGate ?? Promise.resolve()).then(() => {
      if (this.loginFailure === null) {
        options.success({ code });
      } else {
        options.fail({ errMsg: this.loginFailure });
      }
    });
  }

  /** Requests to `path`, excluding login calls. */
  to(path: string): SentRequest[] {
    return this.requests.filter((req) => req.url === BASE + path);
  }
}

/** In-memory wx storage; `values` is inspectable. */
export class MemoryStorage implements WxStorage {
  readonly values = new Map<string, unknown>();

  getStorageSync(key: string): unknown {
    return this.values.get(key) ?? '';
  }

  setStorageSync(key: string, data: string): void {
    this.values.set(key, data);
  }

  removeStorageSync(key: string): void {
    this.values.delete(key);
  }
}

/**
 * Minimal backend: `/healthz` is public, `/auth/login` issues `token-N`, every other path needs
 * `Authorization: Bearer <validToken>` and answers 401 otherwise. Echoes the household header.
 */
export class FakeServer {
  validToken: string | null = null;
  issued = 0;
  /** When set, `/auth/login` answers this instead of issuing a token. */
  loginReply: WxResponse | null = null;

  readonly handle = (req: SentRequest): Reply => {
    const path = req.url.slice(BASE.length);
    if (path === '/healthz' || path === '/healthz/db') {
      return json(200, { status: 'ok' });
    }
    if (path === '/auth/login') {
      if (this.loginReply !== null) {
        return this.loginReply;
      }
      this.issued += 1;
      this.validToken = `token-${this.issued}`;
      return json(200, { token: this.validToken, user: { id: 'u1', nickname: null } });
    }
    if (this.validToken === null || req.header.Authorization !== `Bearer ${this.validToken}`) {
      return json(401, { error: { code: 'UNAUTHORIZED', message: '请先登录' } });
    }
    return json(200, { ok: true, household: req.header['X-Household-Id'] ?? null });
  };
}
