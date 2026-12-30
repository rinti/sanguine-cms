import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const mcpDir = fileURLToPath(new URL("..", import.meta.url));
const repoDir = resolve(mcpDir, "..");
const mcpEntry = join(mcpDir, "dist", "index.js");
const openapiFile = join(repoDir, "docs", "openapi.json");
const binary = resolve(process.env.SANGUINE_BINARY ?? join(repoDir, "sanguine"));
const host = "127.0.0.1";

async function allocatePort() {
  const probe = createSocket().listen(0, host);
  await once(probe, "listening");
  const port = probe.address().port;
  probe.close();
  await once(probe, "close");
  return port;
}

async function setupServer(t, { withPreviewAudience = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-mcp-e2e-"));
  const port = await allocatePort();
  const listen = `${host}:${port}`;
  const dbPath = join(dir, "test.sqlite3");
  const baseEnv = {
    ...process.env,
    SANGUINE_DB_PATH: dbPath,
    SANGUINE_LISTEN: listen,
  };

  const cli = (...args) =>
    execFileSync(binary, args, { env: baseEnv, cwd: dir, encoding: "utf8" }).trim();

  const secrets = [];
  const serverLogs = [];

  cli("migrate");
  const space = cli("identity", "create-space", "--locale", "en");
  const manage = (command, ...args) => cli("identity", command, "--space", space, ...args);
  const owner = manage("provision", "--kind", "user", "--name", "Owner");
  const editor = manage("provision", "--kind", "user", "--name", "Editor");
  manage("first-admin", "--principal", owner);
  let previewService = null;
  if (withPreviewAudience) {
    previewService = manage("provision", "--kind", "service", "--name", "preview-web");
    baseEnv.SANGUINE_PREVIEW_AUDIENCES = JSON.stringify([
      {
        audience: "web",
        space_id: space,
        principal_id: previewService,
        handoff_url: "https://preview.example.com/handoff",
      },
    ]);
  }

  const issue = (principal, scope = "manage", ttl = 300) => {
    const data = JSON.parse(
      manage("issue", "--principal", principal, "--scope", scope, "--ttl", String(ttl)),
    );
    secrets.push(data.token);
    return data;
  };

  const blood = spawn(binary, ["serve"], { env: baseEnv, cwd: dir });
  let readyResolve;
  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    blood.once("exit", (code) => {
      rejectReady(new Error(`sanguine serve exited early with code ${code}: ${serverLogs.join("")}`));
    });
  });

  for (const stream of [blood.stdout, blood.stderr]) {
    stream.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      serverLogs.push(text);
      if (text.includes(`listening http://${listen}`)) {
        readyResolve();
      }
    });
  }

  await Promise.race([
    ready,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out waiting for sanguine serve: ${serverLogs.join("")}`)), 5000),
    ),
  ]);

  t.after(async () => {
    if (!blood.killed && blood.exitCode === null) {
      blood.kill("SIGTERM");
      await once(blood, "exit");
    }
    await rm(dir, { recursive: true, force: true });
    const combined = serverLogs.join("");
    for (const secret of secrets) {
      assert.ok(!combined.includes(secret), "Credential leaked into sanguine server output");
    }
  });

  return {
    cli,
    dbPath,
    apiUrl: `http://${listen}`,
    listen,
    space,
    owner,
    editor,
    previewService,
    manage,
    issue,
    secrets,
  };
}

class StdioMcpClient {
  constructor(env, secretsToWatch = []) {
    this.secrets = [...secretsToWatch];
    this.rawStdout = [];
    this.rawStderr = [];
    this.buffer = "";
    this.pending = new Map();
    this.nextId = 1;
    this.unexpectedLines = [];

    this.proc = spawn(process.execPath, [mcpEntry], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.rawStderr.push(chunk);
    });

    this.proc.stdout.on("data", (chunk) => {
      this.rawStdout.push(chunk);
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        this.#onLine(line);
        idx = this.buffer.indexOf("\n");
      }
    });

    this.proc.on("exit", (code) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP process exited with code ${code}; stderr=${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  #onLine(line) {
    // Every single line on stdout MUST be valid JSON-RPC 2.0.
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, "2.0");
    const key = parsed.id;
    const waiter = this.pending.get(key);
    if (waiter) {
      this.pending.delete(key);
      waiter.resolve(parsed);
    } else {
      this.unexpectedLines.push(parsed);
    }
  }

  get stdout() {
    return this.rawStdout.join("");
  }

  get stderr() {
    return this.rawStderr.join("");
  }

  request(method, params) {
    const id = this.nextId++;
    const payload = params === undefined
      ? { jsonrpc: "2.0", id, method }
      : { jsonrpc: "2.0", id, method, params };
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Timed out waiting for ${method}; stderr=${this.stderr}`));
      }, 5000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolveReq(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params) {
    const payload = params === undefined
      ? { jsonrpc: "2.0", method }
      : { jsonrpc: "2.0", method, params };
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendRaw(line) {
    this.proc.stdin.write(`${line}\n`);
  }

  async initialize(protocolVersion = "2025-03-26") {
    const res = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "sanguine-mcp-test", version: "1.0.0" },
    });
    assert.equal(res.error, undefined);
    this.notify("notifications/initialized");
    return res.result;
  }

  async callTool(name, args) {
    const res = await this.request("tools/call", args === undefined ? { name } : { name, arguments: args });
    assert.equal(res.error, undefined, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`);
    const content = res.result.content;
    assert.ok(Array.isArray(content) && content.length === 1 && content[0].type === "text");
    return {
      isError: res.result.isError === true,
      payload: JSON.parse(content[0].text),
    };
  }

  async close() {
    if (this.proc.exitCode === null) {
      this.proc.stdin.end();
      await once(this.proc, "exit");
    }
    assert.equal(this.buffer, "", "Trailing non-newline-delimited stdout data");
    assert.deepEqual(this.unexpectedLines, [], "Unexpected stdout messages");
    for (const secret of this.secrets) {
      assert.ok(!this.stdout.includes(secret), "Credential leaked into MCP stdout");
      assert.ok(!this.stderr.includes(secret), "Credential leaked into MCP stderr");
    }
  }
}

