import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createCosStorage } from '../../src/providers/cos';

const config = {
  bucket: 'examplebucket-1250000000',
  region: 'ap-shanghai',
  secretId: 'AKIDexampleSecretId',
  secretKey: 'exampleSecretKey',
};
const NOW_MS = 1_700_000_000_500;
const KEY_TIME = '1699999200;1700004600';
const HOST = 'examplebucket-1250000000.cos.ap-shanghai.myqcloud.com';

const sha1 = (data: string) => createHash('sha1').update(data).digest('hex');
const hmac = (key: string, data: string) => createHmac('sha1', key).update(data).digest('hex');
const storage = createCosStorage(config);

describe('createUpload', () => {
  const key = 'households/h1/images/0190-abc.jpg';
  const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
  const upload = storage.createUpload(key, 'image/jpeg');
  clock.mockRestore();
  const policyText = Buffer.from(upload.fields.policy ?? '', 'base64').toString('utf8');
  const policy = JSON.parse(policyText) as { expiration: string; conditions: unknown[] };

  it('posts to the bucket host over https', () => {
    expect(upload.url).toBe(`https://${HOST}`);
  });

  it('pins the exact key, the image content type, and a 5MB size cap in the policy', () => {
    expect(policy.conditions).toContainEqual({ bucket: config.bucket });
    expect(policy.conditions).toContainEqual({ key });
    expect(policy.conditions).toContainEqual({ 'Content-Type': 'image/jpeg' });
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 5 * 1024 * 1024]);
    expect(policy.conditions).toContainEqual({ 'x-cos-forbid-overwrite': 'true' });
  });

  it('starts the signature at the 30-minute window and keeps it valid an hour past the window', () => {
    expect(policy.expiration).toBe('2023-11-14T23:30:00.000Z');
    expect(policy.conditions).toContainEqual({ 'q-sign-time': KEY_TIME });
    expect(upload.fields['q-key-time']).toBe(KEY_TIME);
  });

  it('signs the policy per the COS POST Object algorithm', () => {
    const signKey = hmac(config.secretKey, KEY_TIME);
    expect(upload.fields['q-signature']).toBe(hmac(signKey, sha1(policyText)));
    expect(upload.fields['q-sign-algorithm']).toBe('sha1');
    expect(upload.fields['q-ak']).toBe(config.secretId);
    expect(policyText).toContain(`"q-ak":"${config.secretId}"`);
  });

  it('is directly usable as wx.uploadFile formData', () => {
    const { fields } = upload;
    // wx.uploadFile sends only string formData values, with the file part named "file" appended last.
    expect(Object.values(fields).every((value) => typeof value === 'string')).toBe(true);
    expect(fields.key).toBe(key);
    expect(fields['Content-Type']).toBe('image/jpeg');
    expect(fields.success_action_status).toBe('200');
    expect(Object.keys(fields)).not.toContain('file');
    // Every policy condition except bucket must be present in the form with the same value.
    for (const condition of policy.conditions) {
      if (Array.isArray(condition)) continue;
      for (const [name, value] of Object.entries(condition as Record<string, string>)) {
        if (name === 'bucket') continue;
        const formName = name === 'q-sign-time' ? 'q-key-time' : name;
        expect(fields[formName], name).toBe(value);
      }
    }
  });

  it('does not use temporary-credential or public ACL fields', () => {
    expect(upload.fields).not.toHaveProperty('x-cos-security-token');
    expect(upload.fields.acl).toBe('default');
    expect(upload.fields).not.toHaveProperty('secretKey');
    expect(JSON.stringify(upload)).not.toContain(config.secretKey);
  });

  it('rejects non-image content types', () => {
    for (const type of ['', 'text/html', 'application/octet-stream', 'image/', 'image/png; x=1', 'IMAGE/png']) {
      expect(() => storage.createUpload(key, type), type).toThrow();
    }
  });

  it('rejects keys COS would interpret or reject', () => {
    for (const bad of ['', '/abs', 'a/${filename}', 'a\nb', 'x'.repeat(851), 'a/../b', 'a/./b', '\uD800']) {
      expect(() => storage.createUpload(bad, 'image/png'), bad).toThrow();
    }
  });
});

