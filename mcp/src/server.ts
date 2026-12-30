import { readFile } from "node:fs/promises";
import { RESOURCES, ENTRY_TEMPLATES, TOOLS, type AuthRequirement, type ToolDefinition } from "./catalog.js";
import type { Config } from "./config.js";
import type { BinaryPayload, SanguineHttpClient } from "./http.js";
import {
  extractInlineSecrets,
  redactDiagnosticText,
  redactDiagnosticUnknown,
  redactUnknown,
} from "./redact.js";
import { validateToolArguments } from "./schema.js";

export const SERVER_NAME = "sanguine-mcp";
export const SERVER_VERSION = "0.1.0";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

export type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;
const ERR_SERVER = -32000;
const ERR_RESOURCE_NOT_FOUND = -32002;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || value === null;
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string") {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      if (version === requested) {
        return version;
      }
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function decodeStrictBase64(encoded: string): Uint8Array | null {
  const normalized = encoded.replace(/\s+/g, "");
  if (normalized.length === 0 || normalized.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    return null;
  }
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length === 0) {
    return null;
  }
  return bytes;
}

function buildResolvedPath(tool: ToolDefinition, args: Record<string, unknown>): string {
  let resolved = tool.path;
  for (const param of tool.pathParams ?? []) {
    const val = String(args[param] ?? "");
    resolved = resolved.replace(`{${param}}`, encodeURIComponent(val));
  }
  if (tool.queryParams && tool.queryParams.length > 0) {
    const qs = new URLSearchParams();
    for (const key of tool.queryParams) {
      const value = args[key];
      if (value !== undefined) {
        qs.set(key, String(value));
      }
    }
    const query = qs.toString();
    if (query.length > 0) {
      resolved = `${resolved}?${query}`;
    }
  }
  return resolved;
}

export class McpServer {
  readonly #config: Config;
  readonly #client: SanguineHttpClient;
  readonly #toolsByName: ReadonlyMap<string, ToolDefinition>;
  readonly #log: (message: string) => void;
  #initialized = false;