test("stdio MCP end-to-end: initialization, listing, health, identity, spaces, policy CRUD, conflicts and resources", async (t) => {
  const srv = await setupServer(t);
  const ownerCred = srv.issue(srv.owner, "manage");
  const deliverySecret = "unused_delivery_secret_abc123";
  const scope = { kind: "space", id: srv.space };

  const client = new StdioMcpClient(
    {
      ...process.env,
      SANGUINE_API_URL: srv.apiUrl,
      SANGUINE_API_TOKEN: ownerCred.token,
      SANGUINE_DELIVERY_TOKEN: deliverySecret,
      SANGUINE_REQUEST_TIMEOUT_MS: "5000",
    },
    [ownerCred.token, deliverySecret],
  );
  t.after(() => client.close());

  // Calls before initialize are rejected cleanly, while ping works
  const preInit = await client.request("tools/list");
  assert.equal(preInit.error.code, -32600);
  const earlyPing = await client.request("ping");
  assert.deepEqual(earlyPing.result, {});

  // Initialize + notifications/initialized + ping
  const init = await client.initialize("2025-03-26");
  assert.equal(init.protocolVersion, "2025-03-26");
  assert.equal(init.serverInfo.name, "sanguine-mcp");
  assert.ok(init.capabilities.tools);
  assert.ok(init.capabilities.resources);

  const ping = await client.request("ping");
  assert.deepEqual(ping.result, {});

  // Unknown method returns -32601
  const unknownMethod = await client.request("nonexistent/method");
  assert.equal(unknownMethod.error.code, -32601);

  // List tools and verify annotations & schemas
  const toolsList = await client.request("tools/list");
  assert.equal(toolsList.error, undefined);
  assert.equal(toolsList.result.tools.length, 74);
  const byName = new Map(toolsList.result.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.get("sanguine_list_audit_events").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_health").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_health").annotations.destructiveHint, false);
  assert.equal(byName.get("sanguine_health").annotations.idempotentHint, true);
  assert.equal(byName.get("sanguine_edit_grant").annotations.readOnlyHint, false);
  assert.equal(byName.get("sanguine_edit_grant").annotations.destructiveHint, true);
  assert.equal(byName.get("sanguine_edit_grant").annotations.idempotentHint, false);
  assert.equal(byName.get("sanguine_upload_asset").annotations.readOnlyHint, false);
  assert.equal(byName.get("sanguine_archive_asset").annotations.destructiveHint, true);
  assert.equal(byName.get("sanguine_download_asset_content").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_list_asset_variants").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_get_asset_variant").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_list_entries").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_create_entry").annotations.readOnlyHint, false);
  assert.equal(byName.get("sanguine_get_entry").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_save_entry_draft").annotations.readOnlyHint, false);
  assert.equal(byName.get("sanguine_move_entry").annotations.readOnlyHint, false);
  for (const name of ["sanguine_publish_entry", "sanguine_withdraw_entry"]) {
    assert.equal(byName.get(name).annotations.destructiveHint, true);
    assert.deepEqual(byName.get(name).inputSchema.required, ["id", "expected_version", "revision_id"]);
  }
  assert.equal(byName.get("sanguine_archive_entry").annotations.destructiveHint, true);
  assert.equal(byName.get("sanguine_list_schemas").annotations.readOnlyHint, true);
  assert.equal(byName.get("sanguine_get_schema").annotations.readOnlyHint, true);

  // List resources
  const resourcesList = await client.request("resources/list");
  assert.equal(resourcesList.error, undefined);
  assert.deepEqual(
    resourcesList.result.resources.map((r) => r.uri),
    [
      "sanguine://openapi",
      "sanguine://health",
      "sanguine://me",
      "sanguine://spaces",
      "sanguine://locales",
      "sanguine://folders",
      "sanguine://entries",
      "sanguine://schemas",
      "sanguine://review-policies",
      "sanguine://editorial-actions",
      "sanguine://reviews",
      "sanguine://delivery/entries",
      "sanguine://audit",
    ],
  );

  // Health, identity, spaces tools
  const health = await client.callTool("sanguine_health");
  assert.equal(health.isError, false);
  assert.deepEqual(health.payload, { status: "ok" });

  const me = await client.callTool("sanguine_current_identity", {});
  assert.equal(me.isError, false);
  assert.equal(me.payload.space_id, srv.space);
  assert.equal(me.payload.principal_id, srv.owner);
  assert.equal(me.payload.scope, "manage");

  const spaces = await client.callTool("sanguine_current_spaces");
  assert.equal(spaces.isError, false);
  assert.deepEqual(spaces.payload, [srv.space]);

  // Policy reads: directory, targets, capabilities, can-move
  const dir1 = await client.callTool("sanguine_policy_directory", {
    scope,
    limit: 20,
    offset: 0,
  });
  assert.equal(dir1.isError, false);
  let version = dir1.payload.version;
  assert.equal(typeof version, "number");
  assert.ok(dir1.payload.principals.some((p) => p.id === srv.owner));
  assert.ok(dir1.payload.principals.some((p) => p.id === srv.editor));

  const targets = await client.callTool("sanguine_policy_targets", {
    kind: "space",
    action: "admin",
    limit: 20,
    offset: 0,
  });
  assert.equal(targets.isError, false);
  assert.deepEqual(targets.payload, [srv.space]);

  const ownerCaps = await client.callTool("sanguine_effective_capabilities", {
    scope,
    principal_id: srv.owner,
  });
  assert.equal(ownerCaps.isError, false);
  assert.ok(ownerCaps.payload.actions.includes("admin"));

  const moveCheck = await client.callTool("sanguine_can_move", {
    source_id: "missing-source",
    destination_id: "missing-destination",
  });
  assert.equal(moveCheck.isError, false);
  assert.equal(typeof moveCheck.payload, "boolean");

  // Policy writes: create group -> add member -> grant action -> inspect -> stale conflict -> revoke -> remove member -> delete group
  const staleVersion = version;
  const createdGroup = await client.callTool("sanguine_edit_group", {
    scope,
    version,
    add: true,
    value: "Reviewers",
  });
  assert.equal(createdGroup.isError, false);
  const groupId = createdGroup.payload.id;
  assert.ok(groupId.length > 0);
  version = createdGroup.payload.version;
  assert.ok(version > staleVersion);

  // Stale-version conflict must return isError=true with HTTP 409 conflict
  const staleConflict = await client.callTool("sanguine_edit_group", {
    scope,
    version: staleVersion,
    add: true,
    value: "StaleGroup",
  });
  assert.equal(staleConflict.isError, true);
  assert.equal(staleConflict.payload.error.status, 409);
  assert.equal(staleConflict.payload.error.code, "conflict");

  // Add member to group
  const addedMember = await client.callTool("sanguine_edit_membership", {
    scope,
    version,
    add: true,
    value: { group_id: groupId, principal_id: srv.editor },
  });
  assert.equal(addedMember.isError, false);
  version = addedMember.payload.version;

  // Grant 'review' to group
  const addedGrant = await client.callTool("sanguine_edit_grant", {
    scope,
    version,
    add: true,
    value: { subject: "group", id: groupId, action: "review" },
  });
  assert.equal(addedGrant.isError, false);
  version = addedGrant.payload.version;

  // Verify editor now holds 'review' via group
  const editorCapsGranted = await client.callTool("sanguine_effective_capabilities", {
    scope,
    principal_id: srv.editor,
  });
  assert.equal(editorCapsGranted.isError, false);
  assert.ok(editorCapsGranted.payload.actions.includes("review"));

  // Revoke 'review' grant
  const revokedGrant = await client.callTool("sanguine_edit_grant", {
    scope,
    version,
    add: false,
    value: { subject: "group", id: groupId, action: "review" },
  });
  assert.equal(revokedGrant.isError, false);
  version = revokedGrant.payload.version;

  const editorCapsRevoked = await client.callTool("sanguine_effective_capabilities", {
    scope,
    principal_id: srv.editor,
  });
  assert.equal(editorCapsRevoked.isError, false);
  assert.ok(!editorCapsRevoked.payload.actions.includes("review"));

  // Remove member from group
  const removedMember = await client.callTool("sanguine_edit_membership", {
    scope,
    version,
    add: false,
    value: { group_id: groupId, principal_id: srv.editor },
  });
  assert.equal(removedMember.isError, false);
  version = removedMember.payload.version;

  // Delete empty group
  const deletedGroup = await client.callTool("sanguine_edit_group", {
    scope,
    version,
    add: false,
    value: groupId,
  });
  assert.equal(deletedGroup.isError, false);

  // Invalid arguments checks
  const extraArg = await client.callTool("sanguine_health", { unexpected: true });
  assert.equal(extraArg.isError, true);
  assert.equal(extraArg.payload.error.code, "invalid_arguments");
  assert.equal(extraArg.payload.error.path, "/unexpected");

  const badRange = await client.callTool("sanguine_policy_directory", {
    scope,
    limit: 0,
    offset: 0,
  });
  assert.equal(badRange.isError, true);
  assert.equal(badRange.payload.error.code, "invalid_arguments");
  assert.equal(badRange.payload.error.path, "/limit");

  const badGrantAction = await client.callTool("sanguine_edit_grant", {
    scope,
    version: deletedGroup.payload.version,
    add: true,
    value: { subject: "principal", id: srv.editor, action: "not_an_action" },
  });
  assert.equal(badGrantAction.isError, true);
  assert.equal(badGrantAction.payload.error.code, "invalid_arguments");
  assert.equal(badGrantAction.payload.error.path, "/value/action");

  // Unknown tool and non-object arguments return JSON-RPC -32602
  const unknownTool = await client.request("tools/call", { name: "sanguine_nope", arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  const badArgsType = await client.request("tools/call", { name: "sanguine_health", arguments: [] });
  assert.equal(badArgsType.error.code, -32602);

  // Resource reads
  const resOpenapi = await client.request("resources/read", { uri: "sanguine://openapi" });
  assert.equal(resOpenapi.error, undefined);
  assert.equal(resOpenapi.result.contents[0].mimeType, "application/json");
  const expectedOpenapi = JSON.parse(await readFile(openapiFile, "utf8"));
  assert.deepEqual(JSON.parse(resOpenapi.result.contents[0].text), expectedOpenapi);

  const resHealth = await client.request("resources/read", { uri: "sanguine://health" });
  assert.equal(resHealth.error, undefined);
  assert.deepEqual(JSON.parse(resHealth.result.contents[0].text), { status: "ok" });

  const resMe = await client.request("resources/read", { uri: "sanguine://me" });
  assert.equal(resMe.error, undefined);
  assert.equal(JSON.parse(resMe.result.contents[0].text).principal_id, srv.owner);

  const resSpaces = await client.request("resources/read", { uri: "sanguine://spaces" });
  assert.equal(resSpaces.error, undefined);
  assert.deepEqual(JSON.parse(resSpaces.result.contents[0].text), [srv.space]);

  const resFolders = await client.request("resources/read", { uri: "sanguine://folders" });
  assert.equal(resFolders.error, undefined);
  assert.deepEqual(JSON.parse(resFolders.result.contents[0].text).items, []);

  const resEntries = await client.request("resources/read", { uri: "sanguine://entries" });
  assert.equal(resEntries.error, undefined);
  const rootEntries = JSON.parse(resEntries.result.contents[0].text);
  assert.deepEqual(rootEntries.items, []);
  assert.equal(typeof rootEntries.parent_id, "string");

  // Entry tree & draft workflow over MCP
  const sectionEntry = await client.callTool("sanguine_create_entry", {
    parent_id: rootEntries.parent_id,
    type_key: "index",
    slug: "news",
    title: "News",
    content: { title: "News" },
  });
  assert.equal(sectionEntry.isError, false);
  assert.equal(sectionEntry.payload.version, 1);

  const target = { id: sectionEntry.payload.id, revision_id: sectionEntry.payload.draft_revision_id };
  const publish = await client.callTool("sanguine_publish_entry", { ...target, expected_version: 1 });
  assert.equal(publish.isError, false);
  assert.equal(publish.payload.published_path, "/news");
  assert.equal(publish.payload.published_revision_id, target.revision_id);
  const stalePublish = await client.callTool("sanguine_publish_entry", { ...target, expected_version: 1 });
  assert.equal(stalePublish.payload.error.status, 409);
  const repeat = await client.callTool("sanguine_publish_entry", { ...target, expected_version: 2 });
  assert.deepEqual(repeat.payload, publish.payload);
  const changed = await client.callTool("sanguine_save_entry_draft", {
    id: target.id, expected_version: 2, slug: "updates", content: { title: "Next" },
  });
  assert.equal(changed.payload.published_revision_id, target.revision_id);
  const refreshed = await client.request("resources/read", { uri: "sanguine://entries" });
  const [summary] = JSON.parse(refreshed.result.contents[0].text).items;
  assert.equal(summary.published_path, "/news");
  assert.equal(summary.draft_revision_id, changed.payload.draft_revision_id);
  assert.notEqual(summary.draft_revision_id, summary.published_revision_id);
  const withdrawn = await client.callTool("sanguine_withdraw_entry", { ...target, expected_version: summary.version });
  assert.equal(withdrawn.isError, false);
  assert.equal(withdrawn.payload.version, 4);
  assert.equal(withdrawn.payload.published_revision_id, null);
  assert.equal(withdrawn.payload.published_path, null);
  assert.equal(withdrawn.payload.draft_revision_id, summary.draft_revision_id);

  const rev = { id: target.id, rev_id: target.revision_id };
  const page = await client.callTool("sanguine_list_entry_revisions", { id: rev.id, limit: 1 });
  assert.equal(page.payload.items[0].revision_id, summary.draft_revision_id);
  const last = await client.callTool("sanguine_list_entry_revisions", { id: rev.id, cursor: page.payload.next_cursor });
  assert.equal(last.payload.items[0].revision_id, rev.rev_id);
  assert.equal(last.payload.next_cursor, null);
  const old = await client.callTool("sanguine_get_entry_revision", rev);
  assert.equal(old.payload.content.title, "News");
  const pair = { id: rev.id, from: rev.rev_id, to: summary.draft_revision_id };
  const diff = await client.callTool("sanguine_diff_entry_revisions", pair);
  assert.ok(diff.payload.modified.some((field) => field.path === "/content/title" && field.after === "Next"));
  const templates = await client.request("resources/templates/list");
  assert.equal(templates.result.resourceTemplates.length, 16);
  const base = `sanguine://entries/${rev.id}/revisions`;
  const resource = async (uri) => JSON.parse((await client.request("resources/read", { uri })).result.contents[0].text);
  assert.deepEqual(await resource(`${base}/${rev.rev_id}`), old.payload);
  assert.deepEqual(await resource(`${base}/diff?from=${pair.from}&to=${pair.to}`), diff.payload);
  assert.equal((await client.request("resources/read", { uri: `${base}/..` })).error.code, -32002);
  const restored = await client.callTool("sanguine_restore_entry_revision", { ...rev, expected_version: 4 });
  assert.equal(restored.payload.version, 5);
  assert.equal(restored.payload.content.title, "News");
  assert.equal((await resource(base)).items[0].restored_from_revision_id, rev.rev_id);
  const staleRestore = await client.callTool("sanguine_restore_entry_revision", { ...rev, expected_version: 4 });
  assert.equal(staleRestore.payload.error.status, 409);
  const invalid = await client.callTool("sanguine_list_entry_revisions", { id: rev.id, limit: 101 });
  assert.equal(invalid.payload.error.code, "invalid_arguments");

  const articleEntry = await client.callTool("sanguine_create_entry", {
    parent_id: sectionEntry.payload.id,
    type_key: "article",
    slug: "launch",
    title: "Launch",
    content: {
      title: "Launch",
      reading_minutes: 5,
      featured: false,
      category: "news",
      author: { name: "Owner" },
    },
  });
  assert.equal(articleEntry.isError, false);
  assert.equal(articleEntry.payload.breadcrumbs.length, 2);

  const listedEntries = await client.callTool("sanguine_list_entries", {
    parent_id: sectionEntry.payload.id,
    limit: 20,
    offset: 0,
  });
  assert.equal(listedEntries.isError, false);
  assert.equal(listedEntries.payload.items.length, 1);
  assert.equal(listedEntries.payload.items[0].id, articleEntry.payload.id);

  const fetchedEntry = await client.callTool("sanguine_get_entry", { id: articleEntry.payload.id });
  assert.equal(fetchedEntry.isError, false);
  assert.equal(fetchedEntry.payload.content.title, "Launch");

  const savedDraft = await client.callTool("sanguine_save_entry_draft", {
    id: articleEntry.payload.id,
    expected_version: 1,
    title: "Launch v2",
    content: {
      title: "Launch v2",
      summary: "Updated summary",
      reading_minutes: 6,
      featured: true,
      category: "release",
      author: { name: "Owner" },
    },
  });
  assert.equal(savedDraft.isError, false);
  assert.equal(savedDraft.payload.version, 2);
  assert.notEqual(savedDraft.payload.draft_revision_id, articleEntry.payload.draft_revision_id);

  const staleDraft = await client.callTool("sanguine_save_entry_draft", {
    id: articleEntry.payload.id,
    expected_version: 1,
    content: {
      title: "Stale",
      reading_minutes: 3,
      featured: false,
      category: "news",
      author: { name: "Owner" },
    },
  });
  assert.equal(staleDraft.isError, true);
  assert.equal(staleDraft.payload.error.status, 409);

  const movedEntry = await client.callTool("sanguine_move_entry", {
    id: articleEntry.payload.id,
    expected_version: 2,
    destination_parent_id: rootEntries.parent_id,
    position: 0,
  });
  assert.equal(movedEntry.isError, false);
  assert.equal(movedEntry.payload.parent_id, rootEntries.parent_id);
  assert.equal(movedEntry.payload.position, 0);

  const archivedEntry = await client.callTool("sanguine_archive_entry", {
    id: articleEntry.payload.id,
    expected_version: movedEntry.payload.version,
  });
  assert.equal(archivedEntry.isError, false);
  assert.ok(typeof archivedEntry.payload.archived_at === "number");

  // Schema discovery tools & resource: list schemas, get latest + explicit version, verify admin fields
  const listedSchemas = await client.callTool("sanguine_list_schemas", {});
  assert.equal(listedSchemas.isError, false);
  assert.equal(typeof listedSchemas.payload.policy_version, "number");
  assert.ok(listedSchemas.payload.schemas.some((s) => s.type_key === "article" && s.version === 1));

  const articleSchema = await client.callTool("sanguine_get_schema", { type_key: "article" });
  assert.equal(articleSchema.isError, false);
  assert.equal(articleSchema.payload.type_key, "article");
  assert.equal(articleSchema.payload.version, 1);
  assert.deepEqual(articleSchema.payload.available_versions, [1]);
  const notesField = articleSchema.payload.fields.find((f) => f.key === "internal_notes");
  assert.ok(notesField);
  assert.equal(notesField.editable, true);
  assert.equal(notesField.public, false);

  const layoutV2 = await client.callTool("sanguine_get_schema", { type_key: "layout_page", version: 2 });
  assert.equal(layoutV2.isError, false);
  assert.equal(layoutV2.payload.version, 2);
  assert.deepEqual(layoutV2.payload.available_versions, [1, 2, 3]);

  const missingSchema = await client.callTool("sanguine_get_schema", { type_key: "nonexistent" });
  assert.equal(missingSchema.isError, true);
  assert.equal(missingSchema.payload.error.status, 404);

  const schemasRes = await client.request("resources/read", { uri: "sanguine://schemas" });
  assert.equal(schemasRes.error, undefined);
  const schemasResData = JSON.parse(schemasRes.result.contents[0].text);
  assert.ok(schemasResData.schemas.some((s) => s.type_key === "article"));

  // Media workflow over MCP: create folders -> upload PNG & PDF -> list -> get -> patch -> stale 409 -> download -> archive
  const rootFolder = await client.callTool("sanguine_create_folder", { name: "Editorial" });
  assert.equal(rootFolder.isError, false);
  const childFolder = await client.callTool("sanguine_create_folder", {
    name: "Documents",
    parent_id: rootFolder.payload.id,
  });
  assert.equal(childFolder.isError, false);
  assert.equal(childFolder.payload.parent_id, rootFolder.payload.id);

  const listedFolders = await client.callTool("sanguine_list_folders", { limit: 50, offset: 0 });
  assert.equal(listedFolders.isError, false);
  assert.equal(listedFolders.payload.items.length, 2);

  // Real 1x1 PNG fixture (67 bytes) and minimal PDF fixture
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n", "utf8");

  const uploadedPng = await client.callTool("sanguine_upload_asset", {
    folder_id: rootFolder.payload.id,
    filename: "../../etc/passwd",
    content_type: "image/png",
    content_base64: pngBytes.toString("base64"),
    alt_text: "Tiny pixel",
    attribution: "Sanguine",
  });
  assert.equal(uploadedPng.isError, false);
  assert.equal(uploadedPng.payload.filename, "passwd");
  assert.equal(uploadedPng.payload.width, 1);
  assert.equal(uploadedPng.payload.height, 1);
  assert.equal(uploadedPng.payload.version, 1);

  const uploadedPdf = await client.callTool("sanguine_upload_asset", {
    folder_id: childFolder.payload.id,
    filename: "guide.pdf",
    content_type: "application/pdf",
    content_base64: pdfBytes.toString("base64"),
  });
  assert.equal(uploadedPdf.isError, false);
  assert.equal(uploadedPdf.payload.mime_type, "application/pdf");
  assert.equal(uploadedPdf.payload.width, null);
  assert.equal(uploadedPdf.payload.height, null);

  // Mismatched MIME and SVG rejected with 415
  const mismatched = await client.callTool("sanguine_upload_asset", {
    folder_id: rootFolder.payload.id,
    filename: "spoof.png",
    content_type: "image/png",
    content_base64: pdfBytes.toString("base64"),
  });
  assert.equal(mismatched.isError, true);
  assert.equal(mismatched.payload.error.status, 415);

  const svgRejected = await client.callTool("sanguine_upload_asset", {
    folder_id: rootFolder.payload.id,
    filename: "xss.svg",
    content_type: "image/svg+xml",
    content_base64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64"),
  });
  assert.equal(svgRejected.isError, true);
  assert.equal(svgRejected.payload.error.status, 415);

  // List, get, update, stale conflict, download, archive
  const assetList = await client.callTool("sanguine_list_assets", { q: "Tiny", limit: 20, offset: 0 });
  assert.equal(assetList.isError, false);
  assert.equal(assetList.payload.items.length, 1);
  assert.equal(assetList.payload.items[0].id, uploadedPng.payload.id);

  const fetchedAsset = await client.callTool("sanguine_get_asset", { id: uploadedPng.payload.id });
  assert.equal(fetchedAsset.isError, false);
  assert.equal(fetchedAsset.payload.sha256, uploadedPng.payload.sha256);

  // Dot-segment path traversal must be rejected before hitting /v1/manage/assets
  for (const badId of [".", ".."]) {
    const dotTraversal = await client.callTool("sanguine_get_asset", { id: badId });
    assert.equal(dotTraversal.isError, true);
    assert.equal(dotTraversal.payload.error.code, "invalid_arguments");
    assert.equal(dotTraversal.payload.error.path, "/id");
  }

  const patchedAsset = await client.callTool("sanguine_update_asset", {
    id: uploadedPng.payload.id,
    version: 1,
    alt_text: "Updated alt",
    attribution: "Updated credit",
    filename: "pixel.png",
    folder_id: childFolder.payload.id,
    focal_x: 0.25,
    focal_y: 0.75,
  });
  assert.equal(patchedAsset.isError, false);
  assert.equal(patchedAsset.payload.version, 2);
  assert.equal(patchedAsset.payload.folder_id, childFolder.payload.id);
  assert.equal(patchedAsset.payload.focal_x, 0.25);
  assert.equal(patchedAsset.payload.focal_y, 0.75);

  // List and generate image variants over MCP; PDF rejected cleanly with 400
  const variantsMeta = await client.callTool("sanguine_list_asset_variants", {
    id: uploadedPng.payload.id,
  });
  assert.equal(variantsMeta.isError, false);
  assert.equal(variantsMeta.payload.source_version, 2);
  assert.equal(variantsMeta.payload.focal_x, 0.25);
  assert.equal(variantsMeta.payload.variants.length, 3);

  const thumbVariant = await client.callTool("sanguine_get_asset_variant", {
    id: uploadedPng.payload.id,
    preset: "thumb",
  });
  assert.equal(thumbVariant.isError, false);
  assert.equal(thumbVariant.payload.content_type, "image/webp");
  const thumbBytes = Buffer.from(thumbVariant.payload.content_base64, "base64");
  assert.equal(thumbBytes.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(thumbBytes.subarray(8, 12).toString("ascii"), "WEBP");

  const pdfVariants = await client.callTool("sanguine_list_asset_variants", {
    id: uploadedPdf.payload.id,
  });
  assert.equal(pdfVariants.isError, true);
  assert.equal(pdfVariants.payload.error.status, 400);

  const staleAssetPatch = await client.callTool("sanguine_update_asset", {
    id: uploadedPng.payload.id,
    version: 1,
    alt_text: "Stale",
  });
  assert.equal(staleAssetPatch.isError, true);
  assert.equal(staleAssetPatch.payload.error.status, 409);

  const downloaded = await client.callTool("sanguine_download_asset_content", {
    id: uploadedPng.payload.id,
  });
  assert.equal(downloaded.isError, false);
  assert.equal(downloaded.payload.content_type, "image/png");
  assert.match(downloaded.payload.content_disposition, /^attachment;/);
  assert.deepEqual(Buffer.from(downloaded.payload.content_base64, "base64"), pngBytes);

  const archivedAsset = await client.callTool("sanguine_archive_asset", {
    id: uploadedPng.payload.id,
    version: 2,
  });
  assert.equal(archivedAsset.isError, false);
  assert.equal(archivedAsset.payload.version, 3);
  assert.ok(typeof archivedAsset.payload.archived_at === "number");

  const resUnknown = await client.request("resources/read", { uri: "sanguine://missing" });
  assert.equal(resUnknown.error.code, -32002);
});

test("stdio MCP permission denials, missing credentials, invalid credentials and secret redaction", async (t) => {
  const srv = await setupServer(t);
  const scope = { kind: "space", id: srv.space };

  // 1. Permission denial: non-admin user with manage scope
  const editorManage = srv.issue(srv.editor, "manage");
  const editorClient = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: editorManage.token },
    [editorManage.token],
  );
  t.after(() => editorClient.close());
  await editorClient.initialize();

  const deniedDir = await editorClient.callTool("sanguine_policy_directory", {
    scope,
    limit: 10,
    offset: 0,
  });
  assert.equal(deniedDir.isError, true);
  assert.equal(deniedDir.payload.error.status, 403);
  assert.equal(deniedDir.payload.error.code, "forbidden");

  const deniedWrite = await editorClient.callTool("sanguine_edit_group", {
    scope,
    version: 0,
    add: true,
    value: "UnauthorizedGroup",
  });
  assert.equal(deniedWrite.isError, true);
  assert.equal(deniedWrite.payload.error.status, 403);
  assert.equal(deniedWrite.payload.error.code, "forbidden");

  // Unprivileged principal with zero editorial grants gets empty schema list and 404 on single schema
  const emptySchemas = await editorClient.callTool("sanguine_list_schemas", {});
  assert.equal(emptySchemas.isError, false);
  assert.deepEqual(emptySchemas.payload.schemas, []);
  const deniedSchema = await editorClient.callTool("sanguine_get_schema", { type_key: "article" });
  assert.equal(deniedSchema.isError, true);
  assert.equal(deniedSchema.payload.error.status, 404);

  // 2. Scope denial: identity-only token can read me, cannot list spaces
  const idOnly = srv.issue(srv.owner, "identity");
  const idClient = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: idOnly.token },
    [idOnly.token],
  );
  t.after(() => idClient.close());
  await idClient.initialize();

  const idMe = await idClient.callTool("sanguine_current_identity");
  assert.equal(idMe.isError, false);
  const idSpaces = await idClient.callTool("sanguine_current_spaces");
  assert.equal(idSpaces.isError, true);
  assert.equal(idSpaces.payload.error.status, 403);
  assert.equal(idSpaces.payload.error.code, "forbidden");

  // 3. Missing credentials: health & openapi work, manage tools & resources fail with missing_credential
  const envNoToken = { ...process.env, SANGUINE_LISTEN: srv.listen };
  delete envNoToken.SANGUINE_API_URL;
  delete envNoToken.SANGUINE_API_TOKEN;
  delete envNoToken.SANGUINE_DELIVERY_TOKEN;

  const noCredClient = new StdioMcpClient(envNoToken);
  t.after(() => noCredClient.close());
  await noCredClient.initialize();

  const pubHealth = await noCredClient.callTool("sanguine_health");
  assert.equal(pubHealth.isError, false);
  assert.deepEqual(pubHealth.payload, { status: "ok" });

  const pubResource = await noCredClient.request("resources/read", { uri: "sanguine://health" });
  assert.equal(pubResource.error, undefined);

  const missingCredTool = await noCredClient.callTool("sanguine_current_identity");
  assert.equal(missingCredTool.isError, true);
  assert.equal(missingCredTool.payload.error.code, "missing_credential");

  const missingCredResource = await noCredClient.request("resources/read", { uri: "sanguine://me" });
  assert.ok(missingCredResource.error);
  assert.equal(missingCredResource.error.data.error.code, "missing_credential");

  // 4. Invalid credentials: 401 unauthorized and token NEVER appears in stdout, stderr or payload
  const badSecret = "invalid_secret_token_never_leak_777";
  const badClient = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: badSecret },
    [badSecret],
  );
  t.after(() => badClient.close());
  await badClient.initialize();

  const unauthTool = await badClient.callTool("sanguine_current_identity");
  assert.equal(unauthTool.isError, true);
  assert.equal(unauthTool.payload.error.status, 401);
  assert.equal(unauthTool.payload.error.code, "unauthorized");
  assert.ok(!JSON.stringify(unauthTool.payload).includes(badSecret));

  const unauthResource = await badClient.request("resources/read", { uri: "sanguine://spaces" });
  assert.ok(unauthResource.error);
  assert.equal(unauthResource.error.data.error.status, 401);
  assert.ok(!JSON.stringify(unauthResource).includes(badSecret));

  // Malformed JSON line yields JSON-RPC -32700 parse error and server stays alive
  const parseErrPromise = new Promise((resolveErr, rejectErr) => {
    const timer = setTimeout(() => rejectErr(new Error("Timed out waiting for parse error")), 3000);
    badClient.pending.set(null, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolveErr(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        rejectErr(err);
      },
    });
  });
  badClient.sendRaw("{not valid json");
  const parseErr = await parseErrPromise;
  assert.equal(parseErr.error.code, -32700);
});

