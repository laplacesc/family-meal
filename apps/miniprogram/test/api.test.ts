import { describe, expect, it } from 'vitest';
import { ApiError, NetworkError, createApiClient, type ApiClient } from '../src/services/api';
import { ConfigError, type ApiTarget } from '../src/services/base-url';
import { SessionStore } from '../src/services/session';
import { BASE, FakeServer, FakeWx, MemoryStorage, deferred, flush, json, nth, type Reply, type Responder } from './helpers/fake-wx';

interface Setup {
  wx: FakeWx;
  server: FakeServer;
  session: SessionStore;
  storage: MemoryStorage;
  api: ApiClient;
}

function setup(respond?: Responder, baseUrl: () => string = () => BASE): Setup {
  const server = new FakeServer();
  const wx = new FakeWx(respond ?? server.handle);
  const storage = new MemoryStorage();
  const session = new SessionStore(storage);
  const api = createApiClient({ wx, session, target: (): ApiTarget => ({ kind: 'url', baseUrl: baseUrl() }) });
  return { wx, server, session, storage, api };
}

/** Wraps FakeServer so chosen paths answer only after their gate opens. */
function gated(server: FakeServer, gates: Map<string, Promise<void>>): Responder {
  return async (req) => {
    await gates.get(req.url);
    return server.handle(req);
  };
}

describe('request headers', () => {
  it('sends Authorization and X-Household-Id from the shared session state', async () => {
    const { api, wx, server, session } = setup();
    server.validToken = 'tok';
    session.setToken('tok');
    session.setHouseholdId('h-1');

    await expect(api.request({ path: '/dishes' })).resolves.toEqual({ ok: true, household: 'h-1' });

    expect(nth(wx.requests, 0).header).toEqual({ Authorization: 'Bearer tok', 'X-Household-Id': 'h-1' });
    expect(wx.loginCalls).toBe(0);
  });

  it('omits X-Household-Id when no household is selected and picks up a later switch', async () => {
    const { api, wx, server, session } = setup();
    server.validToken = 'tok';
    session.setToken('tok');

    await api.request({ path: '/households' });
    session.setHouseholdId('h-2');
    await api.request({ path: '/dishes' });

    expect(nth(wx.requests, 0).header).toEqual({ Authorization: 'Bearer tok' });
    expect(nth(wx.requests, 1).header['X-Household-Id']).toBe('h-2');
  });

  it('keeps session state in wx storage across a restart', async () => {
    const { session, storage } = setup();
    session.setToken('tok');
    session.setHouseholdId('h-1');

    const restarted = new SessionStore(storage);
    expect(restarted.token).toBe('tok');
    expect(restarted.householdId).toBe('h-1');

    restarted.setToken(null);
    expect(new SessionStore(storage).token).toBeNull();
  });

  it('sends no credentials and never logs in with auth:false, even when the server says 401', async () => {
    const { api, wx, session } = setup(() => json(401, { error: { code: 'UNAUTHORIZED', message: 'no' } }));
    session.setToken('tok');
    session.setHouseholdId('h-1');

    await expect(api.request({ path: '/healthz', auth: false })).rejects.toMatchObject({ status: 401 });

    expect(wx.requests).toHaveLength(1);
    expect(nth(wx.requests, 0).header).toEqual({});
    expect(wx.loginCalls).toBe(0);
  });

  it('rejects paths without a leading slash before sending anything', async () => {
    const { api, wx } = setup();
    await expect(api.request({ path: 'dishes' })).rejects.toThrow('必须以 /');
    expect(wx.requests).toHaveLength(0);
  });
});

