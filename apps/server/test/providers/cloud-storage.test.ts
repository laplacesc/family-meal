import { describe, expect, it } from 'vitest';
import { createCloudStorage } from '../../src/providers/cloud-storage';
import type { StorageClient } from '../../src/providers/cloud-storage';

const bucket = 'examplebucket-1250000000';
const region = 'ap-shanghai';
const apiBase = 'http://api.weixin.qq.com';
const NOW = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

const credentials = {
  TmpSecretId: 'AKIDtemp',
  TmpSecretKey: 'tempsecret',
  Token: 'temp-token',
  ExpiredTime: NOW_SECONDS + 7200,
};

function getauth(body: unknown, calls: string[] = []): typeof fetch {
  const respond = async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  return respond as typeof fetch;
}

function fakeClient(overrides: Partial<StorageClient> = {}): StorageClient {
  return {
    getObjectUrl: (options) => `https://${options.Bucket}.cos.${options.Region}.myqcloud.com/${options.Key}`,
    headObject: async () => ({ headers: { 'content-length': '1234', 'content-type': 'image/png' } }),
    deleteObject: async () => ({}),
    ...overrides,
  };
}

function staticStorage(overrides: Partial<StorageClient> = {}) {
  return createCloudStorage(
    { bucket, region, apiBase, secretId: 'AKIDstatic', secretKey: 'staticsecret' },
    { clientFactory: () => fakeClient(overrides) },
  );
}

describe('cloud storage', () => {
  it('signs object URLs with temporary keys fetched once from the open API', async () => {
    const calls: string[] = [];
    const storage = createCloudStorage({ bucket, region, apiBase }, { now: () => NOW, fetch: getauth(credentials, calls) });

    await Promise.all([storage.ready(), storage.ready()]);
    const url = storage.signedGet('households/h1/dishes/d1');

    expect(calls).toEqual([`${apiBase}/_/cos/getauth`]);
    expect(url).toContain(`https://${bucket}.cos.${region}.myqcloud.com/households/h1/dishes/d1`);
    expect(url).toContain('x-cos-security-token=temp-token');
    expect(url).toContain('q-sign-algorithm=sha1');
  });

  it('uses a static key pair without calling the open API', () => {
    const storage = createCloudStorage(
      { bucket, region, apiBase, secretId: 'AKIDstatic', secretKey: 'staticsecret' },
      {
        fetch: (async () => {
          throw new Error('unexpected request');
        }) as typeof fetch,
      },
    );

    const url = storage.signedGet('users/u1/avatars/a1');
    expect(url).toContain(`https://${bucket}.cos.${region}.myqcloud.com/users/u1/avatars/a1`);
    expect(url).not.toContain('x-cos-security-token');
  });

  it('refuses to sign after the temporary keys expire', async () => {
    let now = NOW;
    const storage = createCloudStorage({ bucket, region, apiBase }, { now: () => now, fetch: getauth(credentials) });
    await storage.ready();
    storage.signedGet('households/h1/dishes/d1');

    now += 7300 * 1000;
    expect(() => storage.signedGet('households/h1/dishes/d1')).toThrow('云存储临时密钥已过期');
  });

  it('reads object size and type, treating a missing object as null', async () => {
    const storage = staticStorage({
      headObject: async (params) => {
        if (params.Key === 'missing') throw Object.assign(new Error('NoSuchKey'), { statusCode: 404 });
        return { headers: { 'content-length': '2048', 'content-type': 'image/jpeg' } };
      },
    });

    await expect(storage.headObject('missing')).resolves.toBeNull();
    await expect(storage.headObject('photo')).resolves.toEqual({ contentLength: 2048, contentType: 'image/jpeg' });
  });

  it('treats a missing object as already deleted and reports other failures', async () => {
    const storage = staticStorage({
      deleteObject: async (params) => {
        if (params.Key === 'missing') throw Object.assign(new Error('NoSuchKey'), { statusCode: 404 });
        if (params.Key === 'forbidden') throw Object.assign(new Error('Denied'), { statusCode: 403 });
        return {};
      },
    });

    await expect(storage.delete('missing')).resolves.toBeUndefined();
    await expect(storage.delete('forbidden')).rejects.toThrow('云存储删除对象失败（403）');
  });

  it('refuses keys COS would normalize', () => {
    const storage = staticStorage();
    expect(() => storage.signedGet('../users/u1/avatars/a1')).toThrow('object key must not contain dot path segments');
    expect(() => storage.signedGet(`${'a'.repeat(900)}.jpg`)).toThrow(/object key exceeds/);
    expect(() => storage.signedGet('users/u1/avatars/a1')).not.toThrow();
  });

  it('validates the bucket, region and key pair', () => {
    expect(() => createCloudStorage({ bucket: 'BadBucket', region, apiBase })).toThrow(/CLOUD_STORAGE_BUCKET/);
    expect(() => createCloudStorage({ bucket, region: ' ', apiBase })).toThrow(/CLOUD_STORAGE_REGION/);
    expect(() => createCloudStorage({ bucket, region, apiBase, secretId: 'AKIDonly' })).toThrow(/must be set together/);
  });
});
