import { expect, it } from 'vitest';
import { createApiClient } from '../src/services/api';
import type { ApiTarget } from '../src/services/base-url';
import { SessionStore } from '../src/services/session';
import { wakeServer } from '../src/services/wake';
import { FakeServer, FakeWx, MemoryStorage, json, type Reply, type SentRequest } from './helpers/fake-wx';

const container: ApiTarget = { kind: 'container', env: 'family-meal-env', service: 'family-meal' };

function setup(respond: (req: SentRequest, server: FakeServer) => Reply | undefined) {
  const server = new FakeServer();
  const wx = new FakeWx(req => respond(req, server) ?? server.handle(req));
  const api = createApiClient({ wx, session: new SessionStore(new MemoryStorage()), target: () => container });
  return { wx, api };
}

it('warms the database first, then asks for a tick as a logged-in user', async () => {
  const { wx, api } = setup(req => (req.url.endsWith('/internal/tick') ? json(200, { status: 'ran' }) : undefined));
  await wakeServer(api);
  expect(wx.containerCalls.map(c => c.path)).toEqual(['/healthz/db', '/auth/login', '/internal/tick']);
  expect(wx.containerCalls[0]!.header.Authorization).toBeUndefined();
});

it('retries the warm-up once after a cold-start timeout', async () => {
  let warmups = 0;
  const { wx, api } = setup(req => {
    if (req.url.endsWith('/healthz/db') && ++warmups === 1) return { fail: 'timeout', errCode: 102002 };
    return req.url.endsWith('/internal/tick') ? json(200, { status: 'ran' }) : undefined;
  });
  await wakeServer(api);
  expect(wx.containerCalls.map(c => c.path)).toEqual(['/healthz/db', '/healthz/db', '/auth/login', '/internal/tick']);
});

it('gives up quietly when the server stays unreachable, without logging in', async () => {
  const { wx, api } = setup(() => ({ fail: 'timeout', errCode: 102002 }));
  await expect(wakeServer(api)).resolves.toBeUndefined();
  expect(wx.containerCalls.map(c => c.path)).toEqual(['/healthz/db', '/healthz/db']);
  expect(wx.loginCalls).toBe(0);
});

it('swallows a failing tick: the next launch tries again', async () => {
  const { api } = setup(req => (req.url.endsWith('/internal/tick') ? json(500, { error: { code: 'INTERNAL', message: 'x' } }) : undefined));
  await expect(wakeServer(api)).resolves.toBeUndefined();
});