test("stdio MCP exits with code 2 on invalid config and redacts credentials in startup diagnostics", async () => {
  const embeddedSecret = "embedded_pass_never_log_42";
  const proc = spawn(process.execPath, [mcpEntry], {
    env: {
      ...process.env,
      SANGUINE_API_URL: `http://user:${embeddedSecret}@127.0.0.1:8080`,
      SANGUINE_API_TOKEN: "tok_startup_secret_888",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8");
  proc.stderr.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    stdout += d;
  });
  proc.stderr.on("data", (d) => {
    stderr += d;
  });

  const [code] = await once(proc, "exit");
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /embedded URL credentials/i);
  assert.ok(!stderr.includes(embeddedSecret));
  assert.ok(!stderr.includes("tok_startup_secret_888"));
});

test("independent MCP sessions race for a lease, renew, override and safely release", async (t) => {
  const srv = await setupServer(t);
  const clients = await Promise.all([srv.owner, srv.owner].map(async (principal) => {
    const { token } = srv.issue(principal);
    const client = new StdioMcpClient(
      { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: token }, [token],
    );
    t.after(() => client.close());
    await client.initialize();
    return client;
  }));
  const created = await clients[0].callTool("sanguine_create_entry", {
    type_key: "index", slug: "story", title: "Story", content: { title: "Story" },
  });
  assert.equal(created.isError, false);
  const { id, parent_id, draft_revision_id } = created.payload;
  const acquire = "sanguine_acquire_entry_lease";
  const release = "sanguine_release_entry_lease";
  const race = await Promise.all(clients.map((client) => client.callTool(acquire, { id })));
  assert.equal(race.filter((r) => !r.isError).length, 1);
  const index = race.findIndex((r) => !r.isError);
  const holder = clients[index];
  const other = clients[1 - index];
  const first = race[index].payload;
  const conflict = race[1 - index].payload.error;
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "lease_held");
  assert.deepEqual(conflict.lease, { holder_name: "Owner", expires_at_ms: first.expires_at_ms });
  assert.equal(first.expires_at_ms - first.acquired_at_ms, 120000);
  const uri = `sanguine://entries/${id}/lease`;
  const status = await other.request("resources/read", { uri });
  const visible = JSON.parse(status.result.contents[0].text);
  assert.equal(visible.held_by_me, false);
  assert.equal(visible.lease_generation, null);
  assert.deepEqual(visible, (await other.callTool("sanguine_get_entry_lease", { id })).payload);
  const guard = { id, expected_version: 1 };
  for (const [tool, fields] of [
    ["sanguine_save_entry_draft", { content: { title: "Edited" } }],
    ["sanguine_restore_entry_revision", { rev_id: draft_revision_id }],
    ["sanguine_move_entry", { destination_parent_id: parent_id, position: 0 }],
    ["sanguine_archive_entry", {}],
  ]) {
    const blocked = await other.callTool(tool, { ...guard, ...fields });
    assert.equal(blocked.payload.error.code, "lease_held");
  }
  const old = { id, lease_generation: first.lease_generation };
  assert.equal((await holder.callTool(acquire, old)).payload.lease_generation, first.lease_generation);
  assert.equal((await holder.callTool(acquire, { id, ttl: 500 })).payload.error.code, "invalid_arguments");
  const taken = (await other.callTool("sanguine_override_entry_lease", { id })).payload;
  assert.equal(taken.held_by_me, true);
  assert.notEqual(taken.lease_generation, first.lease_generation);
  assert.equal((await holder.callTool(release, old)).payload.error.code, "stale_lease");
  const cleared = await other.callTool(release, { id, lease_generation: taken.lease_generation });
  assert.equal(cleared.payload.active, false);
});

