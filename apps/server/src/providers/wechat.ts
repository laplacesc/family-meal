import { z } from 'zod';

const DEFAULT_API_BASE = 'https://api.weixin.qq.com';
/** Refresh cached access_token this long before WeChat says it expires (design D9). */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
/** errcodes meaning the access_token we sent is invalid or no longer the latest one. */
const INVALID_TOKEN_ERRCODES = new Set([40001, 40014, 42001]);
/** sendMessage: the user has not accepted (or has turned off) this subscribe template. */
const SUBSCRIBE_REFUSED_ERRCODE = 43101;
/** -1 is WeChat's "system busy, retry later". */
const SYSTEM_BUSY_ERRCODE = -1;

/** msg_sec_check / media_check_async scene: 1 资料, 2 评论, 3 论坛, 4 社交日志. */
export type ContentScene = 1 | 2 | 3 | 4;

export interface WechatAuth {
  code2Session(code: string): Promise<{ openid: string }>;
}

export interface ContentChecker {
  /** true only when WeChat's verdict is `pass`; `risky` and `review` are false. Throws when the check could not be done. */
  checkText(openid: string, scene: ContentScene, text: string): Promise<boolean>;
  /** Submits an image for async moderation and returns WeChat's trace_id for matching the pushed result. */
  submitImage(openid: string, url: string, scene: ContentScene): Promise<string>;
}

export interface SubscribeMessage {
  openid: string;
  templateId: string;
  page: string;
  data: Record<string, { value: string }>;
}

export interface SubscribeSender {
  /** `refused` when the user has no grant for the template; throws WechatError for every other failure. */
  send(input: SubscribeMessage): Promise<'sent' | 'refused'>;
}

export interface WechatProviders {
  auth: WechatAuth;
  contentChecker: ContentChecker;
  subscribeSender: SubscribeSender;
}

export interface WechatConfig {
  appid: string;
  secret: string;
  /** Cloud Run sets `http://api.weixin.qq.com`; every other environment keeps the default https origin. */
  apiBase?: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WechatDeps {
  fetch?: FetchLike;
  /** Epoch milliseconds; drives access_token expiry. */
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Any failed WeChat call. `retryable` is true for transport failures, timeouts, HTTP 5xx/429 and
 * WeChat's "system busy" (-1); false for errors that will repeat (bad code, bad template, invalid response...).
 * Messages never contain the AppSecret or access_token.
 */
export class WechatError extends Error {
  override readonly name = 'WechatError';

  constructor(
    readonly api: string,
    message: string,
    readonly retryable: boolean,
    readonly errcode?: number,
  ) {
    super(`WeChat ${api}: ${message}`);
  }
}

const errorBody = z.object({ errcode: z.number().int().optional(), errmsg: z.string().optional() });
const nonEmpty = z.string().min(1);
const tokenBody = z.object({ access_token: nonEmpty, expires_in: z.number().int().positive() });
const sessionBody = z.object({ openid: nonEmpty });
const textCheckBody = z.object({ result: z.object({ suggest: z.enum(['pass', 'risky', 'review']) }) });
const mediaCheckBody = z.object({ trace_id: nonEmpty });

type WechatResult = { ok: true; body: unknown } | { ok: false; errcode: number; errmsg: string };

export function createWechatProviders(config: WechatConfig, deps: WechatDeps = {}): WechatProviders {
  const fetchImpl: FetchLike = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { appid, secret } = config;
  const API_BASE = (config.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');

  /** Performs one HTTP call and splits WeChat's errcode envelope from the payload. URLs are never put in errors: they can carry the secret or token. */
  async function call(api: string, url: string, init: RequestInit): Promise<WechatResult> {
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      text = await response.text();
    } catch (error) {
      const kind = error instanceof Error ? error.name : typeof error;
      const cause = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
      throw new WechatError(api, `network failure (${kind}${cause ? ` ${cause}` : ''})`, true);
    }
    if (!response.ok) {
      throw new WechatError(api, `HTTP ${response.status}`, response.status >= 500 || response.status === 429);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new WechatError(api, 'response is not JSON', false);
    }
    const envelope = errorBody.safeParse(body);
    if (!envelope.success) throw new WechatError(api, 'invalid response', false);
    const { errcode = 0, errmsg = '' } = envelope.data;
    return errcode === 0 ? { ok: true, body } : { ok: false, errcode, errmsg };
  }

  function fail(api: string, result: { errcode: number; errmsg: string }): never {
    throw new WechatError(api, `errcode ${result.errcode} ${result.errmsg}`.trim(), result.errcode === SYSTEM_BUSY_ERRCODE, result.errcode);
  }

  function parse<T>(api: string, schema: z.ZodType<T>, body: unknown): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new WechatError(api, 'invalid response', false);
    return parsed.data;
  }

  // GET /cgi-bin/token rather than POST /cgi-bin/stable_token: the cloud-run sidecar that fronts
  // api.weixin.qq.com answers 502 to the latter while GETs and ordinary POSTs pass through.
  const tokens = new AccessTokenCache(now, async () => {
    const api = 'token';
    const query = new URLSearchParams({ grant_type: 'client_credential', appid, secret });
    const result = await call(api, `${API_BASE}/cgi-bin/token?${query}`, { method: 'GET' });
    if (!result.ok) fail(api, result);
    const { access_token, expires_in } = parse(api, tokenBody, result.body);
    return { token: access_token, expiresAt: now() + expires_in * 1000 };
  });

  /** POSTs to an access_token API; on an invalid-token errcode forces one token refresh and retries once. */
  async function callWithToken(api: string, path: string, payload: unknown): Promise<WechatResult> {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    };
    const send = (token: string) => call(api, `${API_BASE}${path}?access_token=${encodeURIComponent(token)}`, init);
    const token = await tokens.get();
    const result = await send(token);
    if (result.ok || !INVALID_TOKEN_ERRCODES.has(result.errcode)) return result;
    return send(await tokens.refresh(token));
  }