describe('401 re-login and replay', () => {
  it('logs in again and replays the original request once, keeping method, body and household', async () => {
    const { api, wx, server, session } = setup();
    session.setToken('expired');
    session.setHouseholdId('h-1');

    const result = await api.request({ path: '/dishes', method: 'POST', data: { name: '红烧肉' } });

    expect(result).toEqual({ ok: true, household: 'h-1' });
    expect(wx.loginCalls).toBe(1);
    expect(server.issued).toBe(1);
    expect(session.token).toBe('token-1');
    const attempts = wx.to('/dishes');
    expect(attempts).toHaveLength(2);
    expect(nth(attempts, 0).header.Authorization).toBe('Bearer expired');
    expect(nth(attempts, 1)).toMatchObject({
      method: 'POST',
      data: { name: '红烧肉' },
      header: { Authorization: 'Bearer token-1', 'X-Household-Id': 'h-1' },
    });
    expect(nth(wx.to('/auth/login'), 0)).toMatchObject({ method: 'POST', data: { code: 'code-1' }, header: {} });
  });

  it('replays only once: a second 401 surfaces and does not loop', async () => {
    const unauthorized = json(401, { error: { code: 'UNAUTHORIZED', message: '未登录' } });
    const { api, wx, session } = setup((req) => (req.url.endsWith('/auth/login') ? json(200, { token: 'fresh', user: {} }) : unauthorized));
    session.setToken('old');

    await expect(api.request({ path: '/dishes' })).rejects.toMatchObject({ name: 'ApiError', status: 401, code: 'UNAUTHORIZED' });

    expect(wx.loginCalls).toBe(1);
    expect(wx.to('/dishes')).toHaveLength(2);
  });

  it('does not re-login for other errors such as 403 or 404', async () => {
    const { api, wx, session } = setup(() => json(404, { error: { code: 'NOT_FOUND', message: '资源不存在' } }));
    session.setToken('tok');

    await expect(api.request({ path: '/dishes/x' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND', message: '资源不存在' });
    expect(wx.loginCalls).toBe(0);
    expect(wx.requests).toHaveLength(1);
  });

  it('coalesces concurrent 401s into one login and replays every request with the new token', async () => {
    const { api, wx, session } = setup();
    session.setToken('expired');
    session.setHouseholdId('h-1');
    const gate = deferred<void>();
    wx.loginGate = gate.promise;

    const calls = [api.request({ path: '/a' }), api.request({ path: '/b' }), api.request({ path: '/c' })];
    await flush();
    // All three were rejected and are waiting on the single in-flight login.
    expect(wx.requests).toHaveLength(3);
    expect(wx.loginCalls).toBe(1);

    gate.resolve();
    await expect(Promise.all(calls)).resolves.toEqual([
      { ok: true, household: 'h-1' },
      { ok: true, household: 'h-1' },
      { ok: true, household: 'h-1' },
    ]);

    expect(wx.loginCalls).toBe(1);
    expect(wx.to('/auth/login')).toHaveLength(1);
    const replays = ['/a', '/b', '/c'].map((path) => nth(wx.to(path), 1));
    for (const replay of replays) {
      expect(replay.header.Authorization).toBe('Bearer token-1');
    }
    expect(session.token).toBe('token-1');
  });

  it('replays a late 401 with the already-rotated token instead of logging in again', async () => {
    const server = new FakeServer();
    const slowA = deferred<void>();
    const { api, wx, session } = setup(gated(server, new Map([[`${BASE}/a`, slowA.promise]])));
    session.setToken('expired');

    const a = api.request({ path: '/a' });
    const b = api.request({ path: '/b' });
    // B's 401 → login → replay finishes while A is still in flight with the old token.
    await expect(b).resolves.toEqual({ ok: true, household: null });
    expect(wx.loginCalls).toBe(1);

    slowA.resolve();
    await expect(a).resolves.toEqual({ ok: true, household: null });

    expect(wx.loginCalls).toBe(1);
    expect(server.issued).toBe(1);
    expect(nth(wx.to('/a'), 1).header.Authorization).toBe('Bearer token-1');
  });

  it('replays against the household the call started with when the user switches mid-flight', async () => {
    const server = new FakeServer();
    const gate = deferred<void>();
    const { api, wx, session } = setup(gated(server, new Map([[`${BASE}/dishes`, gate.promise]])));
    session.setToken('expired');
    session.setHouseholdId('h-1');

    const call = api.request({ path: '/dishes' });
    await flush();
    session.setHouseholdId('h-2');
    gate.resolve();

    await expect(call).resolves.toEqual({ ok: true, household: 'h-1' });
    expect(nth(wx.to('/dishes'), 1).header['X-Household-Id']).toBe('h-1');
  });

  it('logs in first when there is no token, once for concurrent callers, without a wasted 401', async () => {
    const { api, wx, session } = setup();
    const gate = deferred<void>();
    wx.loginGate = gate.promise;

    const calls = [api.request({ path: '/a' }), api.request({ path: '/b' })];
    await flush();
    expect(wx.requests).toHaveLength(0);
    gate.resolve();
    await Promise.all(calls);

    expect(wx.loginCalls).toBe(1);
    expect(wx.to('/a')).toHaveLength(1);
    expect(wx.to('/b')).toHaveLength(1);
    expect(session.token).toBe('token-1');
  });

  it('rotates again on a later expiry: the login slot is released after each exchange', async () => {
    const { api, wx, server, session } = setup();
    session.setToken('expired');
    await api.request({ path: '/a' });
    server.validToken = 'revoked-by-server';
    await api.request({ path: '/b' });

    expect(wx.loginCalls).toBe(2);
    expect(session.token).toBe('token-2');
  });
});

describe('login failures', () => {
  it('clears the dead token, rejects every waiter, and lets a later call try again', async () => {
    const { api, wx, server, session } = setup();
    session.setToken('expired');
    wx.loginFailure = 'login:fail timeout';

    const calls = [api.request({ path: '/a' }), api.request({ path: '/b' })];
    const settled = await Promise.allSettled(calls);

    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    expect(nth(settled, 0)).toMatchObject({ reason: expect.any(NetworkError) });
    expect(wx.loginCalls).toBe(1);
    expect(session.token).toBeNull();
    expect(wx.to('/a')).toHaveLength(1);

    wx.loginFailure = null;
    await expect(api.request({ path: '/a' })).resolves.toEqual({ ok: true, household: null });
    expect(server.issued).toBe(1);
  });

  it('surfaces the server error when /auth/login itself is rejected and does not replay', async () => {
    const { api, wx, server, session } = setup();
    session.setToken('expired');
    server.loginReply = json(422, { error: { code: 'VALIDATION_FAILED', message: 'code 无效' } });

    await expect(api.request({ path: '/a' })).rejects.toMatchObject({ status: 422, code: 'VALIDATION_FAILED', message: 'code 无效' });

    expect(wx.to('/a')).toHaveLength(1);
    expect(session.token).toBeNull();
  });

  it('does not log the 401 from /auth/login itself into a login loop', async () => {
    const { api, wx, server } = setup();
    server.loginReply = json(401, { error: { code: 'UNAUTHORIZED', message: 'bad code' } });

    await expect(api.login()).rejects.toMatchObject({ status: 401 });
    expect(wx.loginCalls).toBe(1);
    expect(wx.requests).toHaveLength(1);
  });

  it('treats a login response without a token as a failure and stores nothing', async () => {
    const { api, wx, server, session } = setup();
    server.loginReply = json(200, { user: { id: 'u1' } });

    await expect(api.request({ path: '/a' })).rejects.toThrow('缺少 token');

    expect(session.token).toBeNull();
    expect(wx.to('/a')).toHaveLength(0);
  });
});

describe('failures other than 401', () => {
  it('reports a transport failure as NetworkError without logging in', async () => {
    const { api, wx, session } = setup((): Reply => ({ fail: 'request:fail url not in domain list' }));
    session.setToken('tok');

    const error = await api.request({ path: '/a' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe('request:fail url not in domain list');
    expect(wx.loginCalls).toBe(0);
    expect(wx.requests).toHaveLength(1);
  });

  it('does not retry when the replay itself fails at the network level', async () => {
    let calls = 0;
    const { api, wx, session } = setup((req): Reply => {
      if (req.url.endsWith('/auth/login')) {
        return json(200, { token: 'fresh', user: {} });
      }
      calls += 1;
      return calls === 1 ? json(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }) : { fail: 'request:fail timeout' };
    });
    session.setToken('old');

    await expect(api.request({ path: '/a' })).rejects.toBeInstanceOf(NetworkError);
    expect(wx.loginCalls).toBe(1);
    expect(wx.to('/a')).toHaveLength(2);
  });

  it('falls back to a generic message and no code for non-JSON or unknown error bodies', async () => {
    const bodies = [json(502, '<html>Bad Gateway</html>'), json(500, { error: { code: 'WHO_KNOWS', message: 'boom' } }), json(500, null)];
    const errors: ApiError[] = [];
    for (const body of bodies) {
      const { api, session } = setup(() => body);
      session.setToken('tok');
      errors.push((await api.request({ path: '/a' }).catch((e: unknown) => e)) as ApiError);
    }

    expect(nth(errors, 0)).toMatchObject({ status: 502, code: null, message: '请求失败（HTTP 502）' });
    // An unrecognised code is kept as a plain string for callers to compare, not narrowed to the union.
    expect(nth(errors, 1)).toMatchObject({ status: 500, code: 'WHO_KNOWS', message: 'boom' });
    expect(nth(errors, 2)).toMatchObject({ status: 500, code: null, message: '请求失败（HTTP 500）' });
  });

  it('passes through a 2xx with an empty body', async () => {
    const { api, session } = setup(() => json(204, ''));
    session.setToken('tok');
    await expect(api.request({ path: '/a', method: 'DELETE' })).resolves.toBe('');
  });
});

describe('base URL', () => {
  it('fails every request before sending when the base URL is not allowed, so no credentials leave the app', async () => {
    const { api, wx, session } = setup(undefined, () => {
      throw new ConfigError('未配置线上接口地址');
    });
    session.setToken('tok');

    await expect(api.request({ path: '/dishes' })).rejects.toBeInstanceOf(ConfigError);
    await expect(api.request({ path: '/healthz', auth: false })).rejects.toBeInstanceOf(ConfigError);
    await expect(api.login()).rejects.toBeInstanceOf(ConfigError);

    expect(wx.requests).toHaveLength(0);
    expect(wx.loginCalls).toBe(0);
  });

  it('reads the base URL per request', async () => {
    let base = BASE;
    const { api, wx, session } = setup((): Reply => json(200, {}), () => base);
    session.setToken('tok');

    await api.request({ path: '/a' });
    base = 'https://other.example.com';
    await api.request({ path: '/a' });

    expect(wx.requests.map((r) => r.url)).toEqual([`${BASE}/a`, 'https://other.example.com/a']);
  });
});

describe('WeChat Cloud Run (callContainer)', () => {
  const container: ApiTarget = { kind: 'container', env: 'family-meal-env', service: 'family-meal' };

  function cloud(respond?: Responder) {
    const server = new FakeServer();
    const wx = new FakeWx(respond ?? server.handle);
    const session = new SessionStore(new MemoryStorage());
    const api = createApiClient({ wx, session, target: () => container });
    return { wx, server, session, api };
  }

  it('sends the path, the service header and the session headers through callContainer, never wx.request', async () => {
    const { api, wx, session } = cloud();
    session.setHouseholdId('h-1');

    await expect(api.request({ path: '/dishes' })).resolves.toEqual({ ok: true, household: 'h-1' });

    expect(wx.requests).toHaveLength(0);
    expect(wx.containerCalls.map((c) => [c.config.env, c.path, c.method])).toEqual([
      ['family-meal-env', '/auth/login', 'POST'],
      ['family-meal-env', '/dishes', 'GET'],
    ]);
    expect(nth(wx.containerCalls, 1).header).toEqual({
      Authorization: 'Bearer token-1', 'X-Household-Id': 'h-1', 'X-WX-SERVICE': 'family-meal',
    });
    expect(nth(wx.containerCalls, 0).header).toEqual({ 'X-WX-SERVICE': 'family-meal' });
  });

  it('logs in again on 401 the same way as over wx.request', async () => {
    const { api, wx, server, session } = cloud();
    session.setToken('stale');
    server.validToken = 'fresh-but-unknown';

    await expect(api.request({ path: '/dishes' })).resolves.toEqual({ ok: true, household: null });
    expect(wx.loginCalls).toBe(1);
    expect(wx.containerCalls.map((c) => c.path)).toEqual(['/dishes', '/auth/login', '/dishes']);
  });

  it('reports a cold-start timeout (errCode 102002) as a NetworkError with a readable message', async () => {
    const { api } = cloud(() => ({ fail: 'cloud.callContainer:fail Error: errCode: 102002', errCode: 102002 }));
    const error = await api.request({ path: '/healthz/db', auth: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe('服务启动中，请稍后重试');
  });

  it('keeps WeChat\'s message for other container failures', async () => {
    const { api } = cloud(() => ({ fail: 'cloud.callContainer:fail Error: errCode: -501000 Path access permission error', errCode: -501000 }));
    await expect(api.request({ path: '/x', auth: false })).rejects.toThrow('Path access permission error');
  });

  it('fails with a NetworkError instead of crashing when the base library has no callContainer', async () => {
    const wx = new FakeWx(new FakeServer().handle);
    const api = createApiClient({
      wx: { request: (o) => wx.request(o), login: (o) => wx.login(o) },
      session: new SessionStore(new MemoryStorage()),
      target: () => container,
    });
    await expect(api.request({ path: '/x', auth: false })).rejects.toBeInstanceOf(NetworkError);
    expect(wx.requests).toHaveLength(0);
  });
});
