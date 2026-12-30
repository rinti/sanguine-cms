import type { AuthRequirement, HttpMethod } from "./catalog.js";
import type { Config } from "./config.js";
import { extractInlineSecrets, redactDiagnosticText } from "./redact.js";

export interface HttpErrorPayload {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly status?: number;
  readonly request_id?: string;
  readonly retry_after?: number;
  readonly lease?: { holder_name: string; expires_at_ms: number };
}

export type HttpResult<T = unknown> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly requestId?: string;
      readonly etag?: string;
      readonly data: T;
    }
  | {
      readonly ok: false;
      readonly error: HttpErrorPayload;
    };

export interface BinaryPayload {
  readonly content_type: string;
  readonly content_disposition: string;
  readonly byte_size: number;
  readonly content_base64: string;
}

export interface HttpRequestOptions {
  readonly method: HttpMethod;
  readonly path: string;
  readonly auth: AuthRequirement;
  readonly body?: unknown;
  readonly ifNoneMatch?: string;
  readonly rawBody?: Uint8Array;
  readonly contentType?: string;
  readonly responseMode?: "json" | "binary";
}

type FetchLike = typeof fetch;

function parseRetryAfter(raw: string | null): number | undefined {
  if (raw === null || !/^[0-9]+$/.test(raw.trim())) {
    return undefined;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function extractApiFailure(parsed: unknown): { code: string; path: string } | undefined {
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const errorObj = (parsed as Record<string, unknown>).error;
  if (typeof errorObj !== "object" || errorObj === null) {
    return undefined;
  }
  const code = (errorObj as Record<string, unknown>).code;
  const path = (errorObj as Record<string, unknown>).path;
  if (typeof code === "string") {
    return { code, path: typeof path === "string" ? path : "" };
  }
  return undefined;
}

export class SanguineHttpClient {
  readonly #config: Config;
  readonly #fetch: FetchLike;

  constructor(config: Config, fetchImpl: FetchLike = fetch) {
    this.#config = config;
    this.#fetch = fetchImpl;
  }

  async request<T = unknown>(options: HttpRequestOptions): Promise<HttpResult<T>> {
    const responseMode = options.responseMode ?? "json";
    const headers: Record<string, string> = {
      Accept: responseMode === "binary" ? "*/*" : "application/json",
    };

    if (options.auth === "manage") {
      if (!this.#config.apiToken) {
        return {
          ok: false,
          error: {
            code: "missing_credential",
            path: "",
            message: "SANGUINE_API_TOKEN is required for /v1/manage/* operations",
          },
        };
      }
      headers.Authorization = `Bearer ${this.#config.apiToken}`;
    } else if (options.auth === "delivery") {
      if (!this.#config.deliveryToken) {
        return {
          ok: false,
          error: {
            code: "missing_credential",
            path: "",
            message: "SANGUINE_DELIVERY_TOKEN is required for /v1/delivery/* operations",
          },
        };
      }
      headers.Authorization = `Bearer ${this.#config.deliveryToken}`;
      if (options.ifNoneMatch !== undefined) {
        if (options.ifNoneMatch.length > 1024 || !/^[ -~]+$/.test(options.ifNoneMatch)) {
          return { ok: false, error: {
            code: "invalid_arguments", path: "/if_none_match", message: "Expected a printable ASCII validator",
          } };
        }
        headers["If-None-Match"] = options.ifNoneMatch;
      }
    } else if (options.auth === "preview") {
      if (!this.#config.previewToken) {
        return {
          ok: false,
          error: {
            code: "missing_credential",
            path: "",
            message: "SANGUINE_PREVIEW_TOKEN is required for /v1/preview/* operations",
          },
        };
      }
      headers.Authorization = `Bearer ${this.#config.previewToken}`;
    }

    let requestBody: BodyInit | undefined;
    if (options.rawBody !== undefined) {
      if (options.contentType) {
        headers["Content-Type"] = options.contentType;
      }
      requestBody = Buffer.from(options.rawBody);
    } else if (options.method !== "GET" && options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(options.body);
    }

    const requestSecrets = [...this.#config.secrets, ...extractInlineSecrets(options.body)];

    const url = `${this.#config.apiUrl}${options.path}`;

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: options.method,
        headers,
        body: requestBody,
        redirect: "error",
        signal: AbortSignal.timeout(this.#config.requestTimeoutMs),
      });
    } catch (error) {
      const errName = error instanceof Error ? error.name : "";
      if (errName === "TimeoutError" || errName === "AbortError") {
        return {
          ok: false,
          error: {
            code: "request_timeout",
            path: "",
            message: `Request timed out after ${this.#config.requestTimeoutMs}ms`,
          },
        };
      }
      const rawMessage = error instanceof Error ? error.message : "Network request failed";
      return {
        ok: false,
        error: {
          code: "network_error",
          path: "",
          message: redactDiagnosticText(rawMessage, requestSecrets),
        },
      };
    }

    const requestId = response.headers.get("x-request-id") ?? undefined;
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));

    const etag = options.auth === "delivery" ? response.headers.get("etag") : null;
    const metadata = etag && /^"[0-9a-f]{64}"$/.test(etag) ? { etag } : {};
    if (response.status === 304 && headers["If-None-Match"]) {
      return { ok: true, status: 304, ...metadata, data: { not_modified: true } as T };
    }
    if (response.ok && responseMode === "binary") {
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : "Failed to read binary response body";
        return {
          ok: false,
          error: {
            code: "network_error",
            path: "",
            status: response.status,
            ...(requestId !== undefined ? { request_id: redactDiagnosticText(requestId, requestSecrets) } : {}),
            message: redactDiagnosticText(rawMessage, requestSecrets),
          },
        };
      }
      const payload: BinaryPayload = {
        content_type: response.headers.get("content-type") ?? "application/octet-stream",
        content_disposition: response.headers.get("content-disposition") ?? "",
        byte_size: bytes.length,
        content_base64: bytes.toString("base64"),
      };
      return {
        ok: true,
        status: response.status,
        ...(requestId !== undefined ? { requestId } : {}),
        ...metadata,
        data: payload as T,
      };
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "Failed to read HTTP response body";
      return {
        ok: false,
        error: {
          code: "network_error",
          path: "",
          status: response.status,
          ...(requestId !== undefined ? { request_id: redactDiagnosticText(requestId, requestSecrets) } : {}),
          message: redactDiagnosticText(rawMessage, requestSecrets),
        },
      };
    }

    let parsed: unknown;
    let parsedOk = false;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
        parsedOk = true;
      } catch {
        parsedOk = false;
      }
    }

    if (response.ok) {
      if (!parsedOk) {
        return {
          ok: false,
          error: {
            code: "invalid_response",
            path: "",
            status: response.status,
            ...(requestId !== undefined ? { request_id: redactDiagnosticText(requestId, requestSecrets) } : {}),
            message: `Expected valid JSON response from Sanguine API (HTTP ${response.status})`,
          },
        };
      }
      return {
        ok: true,
        status: response.status,
        ...(requestId !== undefined ? { requestId } : {}),
        ...metadata,
        data: parsed as T,
      };
    }

    const errorSecrets = [...requestSecrets, ...extractInlineSecrets(parsed)];
    const apiFailure = parsedOk ? extractApiFailure(parsed) : undefined;
    const code = redactDiagnosticText(apiFailure?.code ?? `http_${response.status}`, errorSecrets);
    const path = redactDiagnosticText(apiFailure?.path ?? "", errorSecrets);
    // Whitelist the display fields needed for recovery. Never forward a generation in an error.
    const lease = code === "lease_held" ? (parsed as { lease?: Record<string, unknown> }).lease : undefined;
    const message = redactDiagnosticText(
      apiFailure !== undefined
        ? `Sanguine API returned HTTP ${response.status} (${apiFailure.code})`
        : `Sanguine API returned HTTP ${response.status}`,
      errorSecrets,
    );

    return {
      ok: false,
      error: {
        code,
        path,
        status: response.status,
        ...(requestId !== undefined ? { request_id: redactDiagnosticText(requestId, errorSecrets) } : {}),
        ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}),
        ...(typeof lease?.holder_name === "string" && typeof lease.expires_at_ms === "number"
          ? { lease: { holder_name: redactDiagnosticText(lease.holder_name, errorSecrets), expires_at_ms: lease.expires_at_ms } }
          : {}),
        message,
      },
    };
  }
}
