import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError, isLoopbackHost, parseConfig } from "../dist/config.js";
import { SanguineHttpClient } from "../dist/http.js";
import { extractInlineSecrets, redactDiagnosticText, redactText, redactUnknown } from "../dist/redact.js";
import { validateToolArguments } from "../dist/schema.js";
import { McpServer } from "../dist/server.js";
import { runStdioTransport } from "../dist/stdio.js";
import { TOOLS } from "../dist/catalog.js";
import { PassThrough } from "node:stream";

const mcpDir = fileURLToPath(new URL("..", import.meta.url));
const repoDir = resolve(mcpDir, "..");
const coverageScript = join(mcpDir, "scripts", "check-openapi-coverage.mjs");
const openapiFile = join(repoDir, "docs", "openapi.json");
const preCommitHook = join(repoDir, ".githooks", "pre-commit");

test("config defaults, SANGUINE_LISTEN fallback, loopback enforcement and credential checks", () => {
  const defaults = parseConfig({});
  assert.equal(defaults.apiUrl, "http://127.0.0.1:8080");
  assert.equal(defaults.requestTimeoutMs, 10_000);
  assert.equal(defaults.apiToken, undefined);
  assert.equal(defaults.deliveryToken, undefined);

  const fromListen = parseConfig({ SANGUINE_LISTEN: "127.0.0.1:9090" });
  assert.equal(fromListen.apiUrl, "http://127.0.0.1:9090");

  const fromIpv6Listen = parseConfig({ SANGUINE_LISTEN: "[::1]:9091" });
  assert.equal(fromIpv6Listen.apiUrl, "http://[::1]:9091");

  const apiOverridesListen = parseConfig({
    SANGUINE_LISTEN: "127.0.0.1:9090",
    SANGUINE_API_URL: "http://localhost:8081/",
  });
  assert.equal(apiOverridesListen.apiUrl, "http://localhost:8081");

  const httpsRemote = parseConfig({ SANGUINE_API_URL: "https://cms.example.com" });
  assert.equal(httpsRemote.apiUrl, "https://cms.example.com");

  const explicitInsecure = parseConfig({
    SANGUINE_API_URL: "http://cms.internal:8080",
    SANGUINE_ALLOW_INSECURE_HTTP: "true",
  });
  assert.equal(explicitInsecure.apiUrl, "http://cms.internal:8080");

  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.0.1.5"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("example.com"), false);

  for (const badUrl of [
    "http://example.com:8080",
    "http://192.168.1.20:8080",
    "http://0.0.0.0:8080",
  ]) {
    assert.throws(
      () => parseConfig({ SANGUINE_API_URL: badUrl }),
      (err) => err instanceof ConfigError && /loopback/i.test(err.message),
    );
  }

  for (const credUrl of [
    "http://alice:topsecret123@127.0.0.1:8080",
    "https://secret-user@cms.example.com",
    "http://@127.0.0.1:8080",
  ]) {
    assert.throws(
      () => parseConfig({ SANGUINE_API_URL: credUrl }),
      (err) =>
        err instanceof ConfigError &&
        /embedded URL credentials/i.test(err.message) &&
        !err.message.includes("topsecret123") &&
        !err.message.includes("secret-user"),
    );
  }

  for (const badUrl of [
    "ftp://127.0.0.1:8080",
    "http://127.0.0.1:8080/v1",
    "http://127.0.0.1:8080/?a=1",
    "http://127.0.0.1:8080/#frag",
    "not a url",
  ]) {
    assert.throws(() => parseConfig({ SANGUINE_API_URL: badUrl }), ConfigError);
  }

  for (const badTimeout of ["", "0", "300001", "-10", "10.5", "abc"]) {
    assert.throws(() => parseConfig({ SANGUINE_REQUEST_TIMEOUT_MS: badTimeout }), ConfigError);
  }

  assert.throws(
    () => parseConfig({ SANGUINE_API_TOKEN: "tok\nheader" }),
    (err) => err instanceof ConfigError && !err.message.includes("tok"),
  );
  assert.throws(
    () => parseConfig({ SANGUINE_DELIVERY_TOKEN: "deliv with space" }),
    (err) => err instanceof ConfigError && !err.message.includes("deliv"),
  );
});

