import { fileURLToPath } from "node:url";

const DEFAULT_API_URL = "http://127.0.0.1:8080";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 300_000;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WHITESPACE = /\s/;
const IPV4_LOOPBACK =
  /^127\.(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Config {
  readonly apiUrl: string;
  readonly apiToken: string | undefined;
  readonly deliveryToken: string | undefined;
  readonly previewToken: string | undefined;
  readonly requestTimeoutMs: number;
  readonly openapiPath: string;
  readonly secrets: readonly string[];
}

export interface ParseConfigOptions {
  readonly openapiPath?: string;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") {
    return true;
  }
  return IPV4_LOOPBACK.test(lower);
}

function parseAllowInsecureHttp(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") {
    return false;
  }
  if (raw === "1" || raw === "true") {
    return true;
  }
  if (raw === "0" || raw === "false") {
    return false;
  }
  throw new ConfigError("SANGUINE_ALLOW_INSECURE_HTTP must be 'true', 'false', '1', or '0'");
}

function parseTimeout(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new ConfigError(
      `SANGUINE_REQUEST_TIMEOUT_MS must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
    );
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    throw new ConfigError(
      `SANGUINE_REQUEST_TIMEOUT_MS must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

function parseToken(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (CONTROL_CHARS.test(raw) || WHITESPACE.test(raw)) {
    throw new ConfigError(`${name} must not contain whitespace or ASCII control characters`);
  }
  return raw;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeIndex = rawUrl.indexOf("://");
  if (schemeIndex === -1) {
    return false;
  }
  const afterScheme = rawUrl.slice(schemeIndex + 3);
  const slashIndex = afterScheme.search(/[/?#]/);
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  return authority.includes("@");
}

function parseApiUrl(env: NodeJS.ProcessEnv, allowInsecureHttp: boolean): string {
  let raw: string;
  let sourceName: string;

  if (env.SANGUINE_API_URL !== undefined && env.SANGUINE_API_URL !== "") {
    raw = env.SANGUINE_API_URL;
    sourceName = "SANGUINE_API_URL";
  } else if (env.SANGUINE_LISTEN !== undefined && env.SANGUINE_LISTEN !== "") {
    if (CONTROL_CHARS.test(env.SANGUINE_LISTEN) || WHITESPACE.test(env.SANGUINE_LISTEN)) {
      throw new ConfigError("SANGUINE_LISTEN must not contain whitespace or ASCII control characters");
    }
    if (env.SANGUINE_LISTEN.includes("://") || env.SANGUINE_LISTEN.includes("@")) {
      throw new ConfigError("SANGUINE_LISTEN must be a host:port address without scheme or credentials");
    }
    raw = `http://${env.SANGUINE_LISTEN}`;
    sourceName = "SANGUINE_LISTEN";
  } else {
    return DEFAULT_API_URL;
  }

  if (CONTROL_CHARS.test(raw) || raw.trim() !== raw) {
    throw new ConfigError(`${sourceName} must not contain leading/trailing whitespace or control characters`);
  }

  if (hasAuthorityAtSign(raw)) {
    throw new ConfigError(`${sourceName} must not contain embedded URL credentials`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${sourceName} must be a valid http:// or https:// URL`);
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError(`${sourceName} must not contain embedded URL credentials`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${sourceName} must use http:// or https://`);
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ConfigError(`${sourceName} must not include a query string or fragment`);
  }

  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new ConfigError(
      `${sourceName} must be a base origin without a path prefix (for example http://127.0.0.1:8080)`,
    );
  }

  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new ConfigError(
      "Plain http:// SANGUINE_API_URL is restricted to loopback hosts by default; use https:// or set SANGUINE_ALLOW_INSECURE_HTTP=true",
    );
  }

  return parsed.origin;
}

export function defaultOpenApiPath(): string {
  return fileURLToPath(new URL("../../docs/openapi.json", import.meta.url));
}

export function collectSecretsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const secrets: string[] = [];
  if (typeof env.SANGUINE_API_TOKEN === "string" && env.SANGUINE_API_TOKEN.length > 0) {
    secrets.push(env.SANGUINE_API_TOKEN);
  }
  if (typeof env.SANGUINE_DELIVERY_TOKEN === "string" && env.SANGUINE_DELIVERY_TOKEN.length > 0) {
    secrets.push(env.SANGUINE_DELIVERY_TOKEN);
  }
  if (typeof env.SANGUINE_PREVIEW_TOKEN === "string" && env.SANGUINE_PREVIEW_TOKEN.length > 0) {
    secrets.push(env.SANGUINE_PREVIEW_TOKEN);
  }
  return secrets;
}

export function parseConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ParseConfigOptions = {},
): Config {
  const secrets = collectSecretsFromEnv(env);
  const allowInsecureHttp = parseAllowInsecureHttp(env.SANGUINE_ALLOW_INSECURE_HTTP);
  const apiUrl = parseApiUrl(env, allowInsecureHttp);
  const apiToken = parseToken("SANGUINE_API_TOKEN", env.SANGUINE_API_TOKEN);
  const deliveryToken = parseToken("SANGUINE_DELIVERY_TOKEN", env.SANGUINE_DELIVERY_TOKEN);
  const previewToken = parseToken("SANGUINE_PREVIEW_TOKEN", env.SANGUINE_PREVIEW_TOKEN);
  const requestTimeoutMs = parseTimeout(env.SANGUINE_REQUEST_TIMEOUT_MS);
  const openapiPath = options.openapiPath ?? defaultOpenApiPath();

  return {
    apiUrl,
    apiToken,
    deliveryToken,
    previewToken,
    requestTimeoutMs,
    openapiPath,
    secrets,
  };
}
