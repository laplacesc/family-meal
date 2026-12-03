import type { LoginResponse } from '@family-meal/shared';
import type { ApiTarget } from './base-url';
import type { SessionStore } from './session';

/** Also the most callContainer accepts; it ignores a longer `timeout`. */
const REQUEST_TIMEOUT_MS = 15_000;

/** `wx.request` has no PATCH. */
export type RequestMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type RequestData = string | Record<string, unknown> | ArrayBuffer;

export interface WxResponse {
  statusCode: number;
  data: unknown;
}

export interface WxFailure {
  errMsg: string;
}

export interface WxRequestOptions {
  url: string;
  method: RequestMethod;
  data?: RequestData;
  header: Record<string, string>;
  timeout: number;
  redirect: 'manual';
  success(res: WxResponse): void;
  fail(err: WxFailure): void;
}

export interface WxLoginOptions {
  success(res: { code: string }): void;
  fail(err: WxFailure): void;
}

export interface WxContainerOptions {
  config: { env: string };
  path: string;
  method: RequestMethod;
  data?: RequestData;
  header: Record<string, string>;
  timeout: number;
  success(res: WxResponse): void;
  fail(err: WxFailure & { errCode?: number }): void;
}

/** The `wx` network surface the client drives; the real `wx` satisfies it, tests inject a fake. */
export interface WxNetwork {
  request(options: WxRequestOptions): unknown;
  login(options: WxLoginOptions): unknown;
  /** `wx.cloud.callContainer`, present once `wx.cloud.init()` has run. */
  callContainer?(options: WxContainerOptions): unknown;
}

export interface ApiRequest {
  /** Path below the API base URL, starting with `/`. */
  path: string;
  method?: RequestMethod;
  data?: RequestData;
  /**
   * `false` sends no `Authorization` / `X-Household-Id`, never logs in and never replays on 401
   * (health check, the login call itself). Defaults to `true`.
   */
  auth?: boolean;
}

export interface ApiClient {
  /** Resolves with the body of a 2xx response; rejects with `ApiError`, `NetworkError` or `ConfigError`. */
  request<T>(req: ApiRequest): Promise<T>;
  /** Exchanges a fresh `wx.login` code for a session token; concurrent calls share one exchange. */
  login(): Promise<void>;
}

export interface ApiClientOptions {
  wx: WxNetwork;
  session: SessionStore;
  /** Read per request, so a missing or rejected target fails requests instead of app launch. */
  target: () => ApiTarget;
}

/** Non-2xx response, carrying the shared `{error: {code, message}}` body when the server sent one. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  /** Compare against `ERROR_CODES`; a proxy or gateway in front of the server may send any string. */
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The request failed without an HTTP response (offline, timeout, domain not allowed, container unreachable). */
export class NetworkError extends Error {
  override readonly name = 'NetworkError';
}

/** callContainer errCodes worth naming to the user; any other failure keeps WeChat's errMsg. */
const CONTAINER_ERRORS: Record<number, string> = {
  102002: '服务启动中，请稍后重试',
};

export function createApiClient({ wx, session, target }: ApiClientOptions): ApiClient {
  let pendingLogin: Promise<void> | null = null;

  function send(req: ApiRequest, header: Record<string, string>): Promise<WxResponse> {
    const to = target();
    const method = req.method ?? 'GET';
    // Executor form on purpose: Promise.withResolvers is ES2024, newer than the ES2022 lib and WeChat's JS engines.
    return new Promise((resolve, reject) => {
      if (to.kind === 'url') {
        wx.request({
          url: to.baseUrl + req.path,
          method,
          data: req.data,
          header,
          timeout: REQUEST_TIMEOUT_MS,
          redirect: 'manual',
          success: resolve,
          fail: (err) => reject(new NetworkError(err.errMsg)),
        });
        return;
      }
      if (!wx.callContainer) {
        reject(new NetworkError('当前微信版本过低，请升级后重试'));
        return;
      }
      wx.callContainer({
        config: { env: to.env },
        path: req.path,
        method,
        data: req.data,
        header: { ...header, 'X-WX-SERVICE': to.service },
        timeout: REQUEST_TIMEOUT_MS,
        success: resolve,
        fail: (err) => {
          const known = err.errCode === undefined ? undefined : CONTAINER_ERRORS[err.errCode];
          reject(new NetworkError(known ?? err.errMsg));
        },
      });
    });
  }

  function wxLoginCode(): Promise<string> {
    return new Promise((resolve, reject) => {
      wx.login({
        success: (res) => resolve(res.code),
        fail: (err) => reject(new NetworkError(err.errMsg)),
      });
    });
  }

  async function exchangeCode(): Promise<void> {
    // A missing or invalid target fails here, before asking WeChat for a login code.
    target();
    const code = await wxLoginCode();
    const res = await send({ path: '/auth/login', method: 'POST', data: { code } }, {});
    const token = (unwrap(res) as Partial<LoginResponse> | null | undefined)?.token;
    if (typeof token !== 'string' || token === '') {
      throw new ApiError(res.statusCode, null, '登录响应缺少 token');
    }
    session.setToken(token);
  }

  function login(): Promise<void> {
    pendingLogin ??= exchangeCode().finally(() => {
      pendingLogin = null;
    });
    return pendingLogin;
  }

  /** Called after the server answered 401 to a request sent with `rejectedToken`. */
  async function renewSession(rejectedToken: string | null): Promise<void> {
    if (session.token !== null && session.token !== rejectedToken) {
      // Another request rotated the token after this one was sent; replay with the new one.
      return;
    }
    if (session.token !== null) {
      session.setToken(null);
    }
    await login();
  }

  async function request<T>(req: ApiRequest): Promise<T> {
    if (!req.path.startsWith('/')) {
      throw new Error(`请求路径必须以 / 开头：${req.path}`);
    }
    // A missing or invalid target fails here, before any wx.login.
    target();
    if (req.auth === false) {
      return unwrap(await send(req, {})) as T;
    }
    // The replay targets the household the caller started with, even if the user switches meanwhile.
    const householdId = session.householdId;
    if (session.token === null) {
      await login();
    }
    const sentToken = session.token;
    const first = await send(req, authHeader(sentToken, householdId));
    if (first.statusCode !== 401) {
      return unwrap(first) as T;
    }
    await renewSession(sentToken);
    return unwrap(await send(req, authHeader(session.token, householdId))) as T;
  }

  return { request, login };
}

function authHeader(token: string | null, householdId: string | null): Record<string, string> {
  const header: Record<string, string> = {};
  if (token !== null) {
    header.Authorization = `Bearer ${token}`;
  }
  if (householdId !== null) {
    header['X-Household-Id'] = householdId;
  }
  return header;
}

function unwrap(res: WxResponse): unknown {
  if (res.statusCode >= 200 && res.statusCode < 300) {
    return res.data;
  }
  // Server contract: every error body is the shared `{error: {code, message}}` shape.
  const error = typeof res.data === 'object' && res.data !== null && 'error' in res.data ? res.data.error : null;
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null;
  const message =
    typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : `请求失败（HTTP ${res.statusCode}）`;
  throw new ApiError(res.statusCode, code, message);
}
