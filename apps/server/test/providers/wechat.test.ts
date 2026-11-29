import { describe, expect, it } from 'vitest';
import { WechatError, createWechatProviders } from '../../src/providers/wechat.js';
import type { FetchLike } from '../../src/providers/wechat.js';

const config = { appid: 'wx-app', secret: 'super-secret-value' };

interface Call {
  url: URL;
  method: string;
  body: Record<string, unknown> | undefined;
}

type Reply = Response | Error | ((call: Call) => Response | Error);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const token = (value: string, expiresIn = 7200) => json({ access_token: value, expires_in: expiresIn });
const ok = (extra: Record<string, unknown> = {}) => json({ errcode: 0, errmsg: 'ok', ...extra });
const wxError = (errcode: number, errmsg = 'error') => json({ errcode, errmsg });
const textVerdict = (suggest: string) => ok({ result: { suggest, label: 100 }, detail: [], trace_id: 't' });

/** Scripted fetch: each endpoint path pops replies in order and fails the test when unscripted. */
function fakeWechat(script: Record<string, Reply[]>) {
  const calls: Call[] = [];
  let clock = 1_000_000;
  const fetch: FetchLike = async (raw, init) => {
    const url = new URL(raw);
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const call = { url, method: init.method ?? 'GET', body };
    calls.push(call);
    const reply = script[url.pathname]?.shift();
    if (!reply) throw new Error(`unscripted call to ${url.pathname}`);
    const resolved = typeof reply === 'function' ? reply(call) : reply;
    if (resolved instanceof Error) throw resolved;
    return resolved;
  };
  const providers = createWechatProviders(config, { fetch, now: () => clock });
  return {
    ...providers,
    calls,
    advance(ms: number) {
      clock += ms;
    },
    callsTo: (path: string) => calls.filter(call => call.url.pathname === path),
  };
}

const TOKEN = '/cgi-bin/stable_token';
const MSG = '/wxa/msg_sec_check';
const MEDIA = '/wxa/media_check_async';
const SEND = '/cgi-bin/message/subscribe/send';
const SESSION = '/sns/jscode2session';

async function caught(promise: Promise<unknown>): Promise<WechatError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(WechatError);
  return error as WechatError;
}