test("secret redaction strips exact tokens, URL-encoded tokens, Bearer headers and URL credentials", () => {
  const apiToken = "tok_live_secret/+=123";
  const deliveryToken = "deliv_secret_456";
  const secrets = [apiToken, deliveryToken];

  const input = [
    `token=${apiToken}`,
    `encoded=${encodeURIComponent(apiToken)}`,
    `delivery=${deliveryToken}`,
    'header="Authorization: Bearer another_opaque_token"',
    'prose="Missing, malformed or inactive bearer credential"',
    "url=https://admin:my_password@cms.example.com/v1/manage/me",
  ].join(" ");

  const redacted = redactText(input, secrets);
  assert.ok(!redacted.includes(apiToken));
  assert.ok(!redacted.includes(encodeURIComponent(apiToken)));
  assert.ok(!redacted.includes(deliveryToken));
  assert.ok(!redacted.includes("another_opaque_token"));
  assert.ok(!redacted.includes("my_password"));
  assert.ok(redacted.includes('header="Authorization: Bearer [REDACTED]"'));
  assert.ok(redacted.includes('prose="Missing, malformed or inactive bearer credential"'));
  assert.ok(redacted.includes("https://[REDACTED]@cms.example.com/v1/manage/me"));

  const nested = redactUnknown({ a: [apiToken, { b: `Authorization: Bearer ${deliveryToken}` }] }, secrets);
  assert.deepEqual(nested, { a: ["[REDACTED]", { b: "Authorization: Bearer [REDACTED]" }] });
  assert.equal(redactText(redacted, secrets), redacted);
});

