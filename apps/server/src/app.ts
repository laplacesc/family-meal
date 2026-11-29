import Fastify, { LogController } from 'fastify';
import { installErrors } from './errors';

export function buildApp({ logger = false } = {}) {
  // Invite tokens and WeChat signatures travel in URLs, so default request logs would persist them.
  const app = Fastify({ logger, logController: new LogController({ disableRequestLogging: true }) });
  installErrors(app);
  // wx.request always sends `content-type: application/json`, including for bodiless POST/PUT/DELETE.
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body: string, done) => {
    if (body === '') return done(null, undefined);
    parseJson(request, body, done);
  });
  app.get('/healthz', () => ({ status: 'ok' }));
  return app;
}