test("review policies, reviewer inbox and exact-stage decisions guard publication across MCP sessions", async (t) => {
  const srv = await setupServer(t);
  const [admin, reviewer] = await Promise.all([srv.owner, srv.editor].map(async (principal) => {
    const { token } = srv.issue(principal);
    const client = new StdioMcpClient(
      { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: token }, [token],
    );
    t.after(() => client.close());
    await client.initialize();
    return client;
  }));
  async function call(client, tool, args = {}, code) {
    const result = await client.callTool(`sanguine_${tool}`, args);
    assert.equal(result.isError, !!code, tool + JSON.stringify(result.payload.error));
    if (code) assert.equal(result.payload.error.code, code);
    return result.payload;
  }
  async function read(client, uri) {
    const response = await client.request("resources/read", { uri });
    return JSON.parse(response.result.contents[0].text);
  }
  const scope = { kind: "space", id: srv.space };
  const directory = await call(admin, "policy_directory", { scope, limit: 10, offset: 0 });
  await call(admin, "edit_grant", {
    scope, version: directory.version, add: true, value: { subject: "principal", id: srv.editor, action: "review" },
  });
  const stage = { principal_ids: [srv.editor, srv.owner] };
  const fields = { name: "Editorial", stages: [stage, stage] };
  await call(admin, "create_review_policy", { ...fields, stages: [{ group_ids: ["g", "g"] }] }, "invalid_arguments");
  const policy = await call(admin, "create_review_policy", fields);
  const assignment = await call(admin, "assign_review_policy", { scope, policy_id: policy.id });
  const policies = await call(admin, "list_review_policies");
  assert.deepEqual(policies, await read(admin, "sanguine://review-policies"));
  assert.deepEqual(policies.assignments, [assignment]);
  const entry = await call(admin, "create_entry", { type_key: "index", title: "News", slug: "news", content: {} });
  const target = { id: entry.id, revision_id: entry.draft_revision_id, expected_version: entry.version };
  const guard = (review) => ({ review_id: review.id, expected_version: review.version, stage_index: review.stage_index });
  await call(admin, "publish_entry", target, "review_incomplete");
  const first = await call(admin, "submit_review", target);
  const actions = await call(reviewer, "list_editorial_actions");
  assert.ok(actions.includes("review"));
  assert.deepEqual(actions, await read(reviewer, "sanguine://editorial-actions"));
  const status = await call(admin, "get_review_status", { id: entry.id });
  assert.equal(status.status, "pending");
  assert.deepEqual(status, await read(admin, `sanguine://entries/${entry.id}/reviews`));
  // A reviewer can act on the inbox without receiving draft read access.
  await call(reviewer, "get_review_status", { id: entry.id }, "not_found");
  await call(reviewer, "get_entry_revision", { id: entry.id, rev_id: first.revision_id }, "not_found");
  await call(reviewer, "approve_review", { ...guard(first), stage_index: -1 }, "invalid_arguments");
  await call(reviewer, "approve_review", { ...guard(first), expected_version: "1" }, "invalid_arguments");
  await call(admin, "approve_review", guard(first), "forbidden");
  assert.deepEqual(await read(reviewer, "sanguine://reviews"), [first]);
  assert.deepEqual(await call(reviewer, "list_reviews", { offset: 1, limit: 1 }), []);
  await call(reviewer, "cancel_review", guard(first));
  const next = await call(admin, "submit_review", target);
  await call(reviewer, "request_review_changes", { ...guard(next), reason: "Revise" });
  const saved = await call(admin, "save_entry_draft", {
    id: entry.id, expected_version: entry.version, content: { title: "Updated" },
  });
  const revised = { id: entry.id, revision_id: saved.draft_revision_id, expected_version: saved.version };
  const pending = await call(admin, "submit_review", revised);
  await call(admin, "update_review_policy", { id: policy.id, expected_version: 1, ...fields });
  await call(reviewer, "approve_review", guard(pending), "version_conflict");
  const submitted = await call(admin, "submit_review", revised);
  const second = await call(reviewer, "approve_review", guard(submitted));
  assert.equal(second.stage_index, 1);
  await call(admin, "publish_entry", revised, "review_incomplete");
  assert.equal((await call(reviewer, "approve_review", guard(second))).status, "approved");
  assert.equal((await call(admin, "get_entry", { id: entry.id })).published_revision_id, null);
  assert.equal((await call(admin, "publish_entry", revised)).published_revision_id, revised.revision_id);
  await call(admin, "unassign_review_policy", { scope, policy_id: policy.id, assignment_id: assignment.id });
  assert.deepEqual((await call(admin, "list_review_policies")).assignments, []);
});

test("schedule tools and resource follow worker outcomes and idempotent cancellation", async (t) => {
  const srv = await setupServer(t);
  const { token } = srv.issue(srv.owner);
  const client = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: token }, [token],
  );
  t.after(() => client.close());
  await client.initialize();
  async function call(tool, args, code) {
    const result = await client.callTool(`sanguine_${tool}`, args);
    assert.equal(result.isError, !!code, tool + JSON.stringify(result.payload.error));
    if (code) assert.equal(result.payload.error.code, code);
    return result.payload;
  }
  const { id, version, draft_revision_id } = await call("create_entry", {
    type_key: "index", title: "Future", slug: "future", content: {},
  });
  const guard = { id, expected_version: version };
  const create = "create_entry_schedules";
  const cancel = "cancel_entry_schedule";
  const list = "list_entry_schedules";
  const run = () => srv.cli("jobs", "run-schedules", "--space", srv.space, "--limit", "2");
  await call(create, { ...guard, publish_at_ms: "tomorrow" }, "invalid_arguments");
  const future = Date.now() + 60_000;
  const [first] = await call(create, { ...guard, publish_at_ms: future });
  assert.equal(run(), "0");
  assert.equal((await call("get_entry", { id })).published_revision_id, null);
  await call(create, { ...guard, publish_at_ms: future }, "version_conflict");
  const target = { id, schedule_id: first.id };
  const cancelled = await call(cancel, target);
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(await call(cancel, target), cancelled);
  const [publish, expire] = await call(create, { ...guard, publish_at_ms: Date.now(), expire_at_ms: future + 1 });
  assert.equal(publish.publication_instance_id, expire.publication_instance_id);
  assert.equal(run(), "1");
  assert.equal((await call("get_entry", { id })).published_revision_id, draft_revision_id);
  const history = await call(list, { id });
  assert.deepEqual(history.map((s) => s.status), ["executed", "cancelled", "pending"]);
  assert.deepEqual(await call(list, { id, limit: 1, offset: 1 }), [cancelled]);
  const uri = `sanguine://entries/${id}/schedules`;
  const resource = await client.request("resources/read", { uri });
  assert.deepEqual(JSON.parse(resource.result.contents[0].text), history);
  assert.equal((await call(cancel, { id, schedule_id: expire.id })).status, "cancelled");
});

