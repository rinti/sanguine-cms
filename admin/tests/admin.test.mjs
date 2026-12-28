import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { chromium } from "playwright"
import { createServer, preview } from "vite"

const binary = resolve(process.env.SANGUINE_BINARY ?? "../sanguine")
const host = "127.0.0.1"
const me = "/v1/manage/me"
const name = "Alice <editor>"

async function setup(t, production) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-admin-"))
  const probe = createSocket().listen(0, host)
  await once(probe, "listening")
  const listen = host + ":" + probe.address().port
  probe.close()
  await once(probe, "close")
  const env = { ...process.env, SANGUINE_DB_PATH: join(dir, "test.sqlite3"), SANGUINE_LISTEN: listen }
  const cli = (...args) => execFileSync(binary, args, { env, cwd: dir, encoding: "utf8" }).trim()
  const diagnostics = []
  const secrets = []
  let blood, vite, browser
  t.after(async () => {
    await browser?.close()
    await vite?.close()
    if (blood?.kill()) await once(blood, "exit")
    await rm(dir, { recursive: true, force: true })
    assert.ok(!secrets.some(token => diagnostics.join("").includes(token)), "credential in diagnostics or URL")
  })

  cli("migrate")
  const space = cli("identity", "create-space", "--locale", "en")
  const manage = (command, ...args) => cli("identity", command, "--space", space, ...args)
  const user = manage("provision", "--kind", "user", "--name", name)
  const service = manage("provision", "--kind", "service", "--name", "Importer")
  function issue(principal = user, ttl = 300, scope = "manage") {
    const data = JSON.parse(manage("issue", "--principal", principal, "--scope", scope, "--ttl", String(ttl)))
    secrets.push(data.token)
    return data
  }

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
  const page = await browser.newPage({ baseURL: origin, viewport: production
    ? { width: 360, height: 740 } : { width: 1366, height: 850 } })
  page.setDefaultTimeout(5000)
  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => diagnostics.push(request.url(), request.postData() ?? ""))
  const errors = []
  page.on("pageerror", () => errors.push("browser error"))
  t.after(() => assert.deepEqual(errors, []))
  return { page, space, user, service, manage, issue, origin, listen }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
async function submit(page, token) {
  // Avoid Playwright including the input value in a failed action's call log.
  try {
    await field(page).fill(token)
  } catch {
    throw new Error("Cannot fill credential field")
  }
  await field(page).press("Enter")
}
async function signedOut(page) {
  await heading(page, "Sign in")
  assert.ok(!(await field(page).inputValue()))
  assert.equal(await page.getByRole("navigation").count(), 0)
  assert.ok(!(await page.locator("body").innerText()).includes(name))
}
async function checkBrowserState(page) {
  const state = await page.evaluate(async () => ({
    cookies: document.cookie.length, local: localStorage.length, session: sessionStorage.length,
    databases: (await indexedDB.databases()).length, caches: (await caches.keys()).length,
    overflow: document.documentElement.scrollWidth > innerWidth,
  }))
  assert.deepEqual(state, { cookies: 0, local: 0, session: 0, databases: 0, caches: 0, overflow: false })
}

