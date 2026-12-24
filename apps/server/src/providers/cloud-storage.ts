import COS from 'cos-nodejs-sdk-v5';
import { z } from 'zod';

/**
 * WeChat Cloud Run object storage adapter. Credentials are temporary keys from the open API
 * (`GET /_/cos/getauth`); the official SDK signs URLs and performs object calls. Local development
 * may pass a static key pair instead, because `getauth` only answers inside a Cloud Run container.
 */
export interface ObjectStorage {
  /** Time-limited GET URL for `key` in the private bucket. */
  signedGet(key: string): string;
  /** Object size and type, or null when the key does not exist. */
  headObject(key: string): Promise<{ contentLength: number; contentType: string } | null>;
  /** Deletes `key`; succeeds when the object is already gone. */
  delete(key: string): Promise<void>;
}

export interface CloudStorageConfig {
  /** Full bucket name including APPID suffix, e.g. `6661-family-meal-…-1546543376`. */
  bucket: string;
  /** COS region, e.g. `ap-shanghai`. */
  region: string;
  /** Origin of WeChat's APIs: `https://api.weixin.qq.com` locally, `http://api.weixin.qq.com` in Cloud Run. */
  apiBase: string;
  /** Local development only; when present the open API is not called. */
  secretId?: string;
  secretKey?: string;
}

export interface TemporaryCredentials {
  secretId: string;
  secretKey: string;
  token: string;
  expiresAtMs: number;
}

/** The subset of the SDK client this adapter uses; tests substitute a fake. */
export interface StorageClient {
  getObjectUrl(params: {
    Bucket: string;
    Region: string;
    Key: string;
    Sign: boolean;
    Expires: number;
    Protocol: 'https:';
  }): string;
  headObject(params: { Bucket: string; Region: string; Key: string }): Promise<{ headers?: Record<string, string> }>;
  deleteObject(params: { Bucket: string; Region: string; Key: string }): Promise<unknown>;
}

export interface CloudStorageDeps {
  fetch?: FetchLike;
  now?: () => number;
  clientFactory?: (credentials: TemporaryCredentials) => StorageClient;
}

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
/** Every URL stays valid this long after it was issued. */
const SIGNATURE_TTL_SECONDS = 60 * 60;

const MAX_KEY_BYTES = 850; // COS object key limit
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]*-\d+$/;
const REGION_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

const HTTP_TIMEOUT_MS = 10_000;
/** Refresh temporary keys this long before they expire. */
const CREDENTIAL_MARGIN_MS = 5 * 60 * 1000;
const CREDENTIAL_RETRY_MS = 30 * 1000;

const credentialBody = z.object({
  TmpSecretId: z.string().min(1),
  TmpSecretKey: z.string().min(1),
  Token: z.string().default(''),
  ExpiredTime: z.coerce.number().positive(),
});

export type FetchLike = (url: string, init: { method: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

function assertKey(key: string): void {
  if (key === '' || key.startsWith('/')) throw new Error('object key must be non-empty and must not start with "/"');
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(key)) throw new Error('object key must not contain dot path segments');
  if (/[\uD800-\uDFFF]/u.test(key)) throw new Error('object key must be valid Unicode');
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) throw new Error(`object key exceeds ${MAX_KEY_BYTES} bytes`);
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new Error('object key must not contain control characters');
  if (key.includes('${filename}')) throw new Error('object key must not contain ${filename}');
}

/** `getauth` reports `ExpiredTime` as an absolute epoch; tolerate seconds, milliseconds and plain TTLs. */
function expiryMs(value: number, nowMs: number): number {
  if (value > 1e12) return value;
  if (value > 1e9) return value * 1000;
  return nowMs + value * 1000;
}

function statusCodeOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  return typeof error.statusCode === 'number' ? error.statusCode : undefined;
}

function defaultClientFactory(credentials: TemporaryCredentials): StorageClient {
  const client = new COS({
    SecretId: credentials.secretId,
    SecretKey: credentials.secretKey,
    SecurityToken: credentials.token || undefined,
    Protocol: 'https:',
    Timeout: HTTP_TIMEOUT_MS,
  });
  // The SDK's overloaded surface is wider than the three calls this adapter makes.
  return client as unknown as StorageClient;
}