describe('signedGet', () => {
  function signedUrl(key: string) {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    try {
      return new URL(storage.signedGet(key));
    } finally {
      clock.mockRestore();
    }
  }

  it('returns the same URL throughout a signing window and a new one after it', () => {
    const at = (ms: number) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(ms);
      try {
        return storage.signedGet('a.jpg');
      } finally {
        clock.mockRestore();
      }
    };
    const windowStart = 1699999200_000;
    expect(at(windowStart)).toBe(at(windowStart + 30 * 60 * 1000 - 1));
    expect(at(windowStart + 30 * 60 * 1000)).not.toBe(at(windowStart));
  });

  it('builds a signed URL on the bucket host', () => {
    const url = signedUrl('households/h1/images/a.jpg');
    const query = url.searchParams;
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe(HOST);
    expect(url.pathname).toBe('/households/h1/images/a.jpg');
    expect(query.get('q-sign-algorithm')).toBe('sha1');
    expect(query.get('q-ak')).toBe(config.secretId);
    expect(query.get('q-sign-time')).toBe(KEY_TIME);
    expect(query.get('q-key-time')).toBe(KEY_TIME);
    expect(query.get('q-header-list')).toBe('host');
    expect(query.get('q-url-param-list')).toBe('');
  });

  it('keeps "/" literal, percent-encodes the rest of the key, and signs the unencoded path', () => {
    const key = "households/家/images/a b+c(1)!'*.jpg";
    const url = signedUrl(key);
    expect(url.pathname).toBe('/households/%E5%AE%B6/images/a%20b%2Bc%281%29%21%27%2A.jpg');
    // COS canonical GET request over the raw key and Host header.
    const httpString = `get\n/${key}\n\nhost=${HOST}\n`;
    const expected = hmac(hmac(config.secretKey, KEY_TIME), `sha1\n${KEY_TIME}\n${sha1(httpString)}\n`);
    expect(url.searchParams.get('q-signature')).toBe(expected);
    expect(decodeURIComponent(url.pathname.slice(1))).toBe(key);
  });

  it('percent-encodes ";" in the signature query values', () => {
    const url = signedUrl('a.jpg').href;
    expect(url).toContain('q-sign-time=1699999200%3B1700004600');
    expect(url).toContain('q-key-time=1699999200%3B1700004600');
    expect(url).toContain('q-url-param-list=&');
  });

  it('does not leak the secret key', () => {
    expect(signedUrl('a.jpg').href).not.toContain(config.secretKey);
  });

  it('rejects invalid keys', () => {
    for (const bad of ['', '/abs', 'a\u0000b', 'a/../b', 'a/./b']) {
      expect(() => storage.signedGet(bad), bad).toThrow();
    }
  });
});

describe('delete', () => {
  it('sends a signed DELETE for the object and accepts an already-missing key', async () => {
    const calls: { url: string; method: string }[] = [];
    let status = 204;
    const deleting = createCosStorage(config, {
      fetch: (url, init) => {
        calls.push({ url, method: init.method });
        return Promise.resolve({ ok: status < 300, status });
      },
    });
    await deleting.delete('households/h1/images/a.jpg');
    status = 404;
    await deleting.delete('households/h1/images/a.jpg');
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe('DELETE');
    expect(url.host).toBe(HOST);
    expect(url.pathname).toBe('/households/h1/images/a.jpg');
    expect(url.searchParams.get('q-header-list')).toBe('host');
    const keyTime = url.searchParams.get('q-key-time')!;
    const httpString = `delete\n/households/h1/images/a.jpg\n\nhost=${HOST}\n`;
    expect(url.searchParams.get('q-signature'))
      .toBe(hmac(hmac(config.secretKey, keyTime), `sha1\n${keyTime}\n${sha1(httpString)}\n`));
  });

  it('throws on other failures so the caller retries later', async () => {
    const failing = createCosStorage(config, { fetch: () => Promise.resolve({ ok: false, status: 403 }) });
    await expect(failing.delete('a.jpg')).rejects.toThrow('403');
  });
});

describe('createCosStorage config', () => {
  it('fails closed on malformed bucket, region, or credentials', () => {
    expect(() => createCosStorage({ ...config, bucket: 'nobucketappid' })).toThrow();
    expect(() => createCosStorage({ ...config, bucket: 'evil.example.com/x-123' })).toThrow();
    expect(() => createCosStorage({ ...config, region: 'ap-shanghai.evil.com/' })).toThrow();
    expect(() => createCosStorage({ ...config, secretId: ' ' })).toThrow();
    expect(() => createCosStorage({ ...config, secretKey: '' })).toThrow();
  });
});
