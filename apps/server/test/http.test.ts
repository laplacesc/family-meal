import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ERROR_CODES } from '@family-meal/shared';
import { buildApp } from '../src/app';
import { AppError } from '../src/errors';

let app: ReturnType<typeof buildApp>;
beforeEach(() => { app = buildApp(); });
afterEach(() => app.close());

it('responds to health checks', async () => {
  const response = await app.inject('/healthz');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
});

it('accepts bodiless JSON requests the way wx.request sends them', async () => {
  app.post('/action', () => ({ done: true }));
  const empty = await app.inject({ method: 'POST', url: '/action', headers: { 'content-type': 'application/json' } });
  expect(empty.statusCode).toBe(200);
  const malformed = await app.inject({ method: 'POST', url: '/action', headers: { 'content-type': 'application/json' }, payload: '{' });
  expect(malformed.json()).toEqual({ error: { code: ERROR_CODES.BAD_REQUEST, message: expect.any(String) } });
});

describe('HTTP errors', () => {
  it.each([
    ['/missing', 404, ERROR_CODES.NOT_FOUND],
    ['/conflict', 409, ERROR_CODES.CONFLICT],
    ['/invalid', 422, ERROR_CODES.VALIDATION_FAILED],
    ['/fault', 500, ERROR_CODES.INTERNAL],
  ])('maps %s to status %i without exposing internal details', async (url, status, code) => {
    app.get('/conflict', () => { throw new AppError(409, ERROR_CODES.CONFLICT, '餐次已存在'); });
    app.get('/invalid', () => z.string().parse(undefined));
    app.get('/fault', () => { throw new Error('internal-secret'); });
    const response = await app.inject(url);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ error: { code, message: expect.any(String) } });
    expect(response.body).not.toContain('internal-secret');
  });
});