test("strict JSON Schema argument validation rejects invalid types, ranges, enums and extra keys", () => {
  const directoryTool = TOOLS.find((tool) => tool.name === "sanguine_policy_directory");
  assert.ok(directoryTool);

  const ok = validateToolArguments(
    { scope: { kind: "space", id: "sp-1" }, limit: 25, offset: 0 },
    directoryTool.inputSchema,
  );
  assert.equal(ok.ok, true);

  const extraRoot = validateToolArguments(
    { scope: { kind: "space", id: "sp-1" }, limit: 25, offset: 0, extra: true },
    directoryTool.inputSchema,
  );
  assert.equal(extraRoot.ok, false);
  assert.equal(extraRoot.path, "/extra");

  const extraNested = validateToolArguments(
    { scope: { kind: "space", id: "sp-1", bogus: 1 }, limit: 25, offset: 0 },
    directoryTool.inputSchema,
  );
  assert.equal(extraNested.ok, false);
  assert.equal(extraNested.path, "/scope/bogus");

  const badLimit = validateToolArguments(
    { scope: { kind: "space", id: "sp-1" }, limit: 101, offset: 0 },
    directoryTool.inputSchema,
  );
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.path, "/limit");

  const floatOffset = validateToolArguments(
    { scope: { kind: "space", id: "sp-1" }, limit: 10, offset: 1.5 },
    directoryTool.inputSchema,
  );
  assert.equal(floatOffset.ok, false);
  assert.equal(floatOffset.path, "/offset");

  const badEnum = validateToolArguments(
    { scope: { kind: "tenant", id: "sp-1" }, limit: 10, offset: 0 },
    directoryTool.inputSchema,
  );
  assert.equal(badEnum.ok, false);
  assert.equal(badEnum.path, "/scope/kind");

  const emptyId = validateToolArguments(
    { scope: { kind: "space", id: "" }, limit: 10, offset: 0 },
    directoryTool.inputSchema,
  );
  assert.equal(emptyId.ok, false);
  assert.equal(emptyId.path, "/scope/id");

  const updateAssetTool = TOOLS.find((tool) => tool.name === "sanguine_update_asset");
  assert.ok(updateAssetTool);
  assert.equal(
    validateToolArguments({ id: "a1", version: 1, focal_x: 0.25, focal_y: 0.75 }, updateAssetTool.inputSchema).ok,
    true,
  );
  assert.equal(
    validateToolArguments({ id: "a1", version: 1, focal_x: -0.1 }, updateAssetTool.inputSchema).ok,
    false,
  );
  assert.equal(
    validateToolArguments({ id: "a1", version: 1, focal_y: 1.5 }, updateAssetTool.inputSchema).ok,
    false,
  );
  assert.equal(
    validateToolArguments({ id: "a1", version: 1, focal_x: Number.NaN }, updateAssetTool.inputSchema).ok,
    false,
  );
  assert.equal(
    validateToolArguments({ id: "a1", version: 1, focal_x: Number.POSITIVE_INFINITY }, updateAssetTool.inputSchema).ok,
    false,
  );

  const createEntryTool = TOOLS.find((tool) => tool.name === "sanguine_create_entry");
  assert.ok(createEntryTool);
  assert.equal(
    validateToolArguments(
      { type_key: "index", slug: "news", title: "News", content: { title: "News" }, position: 0 },
      createEntryTool.inputSchema,
    ).ok,
    true,
  );
  assert.equal(
    validateToolArguments(
      { type_key: "index", slug: "news", title: "News", content: "not-an-object" },
      createEntryTool.inputSchema,
    ).ok,
    false,
  );
  assert.equal(
    validateToolArguments(
      { type_key: "index", slug: "news", title: "News", content: {}, position: -1 },
      createEntryTool.inputSchema,
    ).ok,
    false,
  );
  assert.equal(
    validateToolArguments(
      { type_key: "index", slug: "news", title: "News", content: {}, unexpected: true },
      createEntryTool.inputSchema,
    ).ok,
    false,
  );

  const listSchemasTool = TOOLS.find((tool) => tool.name === "sanguine_list_schemas");
  assert.ok(listSchemasTool);
  assert.equal(validateToolArguments({}, listSchemasTool.inputSchema).ok, true);
  assert.equal(validateToolArguments({ entry_id: "entry-1" }, listSchemasTool.inputSchema).ok, true);
  assert.equal(validateToolArguments({ entry_id: "" }, listSchemasTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ unknown: true }, listSchemasTool.inputSchema).ok, false);

  const getSchemaTool = TOOLS.find((tool) => tool.name === "sanguine_get_schema");
  assert.ok(getSchemaTool);
  assert.equal(validateToolArguments({ type_key: "article" }, getSchemaTool.inputSchema).ok, true);
  assert.equal(
    validateToolArguments({ type_key: "layout_page", version: 2, entry_id: "entry-1" }, getSchemaTool.inputSchema).ok,
    true,
  );
  assert.equal(validateToolArguments({ type_key: "article", version: 0 }, getSchemaTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ type_key: "" }, getSchemaTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({}, getSchemaTool.inputSchema).ok, false);

  const searchTool = TOOLS.find((tool) => tool.name === "sanguine_search_published_entries");
  assert.ok(searchTool);
  assert.equal(validateToolArguments({ q: "field guide", type: "article", limit: 25 }, searchTool.inputSchema).ok, true);
  assert.equal(validateToolArguments({ q: "" }, searchTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ q: "a".repeat(257) }, searchTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ q: "guide", limit: 0 }, searchTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ q: "guide", limit: 51 }, searchTool.inputSchema).ok, false);
  assert.equal(validateToolArguments({ q: "guide", extra: 1 }, searchTool.inputSchema).ok, false);
});

test("HTTP client never sends Origin, scopes Authorization properly and enforces timeouts", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    });
    if (req.url === "/v1/slow") {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "late" }));
        }
      }, 400);
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "X-Request-ID": "00000000-0000-4000-8000-000000000001",
    });
    res.end(JSON.stringify({ status: "ok" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
  });

  const port = server.address().port;
  const secretToken = "probe_secret_token_999";
  const config = parseConfig({
    SANGUINE_API_URL: `http://127.0.0.1:${port}`,
    SANGUINE_API_TOKEN: secretToken,
    SANGUINE_REQUEST_TIMEOUT_MS: "100",
  });
  const client = new SanguineHttpClient(config);

  const health = await client.request({ method: "GET", path: "/v1/health", auth: "none" });
  assert.equal(health.ok, true);
  assert.equal(seen[0].headers.origin, undefined);
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers["content-type"], undefined);

  const manage = await client.request({ method: "GET", path: "/v1/manage/me", auth: "manage" });
  assert.equal(manage.ok, true);
  assert.equal(seen[1].headers.origin, undefined);
  assert.equal(seen[1].headers.authorization, `Bearer ${secretToken}`);

  const timedOut = await client.request({ method: "GET", path: "/v1/slow", auth: "none" });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, "request_timeout");
});

