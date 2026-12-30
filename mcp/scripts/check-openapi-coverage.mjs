#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOOLS } from "../src/catalog.ts";

const NON_HEAD_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "trace",
]);

const TRANSPORT_ROUTE_RE = /builder\.add\(\s*(?:http\.Method)?\.([A-Za-z]+)\s*,\s*"([^"]+)"\s*,\s*([A-Za-z0-9_]+)\s*\)/g;

function defaultOpenApiPath() {
  return fileURLToPath(new URL("../../docs/openapi.json", import.meta.url));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractTransportRoutes(transportDir) {
  const errors = [];
  const routes = new Map();
  const getPaths = new Set();

  let entries;
  try {
    entries = readdirSync(transportDir).sort();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      routes,
      getPaths,
      errors: [`Failed to read transport directory '${transportDir}': ${message}`],
    };
  }

  for (const name of entries) {
    if (!name.endsWith(".blood") || name.endsWith("_tests.blood")) {
      continue;
    }
    const filePath = join(transportDir, name);
    const source = readFileSync(filePath, "utf8");
    TRANSPORT_ROUTE_RE.lastIndex = 0;
    let match;
    while ((match = TRANSPORT_ROUTE_RE.exec(source)) !== null) {
      const method = match[1].toUpperCase();
      const routePath = match[2];
      const handler = match[3];
      const routeKey = `${method} ${routePath}`;
      if (routes.has(routeKey)) {
        const prev = routes.get(routeKey);
        errors.push(`Duplicate transport route ${routeKey} (${prev.file} and ${name}).`);
        continue;
      }
      routes.set(routeKey, { method, path: routePath, handler, file: name });
      if (method === "GET") {
        getPaths.add(routePath);
      }
    }
  }

  if (routes.size === 0 && errors.length === 0) {
    errors.push(`No Blood HTTP routes found in '${transportDir}'.`);
  }

  return { routes, getPaths, errors };
}

export function extractOpenApiOperations(spec) {
  const errors = [];
  const byId = new Map();
  const byRoute = new Map();
  const headPaths = new Set();

  if (!isPlainObject(spec) || !isPlainObject(spec.paths)) {
    return {
      byId,
      byRoute,
      headPaths,
      errors: ["OpenAPI document must contain a top-level 'paths' object."],
    };
  }

  const paths = Object.keys(spec.paths).sort();
  for (const routePath of paths) {
    const pathItem = spec.paths[routePath];
    if (!isPlainObject(pathItem)) {
      errors.push(`OpenAPI path '${routePath}' must map to an object.`);
      continue;
    }

    const keys = Object.keys(pathItem).sort();
    for (const rawKey of keys) {
      const lower = rawKey.toLowerCase();
      if (lower === "head") {
        headPaths.add(routePath);
        continue;
      }
      if (!NON_HEAD_METHODS.has(lower)) {
        continue;
      }

      const operation = pathItem[rawKey];
      const method = lower.toUpperCase();
      if (!isPlainObject(operation)) {
        errors.push(`OpenAPI operation ${method} ${routePath} must be an object.`);
        continue;
      }

      const operationId = operation.operationId;
      if (typeof operationId !== "string" || operationId.trim().length === 0) {
        errors.push(`OpenAPI operation ${method} ${routePath} is missing a non-empty operationId.`);
        continue;
      }

      if (byId.has(operationId)) {
        const prev = byId.get(operationId);
        errors.push(
          `Duplicate OpenAPI operationId '${operationId}' (${prev.method} ${prev.path} and ${method} ${routePath}).`,
        );
        continue;
      }

      const routeKey = `${method} ${routePath}`;
      if (byRoute.has(routeKey)) {
        errors.push(`Duplicate OpenAPI route ${routeKey}.`);
        continue;
      }

      const record = { operationId, method, path: routePath };
      byId.set(operationId, record);
      byRoute.set(routeKey, record);
    }
  }

  return { byId, byRoute, headPaths, errors };
}