export function createCloudStorage(
  config: CloudStorageConfig,
  deps: CloudStorageDeps = {},
): ObjectStorage & { ready(): Promise<void> } {
  const fetchImpl: FetchLike = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const clientFactory = deps.clientFactory ?? defaultClientFactory;
  const { bucket, region, apiBase } = config;
  if (!BUCKET_PATTERN.test(bucket)) throw new Error('CLOUD_STORAGE_BUCKET must look like "name-<appid>"');
  if (!REGION_PATTERN.test(region)) throw new Error('CLOUD_STORAGE_REGION is invalid');
  if ((config.secretId === undefined) !== (config.secretKey === undefined)) {
    throw new Error('CLOUD_STORAGE_SECRET_ID and CLOUD_STORAGE_SECRET_KEY must be set together');
  }
  const staticCredentials: TemporaryCredentials | null = config.secretId !== undefined && config.secretKey !== undefined
    ? { secretId: config.secretId, secretKey: config.secretKey, token: '', expiresAtMs: Number.POSITIVE_INFINITY }
    : null;

  let client: StorageClient | null = null;
  let expiresAtMs = 0;
  let inflight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;

  function install(credentials: TemporaryCredentials): void {
    client = clientFactory(credentials);
    expiresAtMs = credentials.expiresAtMs;
  }

  async function fetchCredentials(): Promise<void> {
    const response = await fetchImpl(`${apiBase}/_/cos/getauth`, {
      method: 'GET',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`云存储临时密钥获取失败（HTTP ${response.status}）`);
    const parsed = credentialBody.safeParse(JSON.parse(await response.text()));
    if (!parsed.success) throw new Error('云存储临时密钥响应无效');
    install({
      secretId: parsed.data.TmpSecretId,
      secretKey: parsed.data.TmpSecretKey,
      token: parsed.data.Token,
      expiresAtMs: expiryMs(parsed.data.ExpiredTime, now()),
    });
  }

  function schedule(delayMs: number): void {
    if (staticCredentials) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void refresh().catch(() => schedule(CREDENTIAL_RETRY_MS));
    }, delayMs);
    timer.unref?.();
  }

  function refresh(): Promise<void> {
    if (inflight) return inflight;
    inflight = fetchCredentials()
      .then(() => schedule(Math.max(CREDENTIAL_RETRY_MS, expiresAtMs - now() - CREDENTIAL_MARGIN_MS)))
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  async function ready(): Promise<void> {
    if (staticCredentials) {
      install(staticCredentials);
      return;
    }
    // The service must boot even when the open API is briefly unavailable: images degrade, nothing else does.
    await refresh().catch((error: unknown) => {
      console.error(`[storage] ${(error as Error).message}; retrying in ${CREDENTIAL_RETRY_MS / 1000}s`);
      schedule(CREDENTIAL_RETRY_MS);
    });
  }

  function requireClient(): StorageClient {
    if (client === null && staticCredentials) install(staticCredentials);
    if (client === null) throw new Error('云存储尚未就绪');
    if (now() >= expiresAtMs) {
      void refresh().catch(() => undefined);
      throw new Error('云存储临时密钥已过期');
    }
    return client;
  }

  return {
    ready,

    signedGet(key) {
      assertKey(key);
      return requireClient().getObjectUrl({
        Bucket: bucket,
        Region: region,
        Key: key,
        Sign: true,
        Expires: SIGNATURE_TTL_SECONDS,
        Protocol: 'https:',
      });
    },

    async headObject(key) {
      assertKey(key);
      try {
        const data = await requireClient().headObject({ Bucket: bucket, Region: region, Key: key });
        const headers = data.headers ?? {};
        return {
          contentLength: Number(headers['content-length'] ?? 0),
          contentType: headers['content-type'] ?? '',
        };
      } catch (error) {
        if (statusCodeOf(error) === 404) return null;
        throw new Error(`云存储读取对象失败（${statusCodeOf(error) ?? '网络错误'}）`, { cause: error });
      }
    },

    async delete(key) {
      assertKey(key);
      try {
        await requireClient().deleteObject({ Bucket: bucket, Region: region, Key: key });
      } catch (error) {
        // DELETE Object answers 204 whether or not the key existed; 404 means the bucket view already lacks it.
        if (statusCodeOf(error) !== 404) throw new Error(`云存储删除对象失败（${statusCodeOf(error) ?? '网络错误'}）`, { cause: error });
      }
    },
  };
}
