import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "playwright"
import { createServer, preview } from "vite"

const binary = resolve(process.env.SANGUINE_BINARY ?? "../sanguine")
const host = "127.0.0.1"

async function setup(t, { production = false, previewAudiences } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-forms-admin-"))
  const probe = createSocket().listen(0, host)
  await once(probe, "listening")
  const listen = host + ":" + probe.address().port
  probe.close()
  await once(probe, "close")

  const dbPath = join(dir, "test.sqlite3")
  const env = {
    ...process.env,
    SANGUINE_DB_PATH: dbPath,
    SANGUINE_MEDIA_DIR: join(dir, "media"),
    SANGUINE_LISTEN: listen,
  }
  const cli = (...args) => execFileSync(binary, args, { env, cwd: dir, encoding: "utf8" }).trim()
  const diagnostics = []
  const secrets = []
  let blood, vite, browser

  t.after(async () => {
    await browser?.close()
    await vite?.close()
    if (blood?.kill()) await once(blood, "exit")
    await rm(dir, { recursive: true, force: true })
    assert.ok(!secrets.some(token => diagnostics.join("").includes(token)), "credential leaked in diagnostics or URL")
  })

  cli("migrate")
  const spaceA = cli("identity", "create-space", "--locale", "en")
  const spaceB = cli("identity", "create-space", "--locale", "en")

  const adminA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", "Alice Admin")
  cli("identity", "first-admin", "--space", spaceA, "--principal", adminA)

  const authorA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", "Remy Author")
  const viewerA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", "Veda Viewer")

  const adminB = cli("identity", "provision", "--space", spaceB, "--kind", "user", "--name", "Bea SpaceB")
  cli("identity", "first-admin", "--space", spaceB, "--principal", adminB)

  function issue(space, principal, ttl = 300, scope = "manage") {
    const data = JSON.parse(cli(
      "identity", "issue",
      "--space", space,
      "--principal", principal,
      "--scope", scope,
      "--ttl", String(ttl),
    ))
    secrets.push(data.token)
    return data
  }

  env.SANGUINE_PREVIEW_AUDIENCES = JSON.stringify(previewAudiences?.({ cli, spaceA, issue }) ?? [])
  blood = spawn(binary, ["serve"], { env, cwd: dir })
  for (const stream of [blood.stdout, blood.stderr]) {
    stream.on("data", data => diagnostics.push(data.toString()))
  }
  await once(blood.stderr, "data", { signal: AbortSignal.timeout(5000) })
  assert.ok(diagnostics.join("").includes("listening http://" + listen))

  process.env.SANGUINE_LISTEN = listen
  if (production) {
    vite = await preview({ preview: { port: 0 } })
  } else {
    vite = await createServer({ server: { port: 0 } })
    await vite.listen()
  }

  const origin = "http://" + host + ":" + vite.httpServer.address().port
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  })
  const context = await browser.newContext({
    baseURL: origin,
    viewport: production ? { width: 360, height: 740 } : { width: 1366, height: 850 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)

  context.on("console", event => diagnostics.push(event.text()))
  context.on("request", request => diagnostics.push(request.url()))

  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => assert.deepEqual(errors, []))

  return {
    page,
    dbPath,
    secrets,
    origin,
    cli,
    spaceA,
    spaceB,
    adminA,
    authorA,
    viewerA,
    adminB,
    issue,
  }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })
const childOpen = (page, text) => page.getByRole("list", { name: "Child entries" }).locator(".entries-child-open", { hasText: text })

async function signIn(page, token) {
  await field(page).fill(token)
  await field(page).press("Enter")
}

async function checkBrowserState(page, tokens = []) {
  const state = await page.evaluate(async forbidden => {
    const leaked = forbidden.some(tok => location.href.includes(tok))
    return {
      cookies: document.cookie.length,
      local: localStorage.length,
      session: sessionStorage.length,
      databases: (await indexedDB.databases()).length,
      caches: (await caches.keys()).length,
      overflow: document.documentElement.scrollWidth > innerWidth,
      leaked,
    }
  }, tokens)
  assert.deepEqual(state, {
    cookies: 0,
    local: 0,
    session: 0,
    databases: 0,
    caches: 0,
    overflow: false,
    leaked: false,
  })
}

async function apiJson(origin, token, path, { method = "GET", body } = {}) {
  const headers = { Authorization: "Bearer " + token, Accept: "application/json" }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(origin + "/v1/manage/" + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, data: await res.json() }
}

async function grantAction(origin, token, scope, principalId, action, add = true) {
  const dir = await apiJson(origin, token, "policy/directory", {
    method: "POST",
    body: { scope, limit: 50, offset: 0 },
  })
  assert.equal(dir.status, 200, JSON.stringify(dir.data))
  const res = await apiJson(origin, token, "policy/grants", {
    method: "POST",
    body: {
      scope,
      version: dir.data.version,
      add,
      value: { subject: "principal", id: principalId, action },
    },
  })
  assert.equal(res.status, 200, JSON.stringify(res.data))
  return res.data
}

export { setup, heading, button, childOpen, signIn, checkBrowserState, apiJson, grantAction }
