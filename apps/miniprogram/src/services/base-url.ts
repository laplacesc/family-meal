// Dependency-free and erasable-syntax only: scripts/build.mjs imports this file directly
// (Node type stripping), so build time and run time apply the same rules.

export type EnvVersion = 'develop' | 'trial' | 'release';

/** Where requests go: a URL (developer tools, local server) or a WeChat Cloud Run service via callContainer. */
export type ApiTarget =
  | { kind: 'url'; baseUrl: string }
  | { kind: 'container'; env: string; service: string };

export interface ApiEndpoints {
  /** Cloud Run environment ID for trial and release; empty string when not set at build time. */
  cloudEnv: string;
  /** Cloud Run service name for trial and release; empty string when not set at build time. */
  cloudService: string;
  /** Base URL inside the developer tools (`envVersion === 'develop'`), usually the local server. */
  devApiBaseUrl: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const BASE_URL_PATTERN = /^(https?):\/\/([^/:?#@\s]+)(?::\d{1,5})?(?:\/[^?#\s]*)?$/;
/** Cloud Run environment IDs and service names: lower-case letters, digits and hyphens. */
const CLOUD_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Developer-tools base URL; plain HTTP to a local server is allowed here only. */
export function checkDevBaseUrl(raw: string): string {
  const url = raw.trim().replace(/\/+$/, '');
  if (!BASE_URL_PATTERN.test(url)) {
    throw new ConfigError(`接口地址格式不正确：${raw}`);
  }
  return url;
}

/** A Cloud Run environment ID or service name, as `label` for the error message. */
export function checkCloudName(raw: string, label: string): string {
  const value = raw.trim();
  if (!CLOUD_NAME_PATTERN.test(value)) {
    throw new ConfigError(`${label}格式不正确：${raw}`);
  }
  return value;
}

/** Picks where the running build sends requests; trial/release never fall back to the development address. */
export function resolveApiTarget(envVersion: EnvVersion, endpoints: ApiEndpoints): ApiTarget {
  if (envVersion === 'develop') {
    return { kind: 'url', baseUrl: checkDevBaseUrl(endpoints.devApiBaseUrl) };
  }
  if (endpoints.cloudEnv.trim() === '' || endpoints.cloudService.trim() === '') {
    throw new ConfigError('未配置云托管环境：构建体验版或正式版时请设置 MP_CLOUD_ENV 和 MP_CLOUD_SERVICE');
  }
  return {
    kind: 'container',
    env: checkCloudName(endpoints.cloudEnv, '云托管环境 ID'),
    service: checkCloudName(endpoints.cloudService, '云托管服务名'),
  };
}
