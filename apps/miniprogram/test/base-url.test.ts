import { expect, it } from 'vitest';
import { ConfigError, resolveApiTarget } from '../src/services/base-url';

const endpoints = { cloudEnv: 'family-meal-d5gkkxec7d90fd16f', cloudService: 'family-meal', devApiBaseUrl: 'http://127.0.0.1:3000/' };

it('uses the local server only in develop', () => {
  expect(resolveApiTarget('develop', endpoints)).toEqual({ kind: 'url', baseUrl: 'http://127.0.0.1:3000' });
});

it.each(['trial', 'release'] as const)('sends %s through callContainer to the configured environment and service', (envVersion) => {
  expect(resolveApiTarget(envVersion, endpoints)).toEqual({
    kind: 'container', env: 'family-meal-d5gkkxec7d90fd16f', service: 'family-meal',
  });
});

it.each(['trial', 'release'] as const)('fails closed when %s has no Cloud Run environment or service', (envVersion) => {
  expect(() => resolveApiTarget(envVersion, { ...endpoints, cloudEnv: '' })).toThrow(ConfigError);
  expect(() => resolveApiTarget(envVersion, { ...endpoints, cloudService: ' ' })).toThrow(ConfigError);
});

it.each(['Family_Meal', 'family meal', '-leading', 'a'.repeat(64)])('rejects %s as an environment ID', (cloudEnv) => {
  expect(() => resolveApiTarget('release', { ...endpoints, cloudEnv })).toThrow(ConfigError);
});

it('never falls back to the development address outside develop', () => {
  expect(() => resolveApiTarget('release', { cloudEnv: '', cloudService: '', devApiBaseUrl: 'http://127.0.0.1:3000' })).toThrow(ConfigError);
});