describe('access_token cache', () => {
  it('fetches a stable token once and reuses it while fresh', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [textVerdict('pass'), textVerdict('pass')] });

    await wx.contentChecker.checkText('o1', 2, 'a');
    wx.advance(60_000);
    await wx.contentChecker.checkText('o1', 2, 'b');

    const tokenCalls = wx.callsTo(TOKEN);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]?.method).toBe('POST');
    expect(tokenCalls[0]?.body).toEqual({
      grant_type: 'client_credential',
      appid: 'wx-app',
      secret: 'super-secret-value',
      force_refresh: false,
    });
    expect(wx.callsTo(MSG).map(call => call.url.searchParams.get('access_token'))).toEqual(['tok-1', 'tok-1']);
  });

  it('shares one in-flight token request between concurrent callers', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [textVerdict('pass'), textVerdict('pass')] });

    await Promise.all([wx.contentChecker.checkText('o1', 2, 'a'), wx.contentChecker.checkText('o1', 2, 'b')]);

    expect(wx.callsTo(TOKEN)).toHaveLength(1);
  });

  it('refreshes 5 minutes before expiry', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [MSG]: [textVerdict('pass'), textVerdict('pass'), textVerdict('pass')] });

    await wx.contentChecker.checkText('o1', 2, 'a');
    wx.advance((7200 - 300) * 1000 - 1);
    await wx.contentChecker.checkText('o1', 2, 'b');
    wx.advance(1);
    await wx.contentChecker.checkText('o1', 2, 'c');

    expect(wx.callsTo(TOKEN)).toHaveLength(2);
    expect(wx.callsTo(TOKEN)[1]?.body?.force_refresh).toBe(false);
    expect(wx.callsTo(MSG).map(call => call.url.searchParams.get('access_token'))).toEqual(['tok-1', 'tok-1', 'tok-2']);
  });

  it.each([40001, 40014, 42001])('force-refreshes and retries once on invalid token errcode %i', async errcode => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [MSG]: [wxError(errcode), textVerdict('pass')] });

    await expect(wx.contentChecker.checkText('o1', 2, 'a')).resolves.toBe(true);

    expect(wx.callsTo(TOKEN).map(call => call.body?.force_refresh)).toEqual([false, true]);
    expect(wx.callsTo(MSG).map(call => call.url.searchParams.get('access_token'))).toEqual(['tok-1', 'tok-2']);
  });

  it('gives up after one retry when the refreshed token is also rejected', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [MSG]: [wxError(40001), wxError(40001)] });

    const error = await caught(wx.contentChecker.checkText('o1', 2, 'a'));

    expect(error.errcode).toBe(40001);
    expect(wx.callsTo(TOKEN)).toHaveLength(2);
    expect(wx.callsTo(MSG)).toHaveLength(2);
  });

  it('keeps using the refreshed token afterwards', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [MSG]: [wxError(42001), textVerdict('pass'), textVerdict('pass')] });

    await wx.contentChecker.checkText('o1', 2, 'a');
    await wx.contentChecker.checkText('o1', 2, 'b');

    expect(wx.callsTo(TOKEN)).toHaveLength(2);
    expect(wx.callsTo(MSG).at(-1)?.url.searchParams.get('access_token')).toBe('tok-2');
  });

  it('rejects a malformed token response and retries the load on the next call', async () => {
    const wx = fakeWechat({ [TOKEN]: [json({ access_token: '', expires_in: 7200 }), token('tok-1')], [MSG]: [textVerdict('pass')] });

    const error = await caught(wx.contentChecker.checkText('o1', 2, 'a'));
    expect(error.retryable).toBe(false);

    await expect(wx.contentChecker.checkText('o1', 2, 'a')).resolves.toBe(true);
  });

  it('surfaces token endpoint errcodes without the AppSecret', async () => {
    const wx = fakeWechat({ [TOKEN]: [wxError(40125, 'invalid appsecret')] });

    const error = await caught(wx.contentChecker.checkText('o1', 2, 'a'));

    expect(error.errcode).toBe(40125);
    expect(error.retryable).toBe(false);
    expect(error.message).not.toContain(config.secret);
  });
});

describe('WechatAuth.code2Session', () => {
  it('exchanges the code for an openid', async () => {
    const wx = fakeWechat({ [SESSION]: [json({ openid: 'o-123', session_key: 'sk' })] });

    await expect(wx.auth.code2Session('code-1')).resolves.toEqual({ openid: 'o-123' });

    const call = wx.calls[0];
    expect(call?.method).toBe('GET');
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      appid: 'wx-app',
      secret: 'super-secret-value',
      js_code: 'code-1',
      grant_type: 'authorization_code',
    });
  });

  it('rejects an invalid code as non-retryable', async () => {
    const wx = fakeWechat({ [SESSION]: [wxError(40029, 'invalid code')] });

    const error = await caught(wx.auth.code2Session('bad'));

    expect(error.errcode).toBe(40029);
    expect(error.retryable).toBe(false);
  });

  it('treats system busy as retryable', async () => {
    const wx = fakeWechat({ [SESSION]: [wxError(-1, 'system error')] });

    expect((await caught(wx.auth.code2Session('c'))).retryable).toBe(true);
  });

  it('fails closed when the openid is missing', async () => {
    const wx = fakeWechat({ [SESSION]: [json({ session_key: 'sk' })] });

    expect((await caught(wx.auth.code2Session('c'))).retryable).toBe(false);
  });

  it('never puts the AppSecret in transport errors', async () => {
    const wx = fakeWechat({ [SESSION]: [call => new TypeError(`fetch failed ${call.url.href}`)] });

    const error = await caught(wx.auth.code2Session('c'));

    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(config.secret);
    expect(error.cause).toBeUndefined();
  });
});