test("audit tool and resource restrict history and bind continuation filters", async (t) => {
  const srv = await setupServer(t);
  const connect = async (principal) => {
    const { token } = srv.issue(principal);
    const client = new StdioMcpClient(
      { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: token }, [token],
    );
    t.after(() => client.close());
    await client.initialize();
    return client;
  };
  const admin = await connect(srv.owner);
  const editor = await connect(srv.editor);
  const tool = "sanguine_list_audit_events";
  assert.equal((await editor.callTool(tool, {})).payload.error.code, "forbidden");
  assert.equal((await admin.callTool(tool, { limit: 101 })).payload.error.code, "invalid_arguments");
  const create = async (slug) => (await admin.callTool("sanguine_create_entry", {
    type_key: "index", title: slug, slug, content: { title: "private draft" },
  })).payload;
  const entry = await create("visible");
  const hidden = await create("hidden");
  const grant = await admin.callTool("sanguine_edit_grant", {
    scope: { kind: "entry", id: entry.id }, version: 1, add: true,
    value: { subject: "principal", id: srv.editor, action: "audit" },
  });
  assert.equal(grant.isError, false);
  const query = { entry_id: entry.id, actor_id: srv.owner, from_ms: 0, to_ms: Date.now() + 10000 };
  const history = (await editor.callTool(tool, query)).payload;
  assert.deepEqual(history.items.map((row) => row.action).sort(), ["entry.create", "grant.add"]);
  const resource = await editor.request("resources/read", { uri: "sanguine://audit" });
  assert.deepEqual(JSON.parse(resource.result.contents[0].text), history);
  assert.ok(!JSON.stringify(history).includes(hidden.id));
  assert.ok(!JSON.stringify(history).includes("private draft"));
  const first = (await editor.callTool(tool, { ...query, limit: 1 })).payload;
  const cursor = first.next_cursor;
  assert.ok(cursor);
  const changed = await editor.callTool(tool, { ...query, action: "entry.create", cursor });
  assert.equal(changed.payload.error.code, "bad_request");
  const next = (await editor.callTool(tool, { ...query, cursor })).payload;
  assert.deepEqual([...first.items, ...next.items], history.items);
  assert.equal(next.next_cursor, null);
});

test("discussion tools and resource follow draft access, stable Parts and thread versions", async (t) => {
  const srv = await setupServer(t);
  const connect = async (principal) => {
    const { token } = srv.issue(principal);
    const client = new StdioMcpClient(
      { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: token }, [token],
    );
    t.after(() => client.close());
    await client.initialize();
    return client;
  };
  const admin = await connect(srv.owner);
  const editor = await connect(srv.editor);
  async function call(client, tool, args, code) {
    const result = await client.callTool(`sanguine_${tool}`, args);
    assert.equal(result.isError, !!code, tool + JSON.stringify(result.payload.error));
    if (code) assert.equal(result.payload.error.code, code);
    return result.payload;
  }
  const heading = (id) => ({ id, kind: "heading", value: { level: 2, text: id } });
  const content = (...ids) => ({ title: "Test", body: ids.map(heading) });
  const { id, draft_revision_id, version } = await call(admin, "create_entry", {
    type_key: "page", title: "Test", slug: "test", content: content("h", "b"),
  });
  const grant = (add, version) => call(admin, "edit_grant", {
    scope: { kind: "entry", id }, version, add,
    value: { subject: "principal", id: srv.editor, action: "view_draft" },
  });
  const list = "list_entry_discussions";
  const open = "open_entry_discussion";
  const resolve = "resolve_entry_discussion";
  const body = "<em>feedback</em>";
  const anchor = { id, revision_id: draft_revision_id, part_id: "h", field_path: "/parts/h/value/text" };
  await call(editor, list, { id }, "not_found");
  await call(admin, list, { id, status: "done" }, "invalid_arguments");
  await call(admin, open, { ...anchor, body: "" }, "invalid_arguments");
  const access = await grant(true, 1);
  const thread = await call(admin, open, { ...anchor, body });
  assert.equal(thread.anchor_state, "current");
  const target = { id, thread_id: thread.id };
  const replied = await call(editor, "reply_to_entry_discussion", { ...target, body: "reply" });
  assert.deepEqual(replied.comments.map((item) => item.body), [body, "reply"]);
  const uri = `sanguine://entries/${id}/discussions`;
  const resource = await editor.request("resources/read", { uri });
  assert.deepEqual(JSON.parse(resource.result.contents[0].text), [replied]);
  await call(editor, resolve, { ...target, expected_version: 2 }, "forbidden");
  await call(admin, resolve, { ...target, expected_version: 1 }, "version_conflict");
  const done = await call(admin, resolve, { ...target, expected_version: 2 });
  assert.deepEqual(await call(editor, list, { id, status: "open" }), []);
  assert.deepEqual(await call(editor, list, { id, status: "resolved", limit: 1, offset: 0 }), [done]);
  const again = await call(admin, "reopen_entry_discussion", { ...target, expected_version: done.version });
  assert.equal(again.status, "open");
  const saved = await call(admin, "save_entry_draft", { id, expected_version: version, content: content("b", "h") });
  assert.equal((await call(editor, list, { id }))[0].anchor_state, "moved");
  await call(admin, "save_entry_draft", { id, expected_version: saved.version, content: content("b") });
  assert.equal((await call(editor, list, { id }))[0].anchor_state, "outdated");
  const audit = await call(admin, "list_audit_events", { entry_id: id });
  assert.ok(!JSON.stringify(audit).includes(body));
  await grant(false, access.version);
  await call(editor, list, { id }, "not_found");
});

test("delivery tool and resource use only the service token and return the public revision", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Website");
  const delivery = srv.issue(service, "delivery").token;
  const manage = srv.issue(srv.owner).token;
  const connect = async (token) => {
    const client = new StdioMcpClient({
      ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: manage,
      SANGUINE_DELIVERY_TOKEN: token,
    }, srv.secrets);
    t.after(() => client.close());
    await client.initialize();
    return client;
  };
  const client = await connect(delivery);
  const tool = "sanguine_get_published_entry";
  const uri = (id) => `sanguine://delivery/entries/${id}`;
  const call = async (name, args) => {
    const result = await client.callTool(`sanguine_${name}`, args);
    assert.equal(result.isError, false, JSON.stringify(result.payload.error));
    return result.payload;
  };
  const missing = async (id, reader = client) => {
    const { error } = (await reader.callTool(tool, { id })).payload;
    assert.deepEqual([error.status, error.code, error.path], [404, "not_found", ""]);
    const resource = await reader.request("resources/read", { uri: uri(id) });
    assert.equal(resource.error.data.error.code, "not_found");
  };
  const publish = (e) => call("publish_entry", {
    id: e.id, expected_version: e.version, revision_id: e.draft_revision_id,
  });
  const templates = (await client.request("resources/templates/list")).result.resourceTemplates;
  assert.ok(templates.some((r) => r.uriTemplate === `${uri("{id}")}{?expand,locale,fallback}`));
  await missing("absent");
  const atlas = await publish(await call("create_entry", {
    type_key: "article", title: "Atlas", slug: "atlas",
    content: { title: "Atlas", category: "guide", reading_minutes: 5, featured: false,
      author: { name: "Public", internal_email: "hidden@example.invalid" }, internal_notes: "private" },
  }));
  const article = await call("get_published_entry", { id: atlas.id });
  assert.deepEqual(article.content.author, { name: "Public" });
  assert.equal(article.content.internal_notes, undefined);
  const example = await readFile(join(repoDir, "docs", "delivery-example.json"), "utf8");
  const fixture = JSON.parse(example.replaceAll('"atlas"', JSON.stringify(atlas.id)));
  const draft = await call("create_entry", {
    type_key: fixture.type, title: fixture.title, slug: fixture.slug, content: fixture.content,
  });
  const { id } = draft;
  await missing(id);
  const live = await publish(draft);
  const edited = await call("save_entry_draft", {
    id, expected_version: live.version, slug: "later", content: { title: "Later" },
  });
  const output = await call("get_published_entry", { id });
  assert.ok(Number.isSafeInteger(output.published_at_ms));
  assert.deepEqual(output, { ...fixture, space_id: srv.space, id,
    revision_id: draft.draft_revision_id, published_at_ms: output.published_at_ms });
  const resource = await client.request("resources/read", { uri: uri(id) });
  assert.deepEqual(JSON.parse(resource.result.contents[0].text), output);
  const etag = resource.result._meta.etag;
  assert.match(etag, /^"[0-9a-f]{64}"$/);
  for (const [name, args, suffix] of [
    ["get_published_entry", { id }, `entries/${id}`],
    ["resolve_published_entry", { path: fixture.slug }, `resolve?path=${fixture.slug}`],
    ["list_published_entries", {}, "entries"],
    ["search_published_entries", { q: "atlas" }, "search?q=atlas"],
  ]) {
    const request = { name: `sanguine_${name}`, arguments: args };
    const initial = (await client.request("tools/call", request)).result;
    const tag = initial._meta.etag;
    assert.equal(initial._meta.status, 200);
    const cached = await client.request("tools/call", {
      ...request, arguments: { ...args, if_none_match: `W/${tag}` },
    });
    assert.deepEqual(cached.result._meta, { etag: tag, status: 304 });
    assert.deepEqual(JSON.parse(cached.result.content[0].text), { not_modified: true });
    const checked = await client.request("resources/read", {
      uri: `sanguine://delivery/${suffix}`, _meta: { if_none_match: tag },
    });
    assert.deepEqual(checked.result._meta, cached.result._meta);
    assert.deepEqual(JSON.parse(checked.result.contents[0].text), { not_modified: true });
  }
  assert.equal((await client.callTool(tool, { id, if_none_match: "bad\r\nvalue" })).payload.error.code,
    "invalid_arguments");

  const noToken = await connect("");
  assert.equal((await noToken.callTool(tool, { id })).payload.error.code, "missing_credential");
  assert.equal((await noToken.request("resources/read", { uri: uri(id) })).error.data.error.code, "missing_credential");
  const other = srv.cli("identity", "create-space", "--locale", "en");
  const principal = srv.cli("identity", "provision", "--space", other, "--kind", "service", "--name", "Other");
  const foreign = JSON.parse(srv.cli("identity", "issue", "--space", other, "--principal", principal,
    "--scope", "delivery", "--ttl", "300")).token;
  srv.secrets.push(foreign);
  await missing(id, await connect(foreign));

  // Visibility has no management route. Change only the disposable fixture.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(srv.dbPath);
  try {
    const restrict = db.prepare("UPDATE entries SET restricted=? WHERE space_id=? AND id=?");
    restrict.run(1, srv.space, id);
    await missing(id);
    restrict.run(0, srv.space, id);
  } finally {
    db.close();
  }
  const off = await call("withdraw_entry", {
    id, expected_version: edited.version, revision_id: draft.draft_revision_id,
  });
  await missing(id);
  assert.equal((await client.callTool(tool, { id, if_none_match: etag })).payload.error.status, 404);
  await call("archive_entry", { id, expected_version: off.version });
  await missing(id);
});