  const auth: WechatAuth = {
    async code2Session(code) {
      const api = 'jscode2session';
      const query = new URLSearchParams({ appid, secret, js_code: code, grant_type: 'authorization_code' });
      const result = await call(api, `${API_BASE}/sns/jscode2session?${query}`, { method: 'GET' });
      if (!result.ok) fail(api, result);
      return { openid: parse(api, sessionBody, result.body).openid };
    },
  };

  const contentChecker: ContentChecker = {
    async checkText(openid, scene, text) {
      const api = 'msg_sec_check';
      const result = await callWithToken(api, '/wxa/msg_sec_check', { openid, scene, version: 2, content: text });
      if (!result.ok) fail(api, result);
      return parse(api, textCheckBody, result.body).result.suggest === 'pass';
    },
    async submitImage(openid, url, scene) {
      const api = 'media_check_async';
      const result = await callWithToken(api, '/wxa/media_check_async', {
        openid,
        scene,
        version: 2,
        media_url: url,
        media_type: 2,
      });
      if (!result.ok) fail(api, result);
      return parse(api, mediaCheckBody, result.body).trace_id;
    },
  };

  const subscribeSender: SubscribeSender = {
    async send(input) {
      const api = 'subscribe_send';
      const result = await callWithToken(api, '/cgi-bin/message/subscribe/send', {
        touser: input.openid,
        template_id: input.templateId,
        page: input.page,
        data: input.data,
        lang: 'zh_CN',
      });
      if (result.ok) return 'sent';
      if (result.errcode === SUBSCRIBE_REFUSED_ERRCODE) return 'refused';
      fail(api, result);
    },
  };

  return { auth, contentChecker, subscribeSender };
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Single-flight access_token cache: one in-flight load at a time, refreshed 5 minutes before expiry. */
class AccessTokenCache {
  #cached: CachedToken | undefined;
  #pending: Promise<string> | undefined;

  constructor(
    private readonly now: () => number,
    private readonly load: (forceRefresh: boolean) => Promise<CachedToken>,
  ) {}

  get(): Promise<string> {
    const cached = this.#fresh();
    return cached ? Promise.resolve(cached) : this.#start(false);
  }

  /** Called after WeChat rejected `rejected`; reuses a token another caller already obtained, else force-refreshes. */
  async refresh(rejected: string): Promise<string> {
    if (this.#pending) {
      const token = await this.#pending;
      if (token !== rejected) return token;
    }
    const cached = this.#fresh();
    if (cached && cached !== rejected) return cached;
    this.#cached = undefined;
    return this.#start(true);
  }

  #fresh(): string | undefined {
    const cached = this.#cached;
    return cached && this.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS ? cached.token : undefined;
  }

  #start(forceRefresh: boolean): Promise<string> {
    this.#pending ??= this.load(forceRefresh)
      .then(loaded => {
        this.#cached = loaded;
        return loaded.token;
      })
      .finally(() => {
        this.#pending = undefined;
      });
    return this.#pending;
  }
}
