// Dependency-free and erasable-syntax only: scripts/build.mjs imports this file directly
// (Node type stripping), so build time and run time apply the same URL rules.

export type EnvVersion = 'develop' | 'trial' | 'release';

export interface ApiEndpoints {
  /** HTTPS base URL for trial and release; empty string when not set at build time. */
  apiBaseUrl: string;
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
/** Public DNS name with an alphabetic TLD: rejects IP literals, `localhost` and dotless intranet names. */
const PUBLIC_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

function parseBaseUrl(raw: string): { protocol: string; host: string; url: string } {
  const url = raw.trim().replace(/\/+$/, '');
  const match = BASE_URL_PATTERN.exec(url);
  const protocol = match?.[1];
  const host = match?.[2];
  if (protocol === undefined || host === undefined) {
    throw new ConfigError(`接口地址格式不正确：${raw}`);
  }
  return { protocol, host: host.toLowerCase().replace(/\.$/, ''), url };
}

/** Trial/release base URL: HTTPS on a public domain name, as WeChat server domains require. */
export function checkReleaseBaseUrl(raw: string): string {
  const { protocol, host, url } = parseBaseUrl(raw);
  if (protocol !== 'https') {
    throw new ConfigError(`体验版和正式版的接口地址必须使用 HTTPS：${raw}`);
  }
  if (!PUBLIC_HOST_PATTERN.test(host) || host.endsWith('.localhost')) {
    throw new ConfigError(`体验版和正式版的接口地址必须是公网域名，不能是本机、IP 或内网主机名：${raw}`);
  }
  return url;
}

/** Developer-tools base URL; plain HTTP to a local server is allowed here only. */
export function checkDevBaseUrl(raw: string): string {
  return parseBaseUrl(raw).url;
}

/** Picks the base URL for the running build; trial/release never fall back to the development address. */
export function resolveApiBaseUrl(envVersion: EnvVersion, endpoints: ApiEndpoints): string {
  if (envVersion === 'develop') {
    return checkDevBaseUrl(endpoints.devApiBaseUrl);
  }
  if (endpoints.apiBaseUrl.trim() === '') {
    throw new ConfigError('未配置线上接口地址：构建体验版或正式版时请设置 MP_API_BASE_URL');
  }
  return checkReleaseBaseUrl(endpoints.apiBaseUrl);
}
