import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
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
  function issue(principal = user, ttl = 300, scope = "manage", target = space) {
    const data = JSON.parse(cli("identity", "issue", "--space", target, "--principal", principal, "--scope", scope, "--ttl", String(ttl)))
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
  return { page, space, user, service, manage, issue, origin, listen, cli, db: env.SANGUINE_DB_PATH }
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
    assert.equal(api.headers.get("cache-control"), "private, no-store")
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

const button = (page, name) => page.getByRole("button", { name, exact: true })
const select = (page, name) => page.getByRole("combobox", { name, exact: true })
const policy = "/v1/manage/policy/"
const scopePicker = page => select(page, "Whole Space or administered subtree")
const inherited = (page, action) => page.getByRole("list", { name: "Inherited" }).getByText(action, { exact: true })
const updated = page => page.getByText("Access updated.", { exact: true }).waitFor()

async function grant(page, label, action) {
  await select(page, "Recipient").selectOption({ label })
  await select(page, "Permission").selectOption({ label: action })
  await button(page, "Grant access").click()
  await updated(page)
}

async function confirmRemoval(page, name) {
  await button(page, name).click()
  await button(page, "Confirm removal").click()
  await updated(page)
}

function accessFixture({ db, space, user, manage }) {
  manage("first-admin", "--principal", user)
  const delegate = manage("provision", "--kind", "user", "--name", "Dana")
  const editor = manage("provision", "--kind", "user", "--name", "Remy")
  const store = new DatabaseSync(db)
  try {
    const { root_id } = store.prepare("SELECT root_id FROM spaces WHERE id=?").get(space)
    store.exec("BEGIN")
    for (const [id, parent] of [["news", root_id], ["story", "news"]]) {
      store.prepare(`INSERT INTO entries(space_id,id,parent_id,position,slug,locale,type_key,version,draft_id)
        VALUES(?,?,?,0,?,'en','article',1,?)`).run(space, id, parent, id, id)
      store.prepare(`INSERT INTO revisions (space_id,entry_id,id,type_key,slug,author_id,created_ms,schema_version,content)
        VALUES(?,?,?,'article',?,?,0,1,'{}')`).run(space, id, id, id, editor)
    }
    store.prepare("INSERT INTO asset_folders VALUES(?,?,NULL)").run(space, "photos")
    store.exec("COMMIT")
  } finally {
    store.close()
  }
  return { delegate, editor }
}

test("last admin, group grants, inherited access, removals and switching Spaces", async t => {
  const fixture = await setup(t, false)
  const { page, space, cli, issue } = fixture
  const { editor } = accessFixture(fixture)
  const other = cli("identity", "create-space", "--locale", "en")
  const twin = cli("identity", "provision", "--space", other, "--kind", "user", "--name", name)
  cli("identity", "first-admin", "--space", other, "--principal", twin)
  const group = "Staff <news>"
  await page.goto("/admin/access")
  await submit(page, issue().token)
  await heading(page, "Grants")
  await button(page, "Revoke").click()
  await heading(page, "Confirm removal")
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel")
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  await button(page, "Revoke").click()
  await button(page, "Confirm removal").click()
  await page.getByText(/last administrator cannot/).waitFor()
  await heading(page, "Grants")

  await scopePicker(page).selectOption({ label: "Entry news" })
  await page.getByText("No grants at this scope.").waitFor()
  await page.getByLabel("Group name").fill(group)
  await button(page, "Create group").click()
  await heading(page, group)
  await select(page, "New member").selectOption(editor)
  await button(page, "Add member").click()
  await button(page, "Remove member").waitFor()
  await grant(page, "Group · " + group, "Edit own")
  await checkBrowserState(page)
  await scopePicker(page).selectOption({ label: "Entry story" })
  await page.getByText("No groups at this scope.").waitFor()
  await select(page, "Inspect permissions for").selectOption(editor)
  await inherited(page, "Edit own").waitFor()
  await page.getByText("Can edit this Entry.", { exact: true }).waitFor()
  await scopePicker(page).selectOption({ label: "Entry news" })
  await heading(page, group)
  await confirmRemoval(page, "Revoke")
  await confirmRemoval(page, "Remove member")
  await confirmRemoval(page, "Delete group")
  await page.getByText("No groups at this scope.").waitFor()
  await scopePicker(page).selectOption({ label: "Folder photos" })
  await inherited(page, "Manage media").waitFor()
  await grant(page, "Remy · user · " + editor, "Manage media")
  await page.getByLabel("Group name").fill("Unsaved")

  const hold = Promise.withResolvers()
  await page.route(policy + "directory", async route => {
    const reply = await route.fetch()
    await hold.promise
    await route.fulfill({ response: reply })
  }, { times: 1 })
  const pending = page.waitForRequest(policy + "directory")
  await button(page, "Refresh access").click()
  await pending
  await button(page, "Switch Space").click()
  await signedOut(page)
  await page.getByText(/Space you want to open/).waitFor()
  await submit(page, issue(twin, 300, "manage", other).token)
  await heading(page, "Dashboard")
  await page.getByText(other, { exact: true }).waitFor()
  await page.getByRole("link", { name: "Access", exact: true }).click()
  await heading(page, "Grants")
  hold.resolve()
  await page.unrouteAll({ behavior: "wait" })
  assert.equal(await page.getByLabel("Group name").inputValue(), "")
  for (const text of [space, editor, "Remy", "Folder photos", "Entry news"]) {
    assert.ok(!(await page.locator("body").textContent()).includes(text))
  }
  await checkBrowserState(page)
})

test("narrow delegated administration, denied escalation and revocation in an open tab", async t => {
  const fixture = await setup(t, true)
  const { page, issue, manage, origin, user } = fixture
  const { delegate, editor } = accessFixture(fixture)
  const owner = issue()
  const personal = issue(delegate)
  for (const foreign of ["null", "https://example.invalid", "http://127.0.0.1:1"]) {
    const response = await fetch(origin + policy + "targets", {
      method: "POST", headers: { Origin: foreign, "Content-Type": "application/json" }, body: "{}",
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, "origin_denied")
  }
  await page.goto("/admin/")
  await submit(page, owner.token)
  await page.getByText("View access").click()
  await scopePicker(page).selectOption({ label: "Entry news" })
  await page.getByText("No grants at this scope.").waitFor()
  const dana = "Dana · user · " + delegate
  await grant(page, dana, "Administer")
  await grant(page, dana, "Review")
  await checkBrowserState(page)
  await button(page, "Sign out").click()
  await submit(page, personal.token)
  await page.getByText("View access").click()
  await page.getByText(/No effective permissions/).waitFor()
  assert.equal(await page.getByLabel("Group name").count(), 0)
  assert.deepEqual(await scopePicker(page).locator("option").allTextContents(), ["Whole Space", "Entry news", "Entry story"])
  await scopePicker(page).selectOption({ label: "Entry story" })
  await inherited(page, "Review").waitFor()
  assert.equal(await select(page, "Permission").getByText("Publish").count(), 0)
  assert.equal(await select(page, "Recipient").getByText(dana).count(), 0)
  await grant(page, "Remy · user · " + editor, "Review")
  await checkBrowserState(page)

  // Send disallowed and concurrent changes directly to the same API behind the browser.
  const scope = { kind: "entry", id: "news" }
  async function post(token, route, body, status) {
    const response = await fetch(origin + policy + route, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ scope, ...body }),
    })
    assert.equal(response.status, status)
    return response.json()
  }
  const { version } = await post(owner.token, "directory", { limit: 1, offset: 0 }, 200)
  const admin = { subject: "principal", id: delegate, action: "admin" }
  for (const value of [admin, { ...admin, id: editor, action: "publish" }]) {
    await post(personal.token, "grants", { version, value, add: true }, 403)
  }
  const change = await post(owner.token, "groups", { version, value: "Writers", add: true }, 200)
  await page.getByLabel("Group name").fill("Stale")
  await button(page, "Create group").click()
  await page.getByText(/Access changed/).waitFor()
  await page.getByLabel("Group name").fill("Denied")
  await post(owner.token, "grants", { version: change.version, value: admin, add: false }, 200)
  await button(page, "Create group").click()
  await page.getByText(/Permission denied/).waitFor()
  await page.getByText(/check your own access/).waitFor()
  assert.equal(await page.getByLabel("Group name").count(), 0)
  assert.ok(!(await page.locator("body").textContent()).includes(editor))
  await page.getByText("Check a known Entry or folder ID").click()
  await page.getByLabel("Target ID").fill("news")
  await button(page, "Check access").click()
  await page.getByText("Review", { exact: true }).waitFor()
  manage("revoke", "--credential", personal.credential_id)
  await button(page, "Refresh access").click()
  await signedOut(page)
  await submit(page, issue(user, 60, "identity").token)
  await heading(page, "Manage credential required")
  await checkBrowserState(page)
})