test("delivery browse and resolve share the public projection and validate continuations", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Reader");
  const client = new StdioMcpClient({
    ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: srv.issue(srv.owner).token,
    SANGUINE_DELIVERY_TOKEN: srv.issue(service, "delivery").token,
  }, srv.secrets);
  t.after(() => client.close());
  await client.initialize();
  const list = "list_published_entries";
  const resolve = "resolve_published_entry";
  const call = async (name, args, expectedError) => {
    const { isError, payload } = await client.callTool(`sanguine_${name}`, args);
    assert.equal(isError, !!expectedError, JSON.stringify(payload.error));
    if (expectedError) {
      assert.equal(payload.error.code, expectedError);
      if (expectedError === "bad_request") assert.equal(payload.error.status, 400);
      if (expectedError === "not_found") assert.equal(payload.error.status, 404);
    }
    return payload;
  };
  const resource = async (suffix) => {
    const reply = await client.request("resources/read", { uri: `sanguine://delivery/${suffix}` });
    assert.equal(reply.error, undefined);
    return JSON.parse(reply.result.contents[0].text);
  };
  const create = (slug) => call("create_entry", { type_key: "index", title: slug, slug, content: {} });
  const publish = (e) => call("publish_entry", {
    id: e.id, expected_version: e.version, revision_id: e.draft_revision_id,
  });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(srv.dbPath);
  t.after(() => db.close());
  const restrict = db.prepare("UPDATE entries SET restricted=1 WHERE space_id=? AND id=?");
  const expected = [];
  let live;
  for (let i = 0; i < 9; i++) {
    const draft = await create(`guide-${i}`);
    if (i === 1) continue;
    const item = await publish(draft);
    if (i === 3) {
      await call("withdraw_entry", { id: item.id, expected_version: item.version, revision_id: draft.draft_revision_id });
    } else if (i === 5) {
      restrict.run(srv.space, item.id);
    } else {
      expected.push(await call("get_published_entry", { id: item.id }));
      live = item;
    }
  }
  expected.sort((a, b) => b.published_at_ms - a.published_at_ms || a.id.localeCompare(b.id));
  assert.deepEqual(await resource("entries"), { items: expected, next_cursor: null });
  const filters = { type: "index", parent_id: live.parent_id, limit: 2 };
  const first = await call(list, filters);
  assert.deepEqual(await resource(`entries?${new URLSearchParams(filters)}`), first);
  const cursor = first.next_cursor;
  assert.ok(cursor);
  const second = await call(list, { ...filters, cursor });
  assert.ok(second.next_cursor);
  const third = await call(list, { ...filters, cursor: second.next_cursor });
  assert.equal(third.next_cursor, null);
  assert.deepEqual([first, second, third].map((p) => p.items.length), [2, 2, 2]);
  assert.deepEqual([...first.items, ...second.items, ...third.items], expected);
  await call(list, { ...filters, cursor, type: "article" }, "bad_request");
  await call(list, { ...filters, cursor: cursor + "x" }, "bad_request");
  await call(list, { extra: 1 }, "invalid_arguments");
  const unknown = await client.request("resources/read", { uri: "sanguine://delivery/entries?extra=x" });
  assert.equal(unknown.error.data.error.status, 400);
  for (const path of ["guide-1", "guide-3", "guide-5"]) await call(resolve, { path }, "not_found");
  for (const path of ["a/../b", "/a\tb", "a/%2e%2e"]) await call(resolve, { path }, "bad_request");
  const old = await call(resolve, { path: "guide-8//" });
  assert.deepEqual(await resource("resolve?path=%2F%2Fguide-8%2F"), old);
  const edit = await call("save_entry_draft", {
    id: live.id, expected_version: live.version, slug: "atlas", content: { title: "Next" },
  });
  assert.deepEqual(await call(resolve, { path: old.path }), old);
  await call(resolve, { path: "/atlas" }, "not_found");
  await publish(edit);
  await call(resolve, { path: old.path }, "not_found");
  assert.deepEqual(await call(resolve, { path: "atlas" }), await call("get_published_entry", { id: live.id }));
});

test("delivery expansion deduplicates targets, stops cycles, redacts hidden IDs and enforces limits", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Expander");
  const client = new StdioMcpClient({
    ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: srv.issue(srv.owner).token,
    SANGUINE_DELIVERY_TOKEN: srv.issue(service, "delivery").token,
  }, srv.secrets);
  t.after(() => client.close());
  await client.initialize();
  const call = async (name, args, expectedError, expectedStatus) => {
    const { isError, payload } = await client.callTool(`sanguine_${name}`, args);
    assert.equal(isError, !!expectedError, JSON.stringify(payload.error));
    if (expectedError) {
      assert.equal(payload.error.code, expectedError);
      if (expectedStatus !== undefined) assert.equal(payload.error.status, expectedStatus);
    }
    return payload;
  };
  const resource = async (suffix) => {
    const reply = await client.request("resources/read", { uri: `sanguine://delivery/${suffix}` });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return JSON.parse(reply.result.contents[0].text);
  };
  const publish = (e) => call("publish_entry", {
    id: e.id, expected_version: e.version, revision_id: e.draft_revision_id,
  });
  const linked = (slug, fields = {}) => call("create_entry", {
    type_key: "linked_article", title: slug, slug, content: { title: slug, ...fields },
  }).then(publish);

  const templates = (await client.request("resources/templates/list")).result.resourceTemplates;
  for (const tmpl of [
    "sanguine://delivery/entries{?type,parent_id,expand,limit,cursor,locale,fallback}",
    "sanguine://delivery/resolve{?path,expand,locale,fallback}",
    "sanguine://delivery/entries/{id}{?expand,locale,fallback}",
  ]) {
    assert.ok(templates.some((r) => r.uriTemplate === tmpl), tmpl);
  }

  const hidden = await call("create_entry", {
    type_key: "article", title: "Hidden", slug: "hidden",
    content: { title: "Hidden", category: "guide", reading_minutes: 3, featured: false, author: { name: "Staff" } },
  }).then(publish);
  const leaf = await call("create_entry", {
    type_key: "article", title: "Leaf", slug: "leaf",
    content: {
      title: "Leaf", category: "guide", reading_minutes: 4, featured: false,
      author: { name: "Staff", internal_email: "hidden@example.invalid" }, internal_notes: "secret",
    },
  }).then(publish);
  let a = await linked("start");
  const c = await linked("end", { featured: leaf.id, related: [hidden.id] });
  const b = await linked("middle", { related: [a.id, c.id] });
  const editedA = await call("save_entry_draft", {
    id: a.id, expected_version: a.version,
    content: { title: "start", featured: a.id, related: [b.id, hidden.id] },
  });
  a = await publish(editedA);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(srv.dbPath);
  t.after(() => db.close());
  db.prepare("UPDATE entries SET restricted=1 WHERE space_id=? AND id=?").run(srv.space, hidden.id);

  const base = await call("get_published_entry", { id: a.id });
  assert.equal("included" in base, false);
  assert.deepEqual(await call("get_published_entry", { id: a.id, expand: 0 }), base);
  assert.ok(!JSON.stringify(base).includes(hidden.id));

  const pubB = await call("get_published_entry", { id: b.id });
  const pubC = await call("get_published_entry", { id: c.id });
  const pubLeaf = await call("get_published_entry", { id: leaf.id });
  const depth2 = await call("get_published_entry", { id: a.id, expand: 2 });
  assert.deepEqual(depth2, { ...base, included: { [b.id]: pubB, [c.id]: pubC } });
  assert.ok(!JSON.stringify(depth2).includes(hidden.id));
  assert.deepEqual(await resource(`entries/${a.id}?expand=2`), depth2);
  assert.deepEqual(await call("resolve_published_entry", { path: "start", expand: 2 }), depth2);
  assert.deepEqual(await resource("resolve?path=start&expand=2"), depth2);

  const depth3 = await call("get_published_entry", { id: a.id, expand: 3 });
  assert.deepEqual(depth3.included, { [b.id]: pubB, [c.id]: pubC, [leaf.id]: pubLeaf });
  assert.ok(!JSON.stringify(depth3).includes("secret"));

  const page = await call("list_published_entries", { type: "linked_article", expand: 3 });
  assert.equal(page.items.length, 3);
  assert.deepEqual(page.included, { [leaf.id]: pubLeaf });
  assert.deepEqual(await resource("entries?type=linked_article&expand=3"), page);

  for (const bad of [-1, 4, 1.5]) {
    await call("get_published_entry", { id: a.id, expand: bad }, "invalid_arguments");
    await call("resolve_published_entry", { path: "start", expand: bad }, "invalid_arguments");
    await call("list_published_entries", { expand: bad }, "invalid_arguments");
  }
  const badRes = await client.request("resources/read", { uri: `sanguine://delivery/entries/${a.id}?expand=4` });
  assert.equal(badRes.error.data.error.status, 400);
  assert.equal(badRes.error.data.error.code, "bad_request");

  const tips = [];
  for (let i = 0; i < 51; i += 1) {
    tips.push((await call("create_entry", {
      type_key: "callout", title: `Tip ${i}`, slug: `tip-${i}`,
      content: { tone: "info", heading: "Note", body: "Hello" },
    }).then(publish)).id);
  }
  const heavy = await call("create_entry", {
    type_key: "reusable_article", title: "Heavy", slug: "heavy",
    content: {
      title: "Heavy", featured_callout: tips[50],
      body: tips.slice(0, 50).map((target_id, i) => ({ id: `p${i}`, kind: "reusable_ref", value: { target_id } })),
    },
  }).then(publish);
  const over = await call("get_published_entry", { id: heavy.id, expand: 1 }, "expansion_limit", 413);
  assert.equal(over.error.path, "/expand");
});

test("delivery search ranks deterministically, treats metacharacters literally, redacts private fields and survives rebuild", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Searcher");
  const client = new StdioMcpClient({
    ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: srv.issue(srv.owner).token,
    SANGUINE_DELIVERY_TOKEN: srv.issue(service, "delivery").token,
  }, srv.secrets);
  t.after(() => client.close());
  await client.initialize();
  const call = async (name, args, expectedError, expectedStatus) => {
    const { isError, payload } = await client.callTool(`sanguine_${name}`, args);
    assert.equal(isError, !!expectedError, JSON.stringify(payload.error));
    if (expectedError) {
      assert.equal(payload.error.code, expectedError);
      if (expectedStatus !== undefined) assert.equal(payload.error.status, expectedStatus);
    }
    return payload;
  };
  const resource = async (suffix) => {
    const reply = await client.request("resources/read", { uri: `sanguine://delivery/${suffix}` });
    assert.equal(reply.error, undefined, JSON.stringify(reply.error));
    return JSON.parse(reply.result.contents[0].text);
  };
  const publish = (e) => call("publish_entry", {
    id: e.id, expected_version: e.version, revision_id: e.draft_revision_id,
  });

  const templates = (await client.request("resources/templates/list")).result.resourceTemplates;
  assert.ok(templates.some((r) => r.uriTemplate === "sanguine://delivery/search{?q,type,limit,cursor,locale,fallback}"));

  const primary = await call("create_entry", {
    type_key: "article", title: "Café Compass", slug: "cafe-compass",
    content: {
      title: "Café Compass", summary: "Compass for 東京 travelers",
      reading_minutes: 4, featured: false, category: "guide",
      internal_notes: "classified_secret_token",
      author: { name: "Ada", internal_email: "hidden_email_token" },
    },
  }).then(publish);
  const secondary = await call("create_entry", {
    type_key: "article", title: "Field Notes", slug: "field-notes",
    content: {
      title: "Field Notes", summary: "Notes referencing a compass once",
      reading_minutes: 3, featured: false, category: "guide",
      author: { name: "Ada" },
    },
  }).then(publish);
  await call("create_entry", {
    type_key: "article", title: "Unpublished Compass", slug: "draft-compass",
    content: {
      title: "Unpublished Compass", summary: "Draft compass",
      reading_minutes: 2, featured: false, category: "news", author: { name: "Ada" },
    },
  });

  const page1 = await call("search_published_entries", { q: "compass", type: "article", limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0].id, primary.id);
  assert.ok(page1.items[0].relevance > 0);
  assert.ok(page1.items[0].highlights.length >= 1);
  assert.ok(!page1.items[0].snippet.includes("<"));
  assert.ok(page1.next_cursor);
  assert.deepEqual(await resource("search?q=compass&type=article&limit=1"), page1);

  const page2 = await call("search_published_entries", {
    q: "compass", type: "article", limit: 1, cursor: page1.next_cursor,
  });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].id, secondary.id);
  assert.equal(page2.next_cursor, null);

  // Unicode & literal metacharacters
  const cafe = await call("search_published_entries", { q: "CAFÉ 東京" });
  assert.deepEqual(cafe.items.map((h) => h.id), [primary.id]);
  for (const literal of ["*", "compass*", "title:compass", "NOT compass", "compass OR nonexistent", "\"unclosed"]) {
    const res = await call("search_published_entries", { q: literal });
    assert.ok(Array.isArray(res.items));
  }
  assert.deepEqual((await call("search_published_entries", { q: "classified_secret_token" })).items, []);
  assert.deepEqual((await call("search_published_entries", { q: "hidden_email_token" })).items, []);

  // Validation errors
  await call("search_published_entries", { q: "   " }, "bad_request", 400);
  await call("search_published_entries", { q: "compass", limit: 51 }, "invalid_arguments");
  await call("search_published_entries", { q: "other", type: "article", cursor: page1.next_cursor }, "bad_request", 400);

  // Immediate removal on withdrawal and deterministic rebuild
  await call("withdraw_entry", {
    id: primary.id, expected_version: primary.version, revision_id: primary.draft_revision_id,
  });
  const afterWithdraw = await call("search_published_entries", { q: "compass" });
  assert.deepEqual(afterWithdraw.items.map((h) => h.id), [secondary.id]);
  const r1 = JSON.parse(srv.cli("search", "rebuild", "--space", srv.space));
  const r2 = JSON.parse(srv.cli("search", "rebuild", "--space", srv.space));
  assert.deepEqual(r1, r2);
  assert.deepEqual(await call("search_published_entries", { q: "compass" }), afterWithdraw);
});

