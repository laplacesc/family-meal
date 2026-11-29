import { createHash, createHmac } from 'node:crypto';

/** Tencent COS private-bucket adapter: browser/mini-program POST upload policy and signed GET URLs. */
export interface ObjectStorage {
  /** Form-upload target for exactly `key`; `fields` go into `wx.uploadFile({ formData })`, file name must be `file`. */
  createUpload(key: string, contentType: string): { url: string; fields: Record<string, string> };
  /** Time-limited GET URL for `key` in the private bucket. */
  signedGet(key: string): string;
}

export interface CosStorageConfig {
  /** Full bucket name including APPID suffix, e.g. `examplebucket-1250000000`. */
  bucket: string;
  /** COS region, e.g. `ap-shanghai`. */
  region: string;
  secretId: string;
  secretKey: string;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const SIGNATURE_TTL_SECONDS = 60 * 60;

const MAX_KEY_BYTES = 850; // COS object key limit
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]*-\d+$/;
const REGION_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const IMAGE_TYPE_PATTERN = /^image\/[A-Za-z0-9][A-Za-z0-9.+-]*$/;

/** COS UrlEncode: UTF-8 percent-encoding that also encodes `!'()*` (same as the official SDK's camSafeUrlEncode). */
function urlEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const sha1Hex = (data: string): string => createHash('sha1').update(data, 'utf8').digest('hex');
const hmacSha1Hex = (key: string, data: string): string => createHmac('sha1', key).update(data, 'utf8').digest('hex');

function assertKey(key: string): void {
  if (key === '' || key.startsWith('/')) throw new Error('COS object key must be non-empty and must not start with "/"');
  // URL clients normalize dot segments before sending the signed request.
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(key)) {
    throw new Error('COS object key must not contain dot path segments');
  }
  if (/[\uD800-\uDFFF]/u.test(key)) throw new Error('COS object key must be valid Unicode');
  if (Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES) throw new Error(`COS object key exceeds ${MAX_KEY_BYTES} bytes`);
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new Error('COS object key must not contain control characters');
  // `${filename}` would be expanded by COS before the policy is evaluated.
  if (key.includes('${filename}')) throw new Error('COS object key must not contain ${filename}');
}

export function createCosStorage(config: CosStorageConfig): ObjectStorage {
  const { bucket, region, secretId, secretKey } = config;
  if (!BUCKET_PATTERN.test(bucket)) throw new Error('COS bucket must look like "name-<appid>"');
  if (!REGION_PATTERN.test(region)) throw new Error('COS region is invalid');
  if (secretId.trim() === '' || secretKey.trim() === '') throw new Error('COS secretId and secretKey are required');

  const host = `${bucket}.cos.${region}.myqcloud.com`;
  const url = `https://${host}`;

  /** KeyTime `start;end` (Unix seconds) and the SignKey derived from it. */
  function signingWindow() {
    const start = Math.floor(Date.now() / 1000);
    const end = start + SIGNATURE_TTL_SECONDS;
    const keyTime = `${start};${end}`;
    return { keyTime, signKey: hmacSha1Hex(secretKey, keyTime), expiresAtMs: end * 1000 };
  }

  return {
    createUpload(key, contentType) {
      assertKey(key);
      if (!IMAGE_TYPE_PATTERN.test(contentType)) throw new Error('COS upload content type must be image/*');

      const { keyTime, signKey, expiresAtMs } = signingWindow();
      // COS POST Object differs from HTTP request signing: the signature covers the raw JSON policy.
      const policy = JSON.stringify({
        expiration: new Date(expiresAtMs).toISOString(),
        conditions: [
          { bucket },
          { key },
          { 'Content-Type': contentType },
          { acl: 'default' },
          { success_action_status: '200' },
          // The moderation result belongs to this key: refuse replacing it after upload (non-versioned buckets only).
          { 'x-cos-forbid-overwrite': 'true' },
          ['content-length-range', 1, MAX_UPLOAD_BYTES],
          { 'q-sign-algorithm': 'sha1' },
          { 'q-ak': secretId },
          { 'q-sign-time': keyTime },
        ],
      });
      const signature = hmacSha1Hex(signKey, sha1Hex(policy));

      // Pass these string fields as formData; wx.uploadFile appends the `file` part last.
      return {
        url,
        fields: {
          key,
          'Content-Type': contentType,
          acl: 'default',
          success_action_status: '200',
          'x-cos-forbid-overwrite': 'true',
          policy: Buffer.from(policy, 'utf8').toString('base64'),
          'q-sign-algorithm': 'sha1',
          'q-ak': secretId,
          'q-key-time': keyTime,
          'q-signature': signature,
        },
      };
    },

    signedGet(key) {
      assertKey(key);
      const { keyTime, signKey } = signingWindow();
      // COS signs the unencoded pathname and the Host header, not the wire-encoded path.
      const httpString = `get\n/${key}\n\nhost=${host}\n`;
      const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
      const query = new URLSearchParams({
        'q-sign-algorithm': 'sha1',
        'q-ak': secretId,
        'q-sign-time': keyTime,
        'q-key-time': keyTime,
        'q-header-list': 'host',
        'q-url-param-list': '',
        'q-signature': hmacSha1Hex(signKey, stringToSign),
      });
      return `${url}/${urlEncode(key).replaceAll('%2F', '/')}?${query}`;
    },
  };
}