test("check-openapi-coverage accepts repo spec, ignores HEAD, and rejects unmapped/mismatched/extra operations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-mcp-cov-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const runCoverage = (args = []) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", coverageScript, ...args], {
      encoding: "utf8",
    });

  // Positive check on repo OpenAPI file
  const okRun = runCoverage();
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.match(okRun.stdout, /OpenAPI coverage OK: 74\/74/);

  const baseSpec = JSON.parse(await readFile(openapiFile, "utf8"));

  // Negative check 1: unmapped OpenAPI operation must fail
  const withUnmapped = structuredClone(baseSpec);
  withUnmapped.paths["/v1/manage/workflows"] = {
    get: {
      operationId: "listWorkflows",
      summary: "List workflows",
      responses: { "200": { description: "ok" } },
    },
  };
  const unmappedFile = join(dir, "unmapped.json");
  await writeFile(unmappedFile, JSON.stringify(withUnmapped, null, 2));
  const unmappedRun = runCoverage(["--openapi", unmappedFile]);
  assert.equal(unmappedRun.status, 1);
  assert.match(unmappedRun.stderr, /Missing MCP tool for OpenAPI operation 'listWorkflows'/);

  // Negative check 2: mismatched HTTP method must fail
  const withMismatch = structuredClone(baseSpec);
  withMismatch.paths["/v1/manage/spaces"].post = withMismatch.paths["/v1/manage/spaces"].get;
  delete withMismatch.paths["/v1/manage/spaces"].get;
  const mismatchFile = join(dir, "mismatch.json");
  await writeFile(mismatchFile, JSON.stringify(withMismatch, null, 2));
  const mismatchRun = runCoverage(["--openapi", mismatchFile]);
  assert.equal(mismatchRun.status, 1);
  assert.match(mismatchRun.stderr, /Mismatched MCP tool.*currentSpaces/);

  // Negative check 3: extra MCP tool (operation removed from OpenAPI) must fail
  const withExtra = structuredClone(baseSpec);
  delete withExtra.paths["/v1/manage/policy/can-move"];
  const extraFile = join(dir, "extra.json");
  await writeFile(extraFile, JSON.stringify(withExtra, null, 2));
  const extraRun = runCoverage(["--openapi", extraFile]);
  assert.equal(extraRun.status, 1);
  assert.match(extraRun.stderr, /Extra MCP tool.*canMove/);

  // Positive check: additional HEAD operation is ignored
  const withHead = structuredClone(baseSpec);
  withHead.paths["/v1/manage/policy/directory"].head = {
    operationId: "policyDirectoryHeaders",
    responses: { "200": { description: "ok" } },
  };
  const headFile = join(dir, "head.json");
  await writeFile(headFile, JSON.stringify(withHead, null, 2));
  const headRun = runCoverage(["--openapi", headFile]);
  assert.equal(headRun.status, 0, headRun.stderr);
});