describe('ContentChecker.checkText', () => {
  it('sends a v2 msg_sec_check request', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [textVerdict('pass')] });

    await wx.contentChecker.checkText('o1', 1, '昵称');

    expect(wx.callsTo(MSG)[0]?.body).toEqual({ openid: 'o1', scene: 1, version: 2, content: '昵称' });
  });

  it.each([
    ['pass', true],
    ['risky', false],
    ['review', false],
  ])('maps suggest %s to %s', async (suggest, expected) => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [textVerdict(suggest)] });

    await expect(wx.contentChecker.checkText('o1', 2, 'x')).resolves.toBe(expected);
  });

  it.each([
    ['unknown suggest', textVerdict('maybe')],
    ['missing result', ok()],
    ['non-JSON body', new Response('<html>', { status: 200 })],
  ])('fails closed on %s', async (_label, reply) => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [reply] });

    expect((await caught(wx.contentChecker.checkText('o1', 2, 'x'))).retryable).toBe(false);
  });

  it('throws on provider errcodes', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [wxError(40003, 'invalid openid')] });

    const error = await caught(wx.contentChecker.checkText('o1', 2, 'x'));

    expect(error.errcode).toBe(40003);
    expect(error.retryable).toBe(false);
  });

  it('marks HTTP 5xx as retryable', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MSG]: [json({}, 503)] });

    expect((await caught(wx.contentChecker.checkText('o1', 2, 'x'))).retryable).toBe(true);
  });
});

describe('ContentChecker.submitImage', () => {
  it('submits an image for async check and returns the trace_id', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MEDIA]: [ok({ trace_id: 'trace-9' })] });

    await expect(wx.contentChecker.submitImage('o1', 'https://cos.example/a.jpg', 4)).resolves.toBe('trace-9');

    expect(wx.callsTo(MEDIA)[0]?.body).toEqual({
      openid: 'o1',
      scene: 4,
      version: 2,
      media_url: 'https://cos.example/a.jpg',
      media_type: 2,
    });
  });

  it('fails closed without a trace_id', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MEDIA]: [ok()] });

    expect((await caught(wx.contentChecker.submitImage('o1', 'https://x', 1))).retryable).toBe(false);
  });

  it('retries once with a fresh token', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [MEDIA]: [wxError(40001), ok({ trace_id: 't2' })] });

    await expect(wx.contentChecker.submitImage('o1', 'https://x', 1)).resolves.toBe('t2');
  });

  it('throws on provider errcodes', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [MEDIA]: [wxError(45009, 'quota')] });

    expect((await caught(wx.contentChecker.submitImage('o1', 'https://x', 1))).errcode).toBe(45009);
  });
});

describe('SubscribeSender.send', () => {
  const message = {
    openid: 'o1',
    templateId: 'tpl-1',
    page: 'pages/meal/index?id=1',
    data: { thing1: { value: '晚餐' } },
  };

  it('sends the message', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [SEND]: [ok()] });

    await expect(wx.subscribeSender.send(message)).resolves.toBe('sent');

    expect(wx.callsTo(SEND)[0]?.body).toEqual({
      touser: 'o1',
      template_id: 'tpl-1',
      page: 'pages/meal/index?id=1',
      data: { thing1: { value: '晚餐' } },
      lang: 'zh_CN',
    });
  });

  it('reports a user refusal (43101) as refused', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [SEND]: [wxError(43101, 'user refuse to accept the msg')] });

    await expect(wx.subscribeSender.send(message)).resolves.toBe('refused');
  });

  it('throws a non-retryable error for other errcodes', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [SEND]: [wxError(40037, 'invalid template_id')] });

    const error = await caught(wx.subscribeSender.send(message));

    expect(error.errcode).toBe(40037);
    expect(error.retryable).toBe(false);
  });

  it('throws a retryable error on network failure', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [SEND]: [new TypeError('fetch failed')] });

    const error = await caught(wx.subscribeSender.send(message));

    expect(error.retryable).toBe(true);
    expect(error.errcode).toBeUndefined();
  });

  it('throws a retryable error on timeout', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1')], [SEND]: [new DOMException('timed out', 'TimeoutError')] });

    expect((await caught(wx.subscribeSender.send(message))).retryable).toBe(true);
  });

  it('retries once with a fresh token', async () => {
    const wx = fakeWechat({ [TOKEN]: [token('tok-1'), token('tok-2')], [SEND]: [wxError(42001), ok()] });

    await expect(wx.subscribeSender.send(message)).resolves.toBe('sent');
  });
});