  constructor(
    config: Config,
    client: SanguineHttpClient,
    log: (message: string) => void = () => {},
  ) {
    this.#config = config;
    this.#client = client;
    this.#log = log;
    this.#toolsByName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  }

  #ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
    return {
      jsonrpc: "2.0",
      id,
      result: redactUnknown(result, this.#config.secrets),
    };
  }

  #err(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
    extraSecrets: readonly string[] = [],
  ): JsonRpcResponse {
    const allSecrets = extraSecrets.length > 0 ? [...this.#config.secrets, ...extraSecrets] : this.#config.secrets;
    const safeMessage = redactDiagnosticText(message, allSecrets);
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: safeMessage,
        ...(data !== undefined ? { data: redactDiagnosticUnknown(data, allSecrets) } : {}),
      },
    };
  }

  async handleRawLine(line: string): Promise<JsonRpcResponse | null> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return this.#err(null, ERR_PARSE, "Parse error: invalid JSON");
    }

    return this.handleMessage(message);
  }

  async handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message)) {
      return this.#err(null, ERR_INVALID_REQUEST, "Invalid Request: expected a JSON object");
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const id = hasId ? message.id : undefined;

    if (hasId && !isValidId(id)) {
      return this.#err(null, ERR_INVALID_REQUEST, "Invalid Request: id must be a string, number, or null");
    }

    if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method.length === 0) {
      return hasId
        ? this.#err(id as JsonRpcId, ERR_INVALID_REQUEST, "Invalid Request: expected jsonrpc '2.0' and string method")
        : this.#err(null, ERR_INVALID_REQUEST, "Invalid Request: expected jsonrpc '2.0' and string method");
    }

    const method = message.method;
    const params = message.params;

    // Notifications (no id field) never produce a JSON-RPC response.
    if (!hasId) {
      if (method === "notifications/initialized") {
        this.#initialized = true;
      }
      return null;
    }

    const requestId = id as JsonRpcId;

    try {
      switch (method) {
        case "initialize":
          return this.#handleInitialize(requestId, params);
        case "ping":
          return this.#ok(requestId, {});
        case "tools/list":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          return this.#handleToolsList(requestId, params);
        case "tools/call":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          return await this.#handleToolsCall(requestId, params);
        case "resources/list":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          return this.#handleResourcesList(requestId, params);
        case "resources/templates/list":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          if (params !== undefined && !isPlainObject(params)) {
            return this.#err(requestId, ERR_INVALID_PARAMS, "resources/templates/list params must be an object");
          }
          return this.#ok(requestId, { resourceTemplates: ENTRY_TEMPLATES });
        case "resources/read":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          return await this.#handleResourcesRead(requestId, params);
        default:
          return this.#err(requestId, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (error) {
      const extraSecrets = extractInlineSecrets(params);
      const allSecrets = extraSecrets.length > 0 ? [...this.#config.secrets, ...extraSecrets] : this.#config.secrets;
      const rawMessage = error instanceof Error ? error.message : "Internal server error";
      this.#log(`Unhandled error in ${method}: ${redactDiagnosticText(rawMessage, allSecrets)}`);
      return this.#err(requestId, ERR_INTERNAL, "Internal error", undefined, extraSecrets);
    }
  }

  #handleInitialize(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (params !== undefined && !isPlainObject(params)) {
      return this.#err(id, ERR_INVALID_PARAMS, "initialize params must be an object");
    }
    const requestedVersion = params?.protocolVersion;
    if (requestedVersion !== undefined && typeof requestedVersion !== "string") {
      return this.#err(id, ERR_INVALID_PARAMS, "protocolVersion must be a string");
    }

    this.#initialized = true;
    const protocolVersion = negotiateProtocolVersion(requestedVersion);

    return this.#ok(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    });
  }

  #handleToolsList(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (params !== undefined && !isPlainObject(params)) {
      return this.#err(id, ERR_INVALID_PARAMS, "tools/list params must be an object");
    }
    return this.#ok(id, {
      tools: TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      })),
    });
  }

  async #handleToolsCall(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params)) {
      return this.#err(id, ERR_INVALID_PARAMS, "tools/call params must be an object");
    }

    const name = params.name;
    if (typeof name !== "string" || name.length === 0) {
      return this.#err(id, ERR_INVALID_PARAMS, "tools/call requires a non-empty string 'name'");
    }

    const tool = this.#toolsByName.get(name);
    if (!tool) {
      return this.#err(id, ERR_INVALID_PARAMS, `Unknown tool: ${name}`);
    }

    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(rawArgs)) {
      return this.#err(id, ERR_INVALID_PARAMS, "tools/call 'arguments' must be an object");
    }

    const extraSecrets = extractInlineSecrets(rawArgs);
    const validation = validateToolArguments(rawArgs, tool.inputSchema);
    if (!validation.ok) {
      const allSecrets = extraSecrets.length > 0 ? [...this.#config.secrets, ...extraSecrets] : this.#config.secrets;
      return this.#ok(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: {
                  code: "invalid_arguments",
                  path: redactDiagnosticText(validation.path, allSecrets),
                  message: redactDiagnosticText(validation.message, allSecrets),
                },
              },
              null,
              2,
            ),
          },
        ],
      });
    }

    const validated = validation.value;
    for (const param of tool.pathParams ?? []) {
      const val = String(validated[param] ?? "");
      if (
        val === "." ||
        val === ".." ||
        val.includes("/") ||
        val.includes("\\") ||
        CONTROL_CHARS.test(val)
      ) {
        return this.#ok(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: {
                    code: "invalid_arguments",
                    path: `/${param}`,
                    message:
                      "Path parameter must not be '.', '..', or contain slashes or control characters",
                  },
                },
                null,
                2,
              ),
            },
          ],
        });
      }
    }

    const resolvedPath = buildResolvedPath(tool, validated);
    const kind = tool.requestKind ?? (tool.method === "GET" ? "query" : "json");

    let result;
    if (kind === "binary-upload") {
      const contentType = String(validated.content_type ?? "");
      if (CONTROL_CHARS.test(contentType)) {
        return this.#ok(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: {
                    code: "invalid_arguments",
                    path: "/content_type",
                    message: "Content-Type must not contain ASCII control characters",
                  },
                },
                null,
                2,
              ),
            },
          ],
        });
      }
      const rawBytes = decodeStrictBase64(String(validated.content_base64 ?? ""));
      if (!rawBytes) {
        return this.#ok(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: {
                    code: "invalid_arguments",
                    path: "/content_base64",
                    message: "Expected non-empty valid base64 payload",
                  },
                },
                null,
                2,
              ),
            },
          ],
        });
      }
      result = await this.#client.request({
        method: tool.method,
        path: resolvedPath,
        auth: tool.auth,
        rawBody: rawBytes,
        contentType,
      });
    } else if (kind === "binary-download" || kind === "query") {
      result = await this.#client.request({
        ...(kind === "binary-download" ? { responseMode: "binary" } : {}),
        ...(tool.auth === "delivery" && typeof validated.if_none_match === "string"
          ? { ifNoneMatch: validated.if_none_match } : {}),
        method: tool.method,
        path: resolvedPath,
        auth: tool.auth,
      });
    } else {
      const bodyPayload: Record<string, unknown> = {};
      const pathSet = new Set(tool.pathParams ?? []);
      const querySet = new Set(tool.queryParams ?? []);
      for (const [k, v] of Object.entries(validated)) {
        if (!pathSet.has(k) && !querySet.has(k)) {
          bodyPayload[k] = v;
        }
      }
      result = await this.#client.request({
        method: tool.method,
        path: resolvedPath,
        auth: tool.auth,
        body: bodyPayload,
      });
    }

    if (!result.ok) {
      return this.#ok(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: result.error }, null, 2),
          },
        ],
      });
    }

    return this.#ok(id, {
      ...(result.etag ? { _meta: { etag: result.etag, status: result.status } } : {}),
      content: [
        {
          type: "text",
          text: JSON.stringify(result.data, null, 2),
        },
      ],
    });
  }

  #handleResourcesList(id: JsonRpcId, params: unknown): JsonRpcResponse {
    if (params !== undefined && !isPlainObject(params)) {
      return this.#err(id, ERR_INVALID_PARAMS, "resources/list params must be an object");
    }
    return this.#ok(id, {
      resources: RESOURCES.map((resource) => ({
        uri: resource.uri,
        name: resource.name,
        description: resource.description,
        mimeType: resource.mimeType,
      })),
    });
  }

  async #handleResourcesRead(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params)) {
      return this.#err(id, ERR_INVALID_PARAMS, "resources/read params must be an object");
    }
    const uri = params.uri;
    if (typeof uri !== "string" || uri.length === 0) {
      return this.#err(id, ERR_INVALID_PARAMS, "resources/read requires a non-empty string 'uri'");
    }
    if (CONTROL_CHARS.test(uri)) {
      return this.#err(id, ERR_INVALID_PARAMS, "Resource URI must not contain ASCII control characters");
    }

    const validator = isPlainObject(params._meta) ? params._meta.if_none_match : undefined;
    if (validator !== undefined && typeof validator !== "string") {
      return this.#err(id, ERR_INVALID_PARAMS, "Expected a string if_none_match");
    }
    const usage = /^sanguine:\/\/assets\/([A-Za-z0-9_-]{1,128})\/usage(\?[^#\s]*)?$/.exec(uri);
    if (usage) {
      return this.#readApiResource(id, uri, `/v1/manage/assets/${usage[1]}/usage${usage[2] ?? ""}`, "manage");
    }
    const asset = /^sanguine:\/\/delivery\/assets\/([A-Za-z0-9_-]{1,128})(\/variants\/(?:thumb|card|hero))?$/.exec(uri);
    if (asset) {
      const result = await this.#client.request<BinaryPayload>({
        method: "GET", path: `/v1/delivery/assets/${asset[1]}${asset[2] ?? ""}`,
        auth: "delivery", responseMode: "binary", ...(validator !== undefined ? { ifNoneMatch: validator } : {}),
      });
      if (!result.ok) return this.#err(id, ERR_SERVER, result.error.message, { error: result.error });
      return this.#ok(id, {
        _meta: { etag: result.etag, status: result.status },
        contents: result.status === 304 ? [] : [{ uri, mimeType: result.data.content_type, blob: result.data.content_base64 }],
      });
    }
    // Forward only the query to a fixed delivery endpoint. The API decodes
    // it once and rejects duplicates and unrecognized parameters.
    const browse = /^sanguine:\/\/delivery\/(entries|resolve|search)(\?[^#\s]*)?$/.exec(uri);
    if (browse) {
      return this.#readApiResource(id, uri, `/v1/delivery/${browse[1]}${browse[2] ?? ""}`, "delivery", validator);
    }
    // Match only the advertised templates, excluding dot segments and encoded separators.
    const published = /^sanguine:\/\/delivery\/entries\/([A-Za-z0-9_-]{1,128})(\?[^#\s]*)?$/.exec(uri);
    if (published) {
      return this.#readApiResource(id, uri, `/v1/delivery/entries/${published[1]}${published[2] ?? ""}`, "delivery", validator);
    }
    const entryResource = /^sanguine:\/\/entries\/([A-Za-z0-9_-]{1,128})\/(lease|schedules|discussions|reviews|translations|preview-destinations)$/.exec(uri);
    if (entryResource) {
      return this.#readApiResource(id, uri, `/v1/manage/entries/${entryResource[1]}/${entryResource[2]}`, "manage");
    }
    const revision = /^sanguine:\/\/entries\/([A-Za-z0-9_-]{1,128})\/revisions(?:\/([A-Za-z0-9_-]{1,128})|\/diff\?from=([A-Za-z0-9_-]{1,128})&to=([A-Za-z0-9_-]{1,128}))?$/.exec(uri);
    if (revision && revision[2] !== "diff") {
      const [, entryId, revisionId, from, to] = revision;
      const base = `/v1/manage/entries/${entryId}/revisions`;
      const suffix = from ? `/diff?from=${from}&to=${to}` : revisionId ? `/${revisionId}` : "";
      return this.#readApiResource(id, uri, base + suffix, "manage");
    }

    switch (uri) {
      case "sanguine://openapi": {
        let raw: string;
        try {
          raw = await readFile(this.#config.openapiPath, "utf8");
          JSON.parse(raw);
        } catch {
          return this.#err(id, ERR_SERVER, "Failed to read OpenAPI specification");
        }
        return this.#ok(id, {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: raw,
            },
          ],
        });
      }

      case "sanguine://health":
        return this.#readApiResource(id, uri, "/v1/health", "none");

      case "sanguine://me":
        return this.#readApiResource(id, uri, "/v1/manage/me", "manage");

      case "sanguine://spaces":
        return this.#readApiResource(id, uri, "/v1/manage/spaces", "manage");

      case "sanguine://locales":
        return this.#readApiResource(id, uri, "/v1/manage/locales", "manage");

      case "sanguine://folders":
        return this.#readApiResource(id, uri, "/v1/manage/folders", "manage");

      case "sanguine://entries":
        return this.#readApiResource(id, uri, "/v1/manage/entries", "manage");

      case "sanguine://review-policies":
        return this.#readApiResource(id, uri, "/v1/manage/review-policies", "manage");

      case "sanguine://audit":
        return this.#readApiResource(id, uri, "/v1/manage/audit", "manage");

      case "sanguine://editorial-actions":
        return this.#readApiResource(id, uri, "/v1/manage/policy/editorial-actions", "manage");
      case "sanguine://reviews":
        return this.#readApiResource(id, uri, "/v1/manage/reviews", "manage");

      case "sanguine://schemas":
        return this.#readApiResource(id, uri, "/v1/manage/schemas", "manage");

      default:
        return this.#err(id, ERR_RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
    }
  }

  async #readApiResource(
    id: JsonRpcId,
    uri: string,
    path: string,
    auth: AuthRequirement,
    ifNoneMatch?: string,
  ): Promise<JsonRpcResponse> {
    const result = await this.#client.request({
      method: "GET", path, auth, ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
    });
    if (!result.ok) {
      return this.#err(id, ERR_SERVER, result.error.message, { error: result.error });
    }
    return this.#ok(id, {
      ...(result.etag ? { _meta: { etag: result.etag, status: result.status } } : {}),
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(result.data, null, 2),
        },
      ],
    });
  }
}