test("pre-commit hook enforces docs, transport route sync and OpenAPI coverage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-mcp-hook-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });

  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, "src", "transport"), { recursive: true });
  await mkdir(join(dir, "mcp", "src"), { recursive: true });
  await mkdir(join(dir, "mcp", "scripts"), { recursive: true });

  await copyFile(openapiFile, join(dir, "docs", "openapi.json"));
  await copyFile(join(mcpDir, "src", "catalog.ts"), join(dir, "mcp", "src", "catalog.ts"));
  await copyFile(coverageScript, join(dir, "mcp", "scripts", "check-openapi-coverage.mjs"));
  await writeFile(join(dir, "docs", "mcp.md"), "# MCP\n");
  await writeFile(
    join(dir, "src", "transport", "api.blood"),
    'fn routes(mut builder: http.RouterBuilder) {\n    builder.add(.Get, "/v1/health", HEALTH)?\n}\n',
  );

  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "Initial fixture");

  const runHook = () => spawnSync("sh", [preCommitHook], { cwd: dir, encoding: "utf8" });

  // 1. Staged mcp/ without staged docs/ fails
  await writeFile(join(dir, "mcp", "README.tmp"), "note\n");
  git("add", "mcp/README.tmp");
  let res = runHook();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Update and stage the relevant docs\//);

  // Staging docs/ allows it (and runs coverage check, which passes)
  await writeFile(join(dir, "docs", "mcp.md"), "# MCP updated\n");
  git("add", "docs/mcp.md");
  res = runHook();
  assert.equal(res.status, 0, res.stderr);

  // Reset staged changes
  git("reset", "-q", "--hard", "HEAD");
  await rm(join(dir, "mcp", "README.tmp"), { force: true });

  // 2. Route change in src/transport/ without staged docs/openapi.json and mcp/ fails
  await writeFile(
    join(dir, "src", "transport", "api.blood"),
    'fn routes(mut builder: http.RouterBuilder) {\n    builder.add(.Get, "/v1/health", HEALTH)?\n    builder.add(.Get, "/v1/manage/entries", ENTRIES)?\n}\n',
  );
  await writeFile(join(dir, "docs", "mcp.md"), "# MCP route doc\n");
  git("add", "src/transport/api.blood", "docs/mcp.md");
  res = runHook();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Route changes in src\/transport\/ require staged docs\/openapi\.json and mcp\//);

  // 3. Non-route change in src/transport/ with staged docs/ succeeds without touching mcp/
  git("reset", "-q", "--hard", "HEAD");
  await writeFile(
    join(dir, "src", "transport", "api.blood"),
    '// Comment update only\nfn routes(mut builder: http.RouterBuilder) {\n    builder.add(.Get, "/v1/health", HEALTH)?\n}\n',
  );
  await writeFile(join(dir, "docs", "mcp.md"), "# MCP comment doc\n");
  git("add", "src/transport/api.blood", "docs/mcp.md");
  res = runHook();
  assert.equal(res.status, 0, res.stderr);

  // 4. Staged docs/openapi.json with unmapped route fails coverage check
  git("reset", "-q", "--hard", "HEAD");
  const spec = JSON.parse(await readFile(join(dir, "docs", "openapi.json"), "utf8"));
  spec.paths["/v1/manage/workflows"] = {
    get: { operationId: "listWorkflows", responses: { "200": { description: "ok" } } },
  };
  await writeFile(join(dir, "docs", "openapi.json"), JSON.stringify(spec, null, 2));
  git("add", "docs/openapi.json");
  res = runHook();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Missing MCP tool for OpenAPI operation 'listWorkflows'/);
});

test("MCP rejects path-parameter traversal and header-injection content_type before making HTTP requests", async () => {
  let fetchCalls = 0;
  const config = parseConfig({
    SANGUINE_API_URL: "http://127.0.0.1:8080",
    SANGUINE_API_TOKEN: "a".repeat(64),
  });
  const client = new SanguineHttpClient(config, async () => {
    fetchCalls += 1;
    throw new Error("HTTP request must not be issued for invalid arguments");
  });
  const server = new McpServer(config, client);
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  for (const badId of [".", "..", "a/b", "a\\b", "id\r\nX-Injected: 1", "id\x00null"]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sanguine_get_asset", arguments: { id: badId } },
    });
    assert.equal(res.result.isError, true, `Expected error for id=${JSON.stringify(badId)}`);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.error.code, "invalid_arguments");
    assert.equal(payload.error.path, "/id");
  }

  for (const badType of ["image/png\r\nX-Injected: 1", "image/png\n", "image/png\x00"]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "sanguine_upload_asset",
        arguments: {
          folder_id: "f1",
          filename: "a.png",
          content_type: badType,
          content_base64: Buffer.from("hello").toString("base64"),
        },
      },
    });
    assert.equal(res.result.isError, true, `Expected error for content_type=${JSON.stringify(badType)}`);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.error.code, "invalid_arguments");
    assert.equal(payload.error.path, "/content_type");
  }

  assert.equal(fetchCalls, 0);
});