export function checkOpenApiCoverage({
  openapiPath = defaultOpenApiPath(),
  tools = TOOLS,
  transportDir = null,
} = {}) {
  const errors = [];

  let spec;
  try {
    const raw = readFileSync(openapiPath, "utf8");
    spec = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      openapiCount: 0,
      toolCount: Array.isArray(tools) ? tools.length : 0,
      errors: [`Failed to load OpenAPI file '${openapiPath}': ${message}`],
    };
  }

  const extracted = extractOpenApiOperations(spec);
  errors.push(...extracted.errors);

  const toolsById = new Map();
  const toolsByName = new Map();
  const toolsByRoute = new Map();

  for (const tool of tools) {
    if (!isPlainObject(tool)) {
      errors.push("MCP tool registry contains a non-object entry.");
      continue;
    }

    const { name, operationId, method, path } = tool;

    if (typeof name !== "string" || name.length === 0) {
      errors.push("MCP tool entry is missing a non-empty name.");
      continue;
    }
    if (toolsByName.has(name)) {
      errors.push(`Duplicate MCP tool name '${name}'.`);
    } else {
      toolsByName.set(name, tool);
    }

    if (typeof operationId !== "string" || operationId.length === 0) {
      errors.push(`MCP tool '${name}' is missing a non-empty operationId.`);
      continue;
    }
    if (typeof method !== "string" || !NON_HEAD_METHODS.has(method.toLowerCase()) || method !== method.toUpperCase()) {
      errors.push(`MCP tool '${name}' has invalid HTTP method '${String(method)}'.`);
      continue;
    }
    if (typeof path !== "string" || !path.startsWith("/")) {
      errors.push(`MCP tool '${name}' has invalid HTTP path '${String(path)}'.`);
      continue;
    }

    if (toolsById.has(operationId)) {
      const prev = toolsById.get(operationId);
      errors.push(`Duplicate MCP tool operationId '${operationId}' on tools '${prev.name}' and '${name}'.`);
      continue;
    }

    const routeKey = `${method} ${path}`;
    if (toolsByRoute.has(routeKey)) {
      const prev = toolsByRoute.get(routeKey);
      errors.push(`Duplicate MCP tool route ${routeKey} on tools '${prev.name}' and '${name}'.`);
      continue;
    }

    toolsById.set(operationId, { name, operationId, method, path });
    toolsByRoute.set(routeKey, { name, operationId, method, path });
  }

  const missing = [];
  const mismatched = [];
  for (const [operationId, op] of extracted.byId.entries()) {
    const mapped = toolsById.get(operationId);
    if (!mapped) {
      missing.push(`Missing MCP tool for OpenAPI operation '${operationId}' (${op.method} ${op.path}).`);
      continue;
    }
    if (mapped.method !== op.method || mapped.path !== op.path) {
      mismatched.push(
        `Mismatched MCP tool '${mapped.name}' for operationId '${operationId}': MCP has ${mapped.method} ${mapped.path}, OpenAPI has ${op.method} ${op.path}.`,
      );
    }
  }

  const extra = [];
  for (const [operationId, mapped] of toolsById.entries()) {
    if (!extracted.byId.has(operationId)) {
      extra.push(
        `Extra MCP tool '${mapped.name}' maps unknown OpenAPI operation '${operationId}' (${mapped.method} ${mapped.path}).`,
      );
    }
  }

  errors.push(...missing.sort(), ...extra.sort(), ...mismatched.sort());

  let transportCount = null;
  if (transportDir !== null) {
    const transport = extractTransportRoutes(transportDir);
    errors.push(...transport.errors);
    transportCount = transport.routes.size;

    const undocumented = [];
    for (const [routeKey, route] of transport.routes.entries()) {
      if (!extracted.byRoute.has(routeKey)) {
        undocumented.push(
          `Undocumented Blood route ${routeKey} (${route.handler} in ${route.file}) missing from OpenAPI.`,
        );
      }
      if (!toolsByRoute.has(routeKey)) {
        undocumented.push(
          `Unmapped Blood route ${routeKey} (${route.handler} in ${route.file}) missing from MCP tools.`,
        );
      }
    }

    const unregistered = [];
    for (const [routeKey, op] of extracted.byRoute.entries()) {
      if (!transport.routes.has(routeKey)) {
        unregistered.push(
          `Unregistered OpenAPI route ${routeKey} (operationId '${op.operationId}') missing from src/transport/.`,
        );
      }
    }

    const missingHead = [];
    for (const getPath of Array.from(transport.getPaths).sort()) {
      if (!extracted.headPaths.has(getPath)) {
        missingHead.push(`Missing OpenAPI HEAD operation for Blood GET route '${getPath}'.`);
      }
    }

    errors.push(...undocumented.sort(), ...unregistered.sort(), ...missingHead.sort());
  }

  return {
    ok: errors.length === 0,
    openapiCount: extracted.byId.size,
    toolCount: toolsById.size,
    transportCount,
    errors,
  };
}

function parseArgs(argv) {
  let openapiPath = defaultOpenApiPath();
  let transportDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--openapi") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --openapi");
      }
      openapiPath = resolve(next);
      i += 1;
    } else if (arg === "--transport") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --transport");
      }
      transportDir = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { openapiPath, transportDir };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Usage error: ${message}\n`);
    process.exit(2);
  }

  const result = checkOpenApiCoverage({
    openapiPath: args.openapiPath,
    transportDir: args.transportDir,
  });
  if (!result.ok) {
    process.stderr.write("OpenAPI-to-MCP coverage check failed:\n");
    for (const err of result.errors) {
      process.stderr.write(`- ${err}\n`);
    }
    process.exit(1);
  }

  const transportNote =
    result.transportCount === null ? "" : ` (${result.transportCount} Blood transport routes verified)`;
  process.stdout.write(
    `OpenAPI coverage OK: ${result.toolCount}/${result.openapiCount} non-HEAD operations mapped${transportNote}.\n`,
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