test("development proxy, personal sign-in, expiry and history", async t => {
  const { page, issue, service, space, user, manage } = await setup(t, false)
  await page.goto("/admin/")
  await signedOut(page)
  await page.keyboard.press("Tab")
  assert.ok(await field(page).evaluate(input => input.matches(":focus-visible")))
  await submit(page, "Bearer invalid")
  await page.getByText(/Paste only the token from/).waitFor()
  await submit(page, "invalid")
  await page.getByText(/Invalid or expired/).waitFor()
  await signedOut(page)
  await submit(page, issue(service).token)
  await page.getByText(/Service credentials cannot/).waitFor()
  await signedOut(page)

  const editor = issue(user, 31_536_000)
  await submit(page, editor.token)
  await heading(page, "Dashboard")
  await page.getByText(space, { exact: true }).waitFor()
  await page.getByText(name, { exact: true }).waitFor()
  await checkBrowserState(page)
  await page.getByText("View my identity").click()
  await heading(page, "My identity")
  await page.getByText(user).waitFor()
  await page.goBack()
  await heading(page, "Dashboard")
  await page.goForward()
  await heading(page, "My identity")
  await page.getByText("Sign out").click()
  await signedOut(page)
  await page.goBack()
  await signedOut(page)
  await checkBrowserState(page)

  await submit(page, editor.token)
  await heading(page, "Dashboard")
  await page.reload()
  await signedOut(page)
  await submit(page, editor.token)
  await heading(page, "Dashboard")
  await page.goto("/v1/health")
  await page.goBack({ waitUntil: "commit" })
  await signedOut(page)

  const short = issue(user, 2)
  await submit(page, short.token)
  await heading(page, "Dashboard")
  await page.getByText(/session expired/).waitFor()
  await signedOut(page)
  await delay(Math.max(0, short.expires_ms - Date.now()) + 20)
  await submit(page, short.token)
  await page.getByText(/Invalid or expired/).waitFor()
  await signedOut(page)

  await submit(page, editor.token)
  await page.getByText("View my identity").click()
  manage("revoke", "--credential", editor.credential_id)
  await page.getByText("Refresh identity").click()
  await page.getByText(/Invalid or expired/).waitFor()
  await signedOut(page)

  await page.context().setOffline(true)
  await submit(page, "offline")
  await page.getByText(/Check the API connection/).waitFor()
  await page.context().setOffline(false)
  await signedOut(page)
  for (let i = 0; i < 9; i++) {
    if ((await page.request.get(me)).status() === 429) break
  }
  await submit(page, issue().token)
  await page.getByText(/Too many attempts/).waitFor()
  await signedOut(page)
})

test("static deep links, narrow layout, API isolation and logout during refresh", async t => {
  const { page, issue, user, origin, listen } = await setup(t, true)
  const response = await page.goto("/admin/identity")
  assert.equal(response.status(), 200)
  await signedOut(page)
  await checkBrowserState(page)
  const assets = await page.locator("script[src], link[href], img").evaluateAll(
    nodes => nodes.map(node => node.src || node.href))
  assert.ok(assets.length >= 4)
  for (const url of assets) {
    assert.ok(url.startsWith(origin + "/admin/"))
    const asset = await fetch(url)
    assert.equal(asset.status, 200)
    assert.doesNotMatch(asset.headers.get("content-type"), /html/)
  }
  for (const [url, status] of [[origin + me, 401], [origin + "/v1/missing", 404],
    ["http://" + listen + "/admin/", 404]]) {
    const api = await fetch(url, { headers: { Accept: "text/html" } })
    assert.equal(api.status, status)
    assert.match(api.headers.get("content-type"), /application\/json/)
    assert.equal(api.headers.get("cache-control"), "no-store")
  }
  await submit(page, issue(user, 60, "identity").token)
  await heading(page, "My identity")
  await page.getByText("identity", { exact: true }).waitFor()
  await checkBrowserState(page)
  await page.getByText("Refresh identity").click()
  await page.getByText("Identity refreshed.").waitFor()
  await page.getByRole("link", { name: "Dashboard" }).click()
  await heading(page, "Dashboard")
  await checkBrowserState(page)
  await page.getByRole("link", { name: "My identity", exact: true }).click()
  const hold = Promise.withResolvers()
  const started = Promise.withResolvers()
  await page.route(me, async route => {
    const reply = await route.fetch()
    started.resolve()
    await hold.promise
    await route.fulfill({ response: reply })
  })
  await page.getByText("Refresh identity").click()
  await Promise.race([started.promise, delay(5000, null, { ref: false }).then(() => assert.fail("Refresh timed out"))])
  await page.getByText("Refreshing…").waitFor()
  await page.getByText("Sign out").click()
  hold.resolve()
  await page.unrouteAll({ behavior: "wait" })
  await signedOut(page)
  await page.goBack()
  await signedOut(page)
})