test("access reads every page and clears private results on a failed refresh", async t => {
  const { db, space, user, manage, page, issue } = await setup(t, true)
  manage("first-admin", "--principal", user)
  const store = new DatabaseSync(db)
  try {
    const principal = store.prepare("INSERT INTO principals(space_id,id,kind,name) VALUES(?,?,'user',?)")
    const folder = store.prepare("INSERT INTO asset_folders VALUES(?,?,NULL)")
    store.exec("BEGIN")
    for (let i = 0; i <= 100; i++) {
      const id = "person-" + String(i).padStart(3, "0")
      principal.run(space, id, id)
      folder.run(space, "folder-" + id)
    }
    store.exec("COMMIT")
  } finally {
    store.close()
  }
  await page.goto("/admin/access")
  await submit(page, issue().token)
  const inspect = select(page, "Inspect permissions for")
  await inspect.waitFor()
  assert.equal(await inspect.locator("option").count(), 103)
  await scopePicker(page).selectOption({ label: "Folder folder-person-100" })
  await inherited(page, "Manage media").waitFor()
  await inspect.selectOption("person-100")
  await page.getByText(/No effective permissions/).waitFor()
  await page.context().setOffline(true)
  await button(page, "Refresh access").click()
  await page.getByText(/Connection interrupted/).waitFor()
  assert.ok(!(await page.locator("body").textContent()).includes("person-100"))
  await page.context().setOffline(false)
  await button(page, "Refresh access").click()
  await page.getByText("Access refreshed.").waitFor()
  assert.equal(await inspect.inputValue(), "person-100")
})