test("stdio transport caps oversized lines and recovers for subsequent JSON-RPC requests", async () => {
  const config = parseConfig({ SANGUINE_API_URL: "http://127.0.0.1:8080" });
  const client = new SanguineHttpClient(config);
  const server = new McpServer(config, client);

  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const outChunks = [];
  output.setEncoding("utf8");
  output.on("data", (chunk) => outChunks.push(chunk));

  const done = runStdioTransport(server, {
    input,
    output,
    errorOutput,
    secrets: [],
    maxLineBytes: 256,
  });

  // Send an oversized line (1024 bytes) followed by a valid ping request.
  input.write(`{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${"x".repeat(1024)}"}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
  input.end();
  await done;

  const lines = outChunks
    .join("")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].error.code, -32600);
  assert.match(lines[0].error.message, /too large|exceeds/i);
  assert.equal(lines[1].id, 2);
  assert.deepEqual(lines[1].result, {});
});

test("preview grant tools validate arguments strictly and redact request/response secrets from errors and diagnostics", async () => {
  const inlineSecret = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  assert.deepEqual(extractInlineSecrets({ secret: inlineSecret, nested: { token: "tok123" } }), [
    inlineSecret,
    "tok123",
  ]);
  const redacted = redactDiagnosticText(
    `Failed body={"secret":"${inlineSecret}"} url=https://example.com?secret=${inlineSecret}&ok=1`,
    [inlineSecret],
  );
  assert.ok(!redacted.includes(inlineSecret));
  assert.match(redacted, /"secret":"\[REDACTED\]"/);
  assert.match(redacted, /\?secret=\[REDACTED\]&ok=1/);

  const logs = [];
  const config = parseConfig({
    SANGUINE_API_URL: "http://127.0.0.1:8080",
    SANGUINE_API_TOKEN: "manage-token-value",
  });
  const fakeFetch = async () => {
    throw new Error(`transport boom with secret=${inlineSecret} and {"secret":"othersecret"}`);
  };
  const client = new SanguineHttpClient(config, fakeFetch);
  const server = new McpServer(config, client, (msg) => logs.push(msg));
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  // TTL > 300 and TTL < 1 are rejected locally by JSON Schema validation.
  for (const badTtl of [0, -1, 301, 12.5, "60"]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "sanguine_issue_preview_grant",
        arguments: { id: "entry1", revision_id: "rev1", audience: "web", ttl_seconds: badTtl },
      },
    });
    assert.equal(res.result.isError, true);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.error.code, "invalid_arguments");
    assert.equal(payload.error.path, "/ttl_seconds");
  }

  // Selector mutual exclusion (neither or both of revision_id / candidate) is rejected locally.
  for (const badArgs of [
    { id: "entry1", audience: "web" },
    {
      id: "entry1",
      revision_id: "rev1",
      candidate: { base_revision_id: "rev1", expected_version: 1, title: "Draft", content: {} },
      audience: "web",
    },
  ]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "sanguine_issue_preview_grant",
        arguments: badArgs,
      },
    });
    assert.equal(res.result.isError, true);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.error.code, "invalid_arguments");
  }

  // Invalid candidate subfield (expected_version < 1) is rejected locally.
  const badCand = await server.handleMessage({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {
      name: "sanguine_issue_preview_grant",
      arguments: {
        id: "entry1",
        candidate: { base_revision_id: "rev1", expected_version: 0, title: "Draft", content: {} },
        audience: "web",
      },
    },
  });
  assert.equal(badCand.result.isError, true);
  const badCandPayload = JSON.parse(badCand.result.content[0].text);
  assert.equal(badCandPayload.error.code, "invalid_arguments");
  assert.equal(badCandPayload.error.path, "/candidate/expected_version");

  // Network error redacts any inline secret patterns and configured tokens.
  const errRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "sanguine_issue_preview_grant",
      arguments: { id: "entry1", revision_id: "rev1", audience: "web", ttl_seconds: 60 },
    },
  });
  assert.equal(errRes.result.isError, true);
  assert.ok(!errRes.result.content[0].text.includes(inlineSecret));
  assert.ok(!errRes.result.content[0].text.includes("othersecret"));
  assert.ok(!errRes.result.content[0].text.includes("manage-token-value"));

  // Preview exchange requires SANGUINE_PREVIEW_TOKEN (no fallback to manage token), validates expand, and redacts secrets.
  const missingPreview = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "sanguine_exchange_preview_grant",
      arguments: { secret: inlineSecret },
    },
  });
  assert.equal(missingPreview.result.isError, true);
  const missingPayload = JSON.parse(missingPreview.result.content[0].text);
  assert.equal(missingPayload.error.code, "missing_credential");
  assert.ok(!missingPreview.result.content[0].text.includes(inlineSecret));

  const previewConfig = parseConfig({
    SANGUINE_API_URL: "http://127.0.0.1:8080",
    SANGUINE_PREVIEW_TOKEN: "preview-service-token-value",
  });
  assert.equal(previewConfig.previewToken, "preview-service-token-value");
  assert.ok(previewConfig.secrets.includes("preview-service-token-value"));
  const previewServer = new McpServer(previewConfig, new SanguineHttpClient(previewConfig, fakeFetch), (msg) => logs.push(msg));
  await previewServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  for (const badExpand of [-1, 4, 1.5, "1"]) {
    const res = await previewServer.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "sanguine_exchange_preview_grant",
        arguments: { secret: inlineSecret, expand: badExpand },
      },
    });
    assert.equal(res.result.isError, true);
    const payload = JSON.parse(res.result.content[0].text);
    assert.equal(payload.error.code, "invalid_arguments");
    assert.equal(payload.error.path, "/expand");
    assert.ok(!res.result.content[0].text.includes(inlineSecret));
  }

  const exErr = await previewServer.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "sanguine_exchange_preview_grant",
      arguments: { secret: inlineSecret, expand: 1 },
    },
  });
  assert.equal(exErr.result.isError, true);
  assert.ok(!exErr.result.content[0].text.includes(inlineSecret));
  assert.ok(!exErr.result.content[0].text.includes("preview-service-token-value"));
});

