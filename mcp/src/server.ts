import { readFile } from "node:fs/promises";
import { RESOURCES, TOOLS, type ToolDefinition } from "./catalog.js";
import type { Config } from "./config.js";
import type { SanguineHttpClient } from "./http.js";
import { redactText, redactUnknown } from "./redact.js";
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

  #err(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
    const safeMessage = redactText(message, this.#config.secrets);
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: safeMessage,
        ...(data !== undefined ? { data: redactUnknown(data, this.#config.secrets) } : {}),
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
        case "resources/read":
          if (!this.#initialized) {
            return this.#err(requestId, ERR_INVALID_REQUEST, "Server not initialized");
          }
          return await this.#handleResourcesRead(requestId, params);
        default:
          return this.#err(requestId, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : "Internal server error";
      this.#log(`Unhandled error in ${method}: ${rawMessage}`);
      return this.#err(requestId, ERR_INTERNAL, "Internal error");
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

    const validation = validateToolArguments(rawArgs, tool.inputSchema);
    if (!validation.ok) {
      return this.#ok(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: {
                  code: "invalid_arguments",
                  path: validation.path,
                  message: validation.message,
                },
              },
              null,
              2,
            ),
          },
        ],
      });
    }

    const result = await this.#client.request({
      method: tool.method,
      path: tool.path,
      auth: tool.auth,
      body: tool.method === "GET" ? undefined : validation.value,
    });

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

      default:
        return this.#err(id, ERR_RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
    }
  }

  async #readApiResource(
    id: JsonRpcId,
    uri: string,
    path: string,
    auth: "none" | "manage",
  ): Promise<JsonRpcResponse> {
    const result = await this.#client.request({ method: "GET", path, auth });
    if (!result.ok) {
      return this.#err(id, ERR_SERVER, result.error.message, { error: result.error });
    }
    return this.#ok(id, {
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