test("stdio MCP server issues and idempotently revokes short-lived preview grants without leaking secrets", async (t) => {
  const srv = await setupServer(t, { withPreviewAudience: true });
  const adminToken = srv.issue(srv.owner, "manage").token;
  const viewerToken = srv.issue(srv.editor, "manage").token;

  const adminMcp = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: adminToken },
    srv.secrets,
  );
  const viewerMcp = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: viewerToken },
    srv.secrets,
  );
  t.after(async () => {
    await adminMcp.close();
    await viewerMcp.close();
  });

  await adminMcp.request("initialize", {});
  await viewerMcp.request("initialize", {});

  const call = async (client, name, args, errCode, errStatus) => {
    const res = await client.request("tools/call", { name: `sanguine_${name}`, arguments: args });
    assert.equal(res.error, undefined);
    const data = JSON.parse(res.result.content[0].text);
    if (errCode) {
      assert.equal(res.result.isError, true);
      assert.equal(data.error.code, errCode);
      if (errStatus) assert.equal(data.error.status, errStatus);
      return data.error;
    }
    assert.notEqual(res.result.isError, true);
    return data;
  };

  const entryA = await call(adminMcp, "create_entry", {
    type_key: "article",
    title: "Preview Alpha",
    slug: "preview-alpha",
    content: {
      title: "Preview Alpha",
      reading_minutes: 3,
      featured: false,
      category: "guide",
      author: { name: "Ada" },
    },
  });
  const entryB = await call(adminMcp, "create_entry", {
    type_key: "article",
    title: "Preview Beta",
    slug: "preview-beta",
    content: {
      title: "Preview Beta",
      reading_minutes: 2,
      featured: false,
      category: "news",
      author: { name: "Ada" },
    },
  });

  // Grant viewer only view_draft on entryA (no preview).
  await call(adminMcp, "edit_grant", {
    scope: { kind: "entry", id: entryA.id },
    version: 1,
    add: true,
    value: { subject: "principal", id: srv.editor, action: "view_draft" },
  });

  const destinations = await call(adminMcp, "list_preview_destinations", { id: entryA.id });
  assert.deepEqual(destinations, [{ audience: "web", handoff_url: "https://preview.example.com/handoff" }]);
  const resource = await adminMcp.request("resources/read", {
    uri: `sanguine://entries/${entryA.id}/preview-destinations`,
  });
  assert.deepEqual(JSON.parse(resource.result.contents[0].text), destinations);
  await call(viewerMcp, "list_preview_destinations", { id: entryA.id }, "forbidden", 403);

  // Issue preview grant via MCP.
  const grant = await call(adminMcp, "issue_preview_grant", {
    id: entryA.id,
    revision_id: entryA.draft_revision_id,
    audience: "web",
    ttl_seconds: 120,
  });
  assert.ok(grant.grant_id);
  assert.equal(grant.audience, "web");
  assert.match(grant.secret, /^[0-9a-f]{64}$/);
  assert.ok(grant.expires_at_ms > Date.now());
  // Watch the issued secret in server stderr logs (must never appear).
  srv.secrets.push(grant.secret);

  // Unknown audience, cross-Entry revision mismatch, unauthorized viewer, and over-cap TTL fail cleanly.
  await call(
    adminMcp,
    "issue_preview_grant",
    { id: entryA.id, revision_id: entryA.draft_revision_id, audience: "unknown", ttl_seconds: 60 },
    "unknown_audience",
    400,
  );
  await call(
    adminMcp,
    "issue_preview_grant",
    { id: entryA.id, revision_id: entryB.draft_revision_id, audience: "web", ttl_seconds: 60 },
    "not_found",
    404,
  );
  await call(
    viewerMcp,
    "issue_preview_grant",
    { id: entryA.id, revision_id: entryA.draft_revision_id, audience: "web", ttl_seconds: 60 },
    "forbidden",
    403,
  );
  await call(
    adminMcp,
    "issue_preview_grant",
    { id: entryA.id, revision_id: entryA.draft_revision_id, audience: "web", ttl_seconds: 301 },
    "invalid_arguments",
  );

  // Unauthorized viewer and cross-Entry revocation fail; authorized revocation is idempotent.
  await call(viewerMcp, "revoke_preview_grant", { id: entryA.id, grant_id: grant.grant_id }, "forbidden", 403);
  await call(adminMcp, "revoke_preview_grant", { id: entryB.id, grant_id: grant.grant_id }, "not_found", 404);
  const rev1 = await call(adminMcp, "revoke_preview_grant", { id: entryA.id, grant_id: grant.grant_id });
  assert.equal(rev1.grant_id, grant.grant_id);
  assert.equal(rev1.entry_id, entryA.id);
  assert.equal(rev1.revision_id, entryA.draft_revision_id);
  assert.equal(rev1.audience, "web");
  assert.ok(rev1.revoked_at_ms > 0);
  const rev2 = await call(adminMcp, "revoke_preview_grant", { id: entryA.id, grant_id: grant.grant_id });
  assert.deepEqual(rev2, rev1);

  // MCP stderr must never contain the preview secret.
  assert.ok(!adminMcp.rawStderr.join("").includes(grant.secret));

  // Exchange a single-use preview grant via dedicated preview-scope service credential.
  const previewTok = srv.issue(srv.previewService, "preview", 300).token;
  const previewMcp = new StdioMcpClient(
    { ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_PREVIEW_TOKEN: previewTok },
    [...srv.secrets, previewTok],
  );
  t.after(async () => {
    await previewMcp.close();
  });
  await previewMcp.request("initialize", {});

  // Create an Entry with non-public fields plus a newer draft after grant issuance.
  const story = await call(adminMcp, "create_entry", {
    type_key: "article",
    title: "Pinned Preview v1",
    slug: "pinned-preview",
    content: {
      title: "Pinned Preview v1",
      reading_minutes: 4,
      featured: true,
      category: "guide",
      editorial_status: "embargoed",
      internal_notes: "private admin note",
      author: { name: "Ada", internal_email: "ada@internal.local" },
    },
  });
  const exGrant = await call(adminMcp, "issue_preview_grant", {
    id: story.id,
    revision_id: story.draft_revision_id,
    audience: "web",
    ttl_seconds: 120,
  });
  srv.secrets.push(exGrant.secret);
  previewMcp.secrets.push(exGrant.secret);

  // Save a newer draft; exchange must still return the pinned v1 revision.
  await call(adminMcp, "save_entry_draft", {
    id: story.id,
    expected_version: story.version,
    title: "Newer Draft v2",
    content: {
      title: "Newer Draft v2",
      reading_minutes: 9,
      featured: false,
      category: "news",
      author: { name: "Ada" },
    },
  });

  // Public-only expansion check with a published callout and an unpublished draft callout.
  const pubCallout = await call(adminMcp, "create_entry", {
    type_key: "callout",
    title: "Published Callout",
    slug: "pub-callout",
    content: { tone: "info", heading: "Live Heading", body: "Live Body" },
  });
  await call(adminMcp, "publish_entry", {
    id: pubCallout.id,
    expected_version: pubCallout.version,
    revision_id: pubCallout.draft_revision_id,
  });
  const draftCallout = await call(adminMcp, "create_entry", {
    type_key: "callout",
    title: "Hidden Draft Callout",
    slug: "hidden-draft-callout",
    content: { tone: "warning", heading: "Secret Draft", body: "Never Leak" },
  });
  const hub = await call(adminMcp, "create_entry", {
    type_key: "reusable_article",
    title: "Hub Draft",
    slug: "hub-draft",
    content: {
      title: "Hub Draft",
      body: [
        { id: "p1", kind: "reusable_ref", value: { target_id: pubCallout.id } },
        { id: "p2", kind: "reusable_ref", value: { target_id: draftCallout.id } },
      ],
    },
  });
  const hubGrant = await call(adminMcp, "issue_preview_grant", {
    id: hub.id,
    revision_id: hub.draft_revision_id,
    audience: "web",
    ttl_seconds: 120,
  });
  srv.secrets.push(hubGrant.secret);
  previewMcp.secrets.push(hubGrant.secret);

  // Exchange story grant: returns exact pinned revision with non-public fields stripped.
  const exchanged = await call(previewMcp, "exchange_preview_grant", { secret: exGrant.secret, locale: "en", fallback: false });
  assert.equal(exchanged.resolved_locale, "en");
  assert.equal(exchanged.id, story.id);
  assert.equal(exchanged.revision_id, story.draft_revision_id);
  assert.equal(exchanged.title, "Pinned Preview v1");
  assert.equal(exchanged.published_at_ms, null);
  assert.equal(exchanged.content.title, "Pinned Preview v1");
  assert.equal(exchanged.content.editorial_status, undefined);
  assert.equal(exchanged.content.internal_notes, undefined);
  assert.equal(exchanged.content.author.internal_email, undefined);
  assert.equal(exchanged.included, undefined);

  // Replay fails with uniform 404 not_found.
  await call(previewMcp, "exchange_preview_grant", { secret: exGrant.secret }, "not_found", 404);

  // Exchange hub grant with expand=1: expands only the published callout and redacts the unpublished draft.
  const expanded = await call(previewMcp, "exchange_preview_grant", { secret: hubGrant.secret, expand: 1 });
  assert.equal(expanded.id, hub.id);
  assert.ok(expanded.included[pubCallout.id]);
  assert.equal(expanded.included[pubCallout.id].content.heading, "Live Heading");
  assert.equal(expanded.included[draftCallout.id], undefined);
  assert.equal(expanded.content.body.length, 1);
  assert.equal(expanded.content.body[0].value.target_id, pubCallout.id);

  // Unsaved candidate preview grant via MCP: issue, verify zero new revisions, exchange, and verify replay/stale base.
  const currentStory = await call(adminMcp, "get_entry", { id: story.id });
  const revsBefore = await call(adminMcp, "list_entry_revisions", { id: story.id });
  await call(
    adminMcp,
    "issue_preview_grant",
    {
      id: story.id,
      audience: "web",
      candidate: {
        base_revision_id: currentStory.draft_revision_id,
        expected_version: currentStory.version + 1,
        title: "Stale Candidate",
        content: { title: "Stale Candidate", reading_minutes: 5, featured: false, category: "guide", author: { name: "Admin" } },
      },
    },
    "version_conflict",
    409,
  );
  const candGrant = await call(adminMcp, "issue_preview_grant", {
    id: story.id,
    audience: "web",
    ttl_seconds: 60,
    candidate: {
      base_revision_id: currentStory.draft_revision_id,
      expected_version: currentStory.version,
      title: "Unsaved MCP Candidate",
      content: {
        title: "Unsaved MCP Candidate",
        reading_minutes: 9,
        featured: true,
        category: "release",
        editorial_status: "embargoed",
        author: { name: "Admin", internal_email: "secret@example.com" },
      },
    },
  });
  previewMcp.secrets.push(candGrant.secret);
  const revsAfter = await call(adminMcp, "list_entry_revisions", { id: story.id });
  assert.equal(revsAfter.items.length, revsBefore.items.length);

  const candExchanged = await call(previewMcp, "exchange_preview_grant", { secret: candGrant.secret });
  assert.equal(candExchanged.id, story.id);
  assert.equal(candExchanged.revision_id, currentStory.draft_revision_id);
  assert.equal(candExchanged.title, "Unsaved MCP Candidate");
  assert.equal(candExchanged.published_at_ms, null);
  assert.equal(candExchanged.content.title, "Unsaved MCP Candidate");
  assert.equal(candExchanged.content.reading_minutes, 9);
  assert.equal(candExchanged.content.editorial_status, undefined);
  assert.equal(candExchanged.content.author.internal_email, undefined);
  await call(previewMcp, "exchange_preview_grant", { secret: candGrant.secret }, "not_found", 404);

  assert.ok(!previewMcp.rawStderr.join("").includes(exGrant.secret));
  assert.ok(!previewMcp.rawStderr.join("").includes(hubGrant.secret));
  assert.ok(!previewMcp.rawStderr.join("").includes(candGrant.secret));
});