test("locale query flags are boolean and locale writes require strict guards", () => {
  const valid = (operation, args) =>
    validateToolArguments(args, TOOLS.find((tool) => tool.operationId === operation).inputSchema).ok;
  assert.equal(valid("getPublishedEntry", { id: "x", locale: "fr", fallback: "false" }), false);
  assert.equal(valid("exchangePreviewGrant", { secret: "example", locale: "fr", fallback: false }), true);
  assert.equal(valid("createTranslation", { id: "x", locale_code: "fr" }), false);
  const row = { locale_code: "en", enabled: true, is_default: true, label: "English", fallback_locale_code: null };
  assert.equal(valid("updateLocales", { expected_version: 1, locales: [row] }), true);
  assert.equal(valid("updateLocales", { expected_version: 1, locales: [{ ...row, fallback_locale_code: 3 }] }), false);
});

test("MCP delivery tools and resources block path traversal, URI control bytes, bad If-None-Match, and redact delivery tokens", async () => {
  let fetchCalls = 0;
  const deliverySecret = "d".repeat(64);
  const config = parseConfig({
    SANGUINE_API_URL: "http://127.0.0.1:8080",
    SANGUINE_DELIVERY_TOKEN: deliverySecret,
  });
  const client = new SanguineHttpClient(config, async () => {
    fetchCalls += 1;
    throw new Error(`network fail carrying ${deliverySecret} and Authorization: Bearer ${deliverySecret}`);
  });
  const server = new McpServer(config, client);
  await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  // 1. Path traversal / control bytes rejected on delivery tools before any HTTP request.
  for (const [toolName, extraArgs] of [
    ["sanguine_get_published_entry", {}],
    ["sanguine_get_published_asset", {}],
    ["sanguine_get_published_asset_variant", { preset: "thumb" }],
  ]) {
    for (const badId of [".", "..", "a/b", "a\\b", "id\r\nX: 1", "id\x00"]) {
      const res = await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: { id: badId, ...extraArgs } },
      });
      assert.equal(res.result.isError, true, `Expected error on ${toolName} id=${JSON.stringify(badId)}`);
      const payload = JSON.parse(res.result.content[0].text);
      assert.equal(payload.error.code, "invalid_arguments");
      assert.equal(payload.error.path, "/id");
    }
  }

  // 2. Bad If-None-Match (CRLF, control chars, >1024 bytes) rejected before fetch on delivery tool and resource.
  for (const badEtag of ['"abc"\r\nX-Injected: 1', '"abc"\x00', "a".repeat(1025)]) {
    const toolRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "sanguine_get_published_entry", arguments: { id: "entry1", if_none_match: badEtag } },
    });
    assert.equal(toolRes.result.isError, true);
    assert.equal(JSON.parse(toolRes.result.content[0].text).error.code, "invalid_arguments");

    const resRead = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "sanguine://delivery/entries/entry1", _meta: { if_none_match: badEtag } },
    });
    assert.ok(resRead.error);
    assert.equal(resRead.error.data.error.code, "invalid_arguments");
  }

  // 3. Control chars and traversal segments rejected on resources/read URIs before fetch.
  for (const badUri of [
    "sanguine://delivery/entries/..",
    "sanguine://delivery/entries/%2e%2e",
    "sanguine://delivery/assets/..",
    "sanguine://delivery/search?q=abc\x00def",
    "sanguine://delivery/resolve?path=/ok\x1f",
    "sanguine://delivery/entries?limit=5\x7f",
  ]) {
    const res = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { uri: badUri },
    });
    assert.ok(res.error, `Expected error for bad resource URI ${JSON.stringify(badUri)}`);
  }
  assert.equal(fetchCalls, 0);

  // 4. Delivery token is redacted when HTTP transport throws.
  const errCall = await server.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "sanguine_get_published_entry", arguments: { id: "entry1" } },
  });
  assert.equal(errCall.result.isError, true);
  assert.ok(!errCall.result.content[0].text.includes(deliverySecret));
  assert.equal(fetchCalls, 1);
});

