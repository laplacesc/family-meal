import { expect, it } from 'vitest';
import { ConfigError, resolveApiBaseUrl } from '../src/services/base-url';

const local = { apiBaseUrl: '', devApiBaseUrl: 'http://127.0.0.1:3000' };

it('uses the development API only in develop', () => {
  const endpoints = { ...local, apiBaseUrl: 'https://api.example.com/v1/' };
  expect(resolveApiBaseUrl('develop', endpoints)).toBe(local.devApiBaseUrl);
  expect(resolveApiBaseUrl('trial', endpoints)).toBe('https://api.example.com/v1');
  expect(resolveApiBaseUrl('release', endpoints)).toBe('https://api.example.com/v1');
});

it.each(['trial', 'release'] as const)('fails closed when %s has no API base URL', (envVersion) => {
  expect(() => resolveApiBaseUrl(envVersion, local)).toThrow(ConfigError);
});

it.each([
  'http://api.example.com',
  'https://localhost',
  'https://api.localhost.',
  'https://127.0.0.1',
  'https://[::1]',
  'https://2130706433',
  'https://localhost:8443',
  'https://user:pass@api.example.com',
  'https://api.example.com?host=localhost',
])('rejects %s as a release endpoint', (apiBaseUrl) => {
  expect(() => resolveApiBaseUrl('release', { ...local, apiBaseUrl })).toThrow(ConfigError);
});