test("media usage and conditional binary delivery follow publication and release", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Website");
  const client = new StdioMcpClient({
    ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: srv.issue(srv.owner).token,
    SANGUINE_DELIVERY_TOKEN: srv.issue(service, "delivery").token,
  }, srv.secrets);
  t.after(() => client.close());
  await client.initialize();
  const call = async (name, args, status) => {
    const { isError, payload } = await client.callTool(`sanguine_${name}`, args);
    assert.equal(isError, !!status, JSON.stringify(payload.error));
    if (status) assert.equal(payload.error.status, status);
    return payload;
  };
  const folder = await call("create_folder", { name: "Images" });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const upload = async (filename) => {
    const a = await call("upload_asset", {
      folder_id: folder.id, filename, content_type: "image/png", content_base64: png, alt_text: "Map",
    });
    assert.equal(a.public_release, false);
    return call("update_asset", { id: a.id, version: a.version, public_release: true });
  };
  const a = await upload("first.png");
  const b = await upload("next.png");
  const content = (asset) => ({ title: "Atlas", body: { version: 1, blocks: [{ type: "image", asset_id: asset.id }] } });
  const create = (slug, asset) => call("create_entry", { type_key: "rich_article", slug, title: slug, content: content(asset) });
  const publish = (e) => call("publish_entry", { id: e.id, expected_version: e.version, revision_id: e.draft_revision_id });
  const withdraw = (e) => call("withdraw_entry", { id: e.id, expected_version: e.version, revision_id: e.published_revision_id });
  const draft = await create("guide", a);
  const usage = await call("get_asset_usage", { id: a.id, scope: "active", limit: 1 });
  assert.equal(usage.items[0].in_draft, true);
  const read = (uri, tag) => client.request("resources/read", { uri, ...(tag ? { _meta: { if_none_match: tag } } : {}) });
  const edges = await read(`sanguine://assets/${a.id}/usage?limit=1`);
  assert.deepEqual(JSON.parse(edges.result.contents[0].text), usage);
  await call("archive_asset", { id: a.id, version: a.version }, 409);
  await call("get_published_asset", { id: a.id }, 404);
  const live = await publish(draft);
  for (const variant of [false, true]) {
    const uri = `sanguine://delivery/assets/${a.id}${variant ? "/variants/thumb" : ""}`;
    const name = variant ? "sanguine_get_published_asset_variant" : "sanguine_get_published_asset";
    const args = { id: a.id, ...(variant ? { preset: "thumb" } : {}) };
    const initial = (await client.request("tools/call", { name, arguments: args })).result;
    const tag = initial._meta.etag;
    const resource = (await read(uri)).result;
    assert.equal(resource._meta.etag, tag);
    assert.equal(resource.contents[0].blob, JSON.parse(initial.content[0].text).content_base64);
    assert.equal(resource.contents[0].mimeType, variant ? "image/webp" : "image/png");
    if (!variant) assert.equal(resource.contents[0].blob, png);
    assert.equal((await read(uri, tag)).result._meta.status, 304);
    assert.deepEqual((await client.callTool(name, { ...args, if_none_match: tag })).payload, { not_modified: true });
  }
  const edit = await call("save_entry_draft", { id: live.id, expected_version: live.version, content: content(b) });
  assert.equal((await call("get_published_asset", { id: a.id })).content_base64, png);
  await call("get_published_asset", { id: b.id }, 404);
  const next = await publish(edit);
  await call("get_published_asset", { id: a.id, if_none_match: "*" }, 404);
  assert.equal((await call("get_asset_usage", { id: a.id, scope: "historical" })).items.length, 1);
  const shared = await publish(await create("shared", b));
  await withdraw(next);
  assert.equal((await call("get_published_asset", { id: b.id })).content_base64, png);
  await withdraw(shared);
  await call("get_published_asset", { id: b.id }, 404);
});

test("locale tools and resources select published siblings and isolate search", async (t) => {
  const srv = await setupServer(t);
  const service = srv.manage("provision", "--kind", "service", "--name", "Localized");
  const client = new StdioMcpClient({
    ...process.env, SANGUINE_API_URL: srv.apiUrl, SANGUINE_API_TOKEN: srv.issue(srv.owner).token,
    SANGUINE_DELIVERY_TOKEN: srv.issue(service, "delivery").token,
  }, srv.secrets);
  t.after(() => client.close());
  await client.initialize();
  const call = async (name, args = {}) => {
    const result = await client.callTool(`sanguine_${name}`, args);
    assert.equal(result.isError, false, JSON.stringify(result.payload.error));
    return result.payload;
  };
  const read = async (uri) => JSON.parse((await client.request("resources/read", { uri })).result.contents[0].text);
  const config = await call("get_locales");
  assert.deepEqual(await read("sanguine://locales"), config);
  await call("update_locales", { expected_version: config.version, locales: [...config.locales,
    { locale_code: "fr", label: "French", is_default: false, enabled: true, fallback_locale_code: "en" }] });
  const draft = await call("create_entry", { type_key: "index", title: "Guide", slug: "guide", content: {} });
  const publish = (e) => call("publish_entry", { id: e.id, expected_version: e.version, revision_id: e.draft_revision_id });
  const { id, version } = await publish(draft);
  const fr = await call("create_translation", { id, expected_version: version, locale_code: "fr" });
  const group = await call("list_translations", { id });
  assert.deepEqual(await read(`sanguine://entries/${id}/translations`), group);
  assert.equal(group.items[0].source_revision_id, draft.draft_revision_id);
  const fallback = await call("get_published_entry", { id, locale: "fr", fallback: true });
  assert.deepEqual(fallback.available_locales, ["en"]);
  assert.equal(fallback.resolved_locale, "en");
  assert.deepEqual((await call("search_published_entries", { q: "guide", locale: "fr" })).items, []);
  await publish(fr);
  const resolved = await call("resolve_published_entry", { path: "/guide", locale: "fr" });
  assert.equal(resolved.id, fr.id);
  assert.deepEqual((await call("list_published_entries", { locale: "fr", fallback: true })).items, [resolved]);
  assert.deepEqual(await read(`sanguine://delivery/entries/${id}?locale=fr`), resolved);
  assert.equal((await read("sanguine://delivery/search?q=guide&locale=fr")).items[0].id, fr.id);
});

test("MCP delivery and preview tools enforce cross-Space isolation, ETag invalidation, and single-use preview exchange", async (t) => {
  const srv = await setupServer(t, { withPreviewAudience: true });
  const spaceB = srv.cli("identity", "create-space", "--locale", "en");
  const ownerB = srv.cli("identity", "provision", "--space", spaceB, "--kind", "user", "--name", "OwnerB");
  srv.cli("identity", "first-admin", "--space", spaceB, "--principal", ownerB);
  const delSvcA = srv.manage("provision", "--kind", "service", "--name", "del-a");
  const delSvcB = srv.cli("identity", "provision", "--space", spaceB, "--kind", "service", "--name", "del-b");

  const tokOwnerA = srv.issue(srv.owner, "manage").token;
  const tokDelA = srv.issue(delSvcA, "delivery").token;
  const tokPrevA = srv.issue(srv.previewService, "preview").token;
  const tokDelB = JSON.parse(srv.cli("identity", "issue", "--space", spaceB, "--principal", delSvcB, "--scope", "delivery", "--ttl", "300")).token;
  srv.secrets.push(tokDelB);

  const clientA = new StdioMcpClient({
    ...process.env,
    SANGUINE_API_URL: srv.apiUrl,
    SANGUINE_API_TOKEN: tokOwnerA,
    SANGUINE_DELIVERY_TOKEN: tokDelA,
    SANGUINE_PREVIEW_TOKEN: tokPrevA,
  }, srv.secrets);
  const clientB = new StdioMcpClient({
    ...process.env,
    SANGUINE_API_URL: srv.apiUrl,
    SANGUINE_DELIVERY_TOKEN: tokDelB,
  }, srv.secrets);
  t.after(async () => {
    await clientA.close();
    await clientB.close();
  });
  await clientA.initialize();
  await clientB.initialize();

  // Create draft + published entry in Space A.
  const draft = (await clientA.callTool("sanguine_create_entry", {
    type_key: "index", slug: "mcp-draft", title: "MCP Secret Draft", content: { title: "MCP Secret Draft" },
  })).payload;
  const pub0 = (await clientA.callTool("sanguine_create_entry", {
    type_key: "index", slug: "mcp-live", title: "MCP Live", content: { title: "MCP Live" },
  })).payload;
  const pub = (await clientA.callTool("sanguine_publish_entry", {
    id: pub0.id, expected_version: pub0.version, revision_id: pub0.draft_revision_id,
  })).payload;

  // Draft is invisible to Space A delivery (404 + omitted from search/browse/resolve).
  const draftDel = await clientA.callTool("sanguine_get_published_entry", { id: draft.id });
  assert.equal(draftDel.isError, true);
  assert.equal(draftDel.payload.error.status, 404);
  const searchDraft = await clientA.callTool("sanguine_search_published_entries", { q: "Secret" });
  assert.deepEqual(searchDraft.payload.items, []);

  // Capture Space A valid ETag, verify 304 for Space A, and verify 404 (never 304) for Space B!
  const liveRaw = await clientA.request("tools/call", {
    name: "sanguine_get_published_entry", arguments: { id: pub.id },
  });
  const liveEtag = liveRaw.result._meta.etag;
  assert.ok(liveEtag);
  const hit304 = await clientA.callTool("sanguine_get_published_entry", { id: pub.id, if_none_match: liveEtag });
  assert.deepEqual(hit304.payload, { not_modified: true });

  const crossSpace = await clientB.callTool("sanguine_get_published_entry", { id: pub.id, if_none_match: liveEtag });
  assert.equal(crossSpace.isError, true);
  assert.equal(crossSpace.payload.error.status, 404);
  const crossSearch = await clientB.callTool("sanguine_search_published_entries", { q: "Live" });
  assert.deepEqual(crossSearch.payload.items, []);

  // Withdrawing Space A entry invalidates stale ETag -> 404 (never 304).
  await clientA.callTool("sanguine_withdraw_entry", {
    id: pub.id, expected_version: pub.version, revision_id: pub.published_revision_id,
  });
  const afterWithdraw = await clientA.callTool("sanguine_get_published_entry", { id: pub.id, if_none_match: liveEtag });
  assert.equal(afterWithdraw.isError, true);
  assert.equal(afterWithdraw.payload.error.status, 404);

  // Single-use candidate preview exchange over MCP: first succeeds, replay returns 404, secret never leaks.
  const grant = (await clientA.callTool("sanguine_issue_preview_grant", {
    id: draft.id,
    audience: "web",
    candidate: {
      base_revision_id: draft.draft_revision_id,
      expected_version: draft.version,
      title: "MCP Unsaved Preview",
      content: { title: "MCP Unsaved Preview" },
    },
  })).payload;
  const ex1 = await clientA.callTool("sanguine_exchange_preview_grant", { secret: grant.secret });
  assert.equal(ex1.isError, false);
  assert.equal(ex1.payload.title, "MCP Unsaved Preview");
  const ex2 = await clientA.callTool("sanguine_exchange_preview_grant", { secret: grant.secret });
  assert.equal(ex2.isError, true);
  assert.equal(ex2.payload.error.status, 404);
});