test("check-openapi-coverage --transport verifies 100% Blood transport route parity and rejects drift", async (t) => {
  const transportDir = join(repoDir, "src", "transport");
  const runCoverage = (args = []) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", coverageScript, ...args], {
      cwd: mcpDir,
      encoding: "utf8",
    });

  // Positive check against the live repository transport routes and OpenAPI contract.
  const liveOk = runCoverage(["--transport", transportDir]);
  assert.equal(liveOk.status, 0, liveOk.stderr);
  assert.match(liveOk.stdout, /OpenAPI coverage OK: \d+\/\d+ non-HEAD operations mapped \(\d+ Blood transport routes verified\)/);

  const dir = await mkdtemp(join(tmpdir(), "sanguine-transport-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fakeTransport = join(dir, "transport");
  await mkdir(fakeTransport, { recursive: true });
  const apiBlood = await readFile(join(transportDir, "api.blood"), "utf8");

  // Negative check 1: undocumented Blood route fails immediately
  await writeFile(
    join(fakeTransport, "api.blood"),
    apiBlood.replace(
      'builder.add(.Get, "/v1/health", HEALTH)?',
      'builder.add(.Get, "/v1/health", HEALTH)?\n        builder.add(.Get, "/v1/manage/undocumented", UNDOCUMENTED)?',
    ),
  );
  const undocRun = runCoverage(["--transport", fakeTransport]);
  assert.equal(undocRun.status, 1);
  assert.match(undocRun.stderr, /Undocumented Blood route GET \/v1\/manage\/undocumented/);

  // Negative check 2: OpenAPI route unregistered in Blood transport fails immediately
  await writeFile(
    join(fakeTransport, "api.blood"),
    apiBlood.replace('builder.add(.Get, "/v1/manage/spaces", SPACES)?', "// removed"),
  );
  const unregRun = runCoverage(["--transport", fakeTransport]);
  assert.equal(unregRun.status, 1);
  assert.match(unregRun.stderr, /Unregistered OpenAPI route GET \/v1\/manage\/spaces/);

  // Negative check 3: Blood GET route missing HEAD in OpenAPI fails immediately
  await writeFile(join(fakeTransport, "api.blood"), apiBlood);
  const specWithoutHead = JSON.parse(await readFile(openapiFile, "utf8"));
  delete specWithoutHead.paths["/v1/manage/locales"].head;
  const noHeadFile = join(dir, "no-head.json");
  await writeFile(noHeadFile, JSON.stringify(specWithoutHead, null, 2));
  const noHeadRun = runCoverage(["--openapi", noHeadFile, "--transport", fakeTransport]);
  assert.equal(noHeadRun.status, 1);
  assert.match(noHeadRun.stderr, /Missing OpenAPI HEAD operation for Blood GET route '\/v1\/manage\/locales'/);
});
