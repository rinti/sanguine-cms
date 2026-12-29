import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { chromium } from "playwright"
import { createServer, preview } from "vite"

const binary = resolve(process.env.SANGUINE_BINARY ?? "../sanguine")
const host = "127.0.0.1"

async function setup(t, { production = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-entries-admin-"))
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

  const editorA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", "Remy Editor")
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

  const entryRequests = []
  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => {
    const url = request.url()
    diagnostics.push(url)
    if (url.includes("/v1/manage/entries")) {
      entryRequests.push({ method: request.method(), url })
    }
  })

  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => assert.deepEqual(errors, []))

  function markPublished(spaceId, entryId, publishedPath) {
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare(
        "UPDATE entries SET published_id = draft_id, published_path = ? WHERE space_id = ? AND id = ?",
      ).run(publishedPath, spaceId, entryId)
    } finally {
      db.close()
    }
  }

  return {
    page,
    origin,
    cli,
    dbPath,
    spaceA,
    spaceB,
    adminA,
    editorA,
    viewerA,
    adminB,
    issue,
    markPublished,
    entryRequests,
  }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })
const childOpen = (page, text) => page.getByRole("list", { name: "Child entries" }).locator(".entries-child-open", { hasText: text })

async function signIn(page, token) {
  try {
    await field(page).fill(token)
  } catch {
    throw new Error("Cannot fill credential field")
  }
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

function articleContent(title, author = "Alice Admin") {
  return {
    title,
    reading_minutes: 4,
    featured: false,
    category: "news",
    author: { name: author },
  }
}

async function createSection(origin, token, parentId, slug, title) {
  const res = await apiJson(origin, token, "entries", {
    method: "POST",
    body: {
      ...(parentId ? { parent_id: parentId } : {}),
      type_key: "index",
      slug,
      title,
      content: { title },
    },
  })
  assert.equal(res.status, 201, JSON.stringify(res.data))
  return res.data
}

async function createArticle(origin, token, parentId, slug, title) {
  const res = await apiJson(origin, token, "entries", {
    method: "POST",
    body: {
      ...(parentId ? { parent_id: parentId } : {}),
      type_key: "article",
      slug,
      title,
      content: articleContent(title),
    },
  })
  assert.equal(res.status, 201, JSON.stringify(res.data))
  return res.data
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

test("desktop explorer: empty root, create, status badges, lazy expansion, keyboard nav, reorder, conflict retaining selection, archive, reload and XSS safety", async t => {
  const { page, origin, spaceA, adminA, issue, markPublished, entryRequests } = await setup(t, { production: false })
  const credA = issue(spaceA, adminA)

  // 1. Empty Space root -> create first entry via UI dialog.
  await page.goto("/admin/")
  await signIn(page, credA.token)
  await heading(page, "Dashboard")

  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Content" }).click()
  await heading(page, "Content")
  await page.getByRole("heading", { name: "No entries yet", exact: true }).waitFor()
  await checkBrowserState(page, [credA.token])

  await button(page, "Create first entry").click()
  await page.waitForURL(/\/admin\/entries\/new$/)
  await heading(page, "New entry")
  await page.getByLabel("Content type").selectOption("index")
  await page.getByLabel("Entry title").fill("Guides")
  assert.equal(await page.getByLabel("Slug").inputValue(), "guides")
  await button(page, "Create entry").click()
  await page.getByText("Created “Guides”.").waitFor()
  await page.waitForURL(/\/admin\/entries\/[^/]+\/edit$/)
  await page.getByRole("navigation", { name: "Entry breadcrumb" }).getByRole("link", { name: "Space root", exact: true }).click()
  await page.waitForURL(/\/admin\/entries$/)

  // Verify Guides appears in tree and child listing with Draft badge.
  const childList = page.getByRole("list", { name: "Child entries" })
  await childOpen(page, "Guides").waitFor()
  assert.ok(await childList.getByText("Draft", { exact: true }).isVisible())

  // 2. Seed additional entries via API: News section, nested children under Guides and News,
  //    a Live entry, a Live + Draft entry, an XSS-titled entry, and an Archived entry.
  const rootPage = await apiJson(origin, credA.token, "entries")
  assert.equal(rootPage.status, 200)
  const rootId = rootPage.data.parent_id
  const guides = rootPage.data.items.find(i => i.slug === "guides")
  assert.ok(guides)

  const news = await createSection(origin, credA.token, rootId, "news", "News")
  const liveArticle = await createArticle(origin, credA.token, guides.id, "live-doc", "Live Doc")
  markPublished(spaceA, liveArticle.id, "/guides/live-doc")

  const liveDraftArticle = await createArticle(origin, credA.token, guides.id, "evolving-doc", "Evolving Doc")
  markPublished(spaceA, liveDraftArticle.id, "/guides/evolving-doc")
  const bumpedDraft = await apiJson(origin, credA.token, `entries/${liveDraftArticle.id}/draft`, {
    method: "PUT",
    body: {
      expected_version: liveDraftArticle.version,
      title: "Evolving Doc",
      content: articleContent("Evolving Doc Updated"),
    },
  })
  assert.equal(bumpedDraft.status, 200)

  const xssTitle = "<img src=x onerror=\"window.__xss='entry-title'\">"
  const xssArticle = await createArticle(origin, credA.token, guides.id, "xss-safe", xssTitle)
  const newsChild = await createArticle(origin, credA.token, news.id, "release-1", "Release One")

  const archivedDraft = await createArticle(origin, credA.token, guides.id, "old-note", "Old Note")
  const archRes = await apiJson(origin, credA.token, `entries/${archivedDraft.id}/archive`, {
    method: "POST",
    body: { expected_version: archivedDraft.version },
  })
  assert.equal(archRes.status, 200)

  // 3. Refresh at Space root and verify LAZY expansion: neither Guides nor News children are fetched yet!
  entryRequests.length = 0
  await button(page, "Refresh").click()
  await childOpen(page, "News").waitFor()

  const fetchedBeforeExpand = entryRequests
    .filter(r => r.method === "GET" && r.url.includes("parent_id="))
    .map(r => r.url)
  assert.deepEqual(fetchedBeforeExpand, [], "child branches must not be fetched before expansion")

  // 4. Keyboard navigation in tree: focus Space root -> ArrowDown to Guides -> ArrowRight to lazily expand Guides!
  const tree = page.getByRole("tree", { name: "Entry tree" })
  const rootItem = tree.getByRole("treeitem", { name: /Space root/ })
  await rootItem.focus()
  assert.ok(await rootItem.evaluate(el => el.matches(":focus-visible") || document.activeElement === el))
  await page.keyboard.press("ArrowDown")
  const guidesTreeItem = tree.getByRole("treeitem", { name: /Guides/ })
  assert.ok(await guidesTreeItem.evaluate(el => document.activeElement === el))
  await page.keyboard.press("ArrowRight")

  // Guides branch lazily loads and displays its children, while News remains unfetched!
  await tree.getByRole("treeitem", { name: /Live Doc/ }).waitFor()
  const fetchedAfterGuidesExpand = entryRequests
    .filter(r => r.method === "GET" && r.url.includes("parent_id="))
    .map(r => r.url)
  assert.ok(fetchedAfterGuidesExpand.some(u => u.includes(guides.id)), "Guides branch should be fetched on expand")
  assert.ok(!fetchedAfterGuidesExpand.some(u => u.includes(news.id)), "News sibling branch must stay lazy/unfetched")

  // Press Enter on Guides treeitem to open Guides in the right pane!
  await page.keyboard.press("Enter")
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await page.getByRole("heading", { name: "Guides", exact: true }).waitFor()

  // Verify explicit status badges: Live, Live + Draft, Draft (XSS title), and Archived when Show archived is toggled!
  await childList.getByText("Live", { exact: true }).waitFor()
  await childList.getByText("Live + Draft", { exact: true }).waitFor()
  await childList.getByText("Draft", { exact: true }).waitFor()
  await childList.getByText(xssTitle, { exact: true }).waitFor()
  assert.equal(await childList.getByText("Old Note", { exact: true }).count(), 0)

  // Verify zero XSS execution!
  const xssCheck = await page.evaluate(() => ({
    executed: window.__xss ?? null,
    injected: document.querySelectorAll("img[src='x']").length,
  }))
  assert.deepEqual(xssCheck, { executed: null, injected: 0 })

  // Toggle Show archived -> Archived badge appears!
  await page.getByLabel("Show archived").check()
  await childList.getByText("Old Note", { exact: true }).waitFor()
  await childList.getByText("Archived", { exact: true }).waitFor()
  await page.getByLabel("Show archived").uncheck()
  await page.waitForFunction(() => !document.body.innerText.includes("Old Note"))

  // 5. Keyboard navigation in child listing: ArrowDown between child rows, Enter opens selected row!
  const firstChildBtn = childOpen(page, "Live Doc")
  await firstChildBtn.focus()
  await page.keyboard.press("ArrowDown")
  const secondChildBtn = childOpen(page, "Evolving Doc")
  assert.ok(await secondChildBtn.evaluate(el => document.activeElement === el))
  await page.keyboard.press("Enter")
  await page.waitForURL(new RegExp(`/admin/entries/${liveDraftArticle.id}$`))

  // Clickable breadcrumbs back to Guides and Space root!
  const breadcrumb = page.getByRole("navigation", { name: "Entry breadcrumb" })
  await breadcrumb.getByRole("button", { name: "Guides", exact: true }).click()
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await breadcrumb.getByRole("button", { name: "Space root", exact: true }).click()
  await page.waitForURL(/\/admin\/entries$/)

  // 6. Sibling reorder at Space root: Guides (0), News (1) -> Move News up -> News (0), Guides (1) + reload persistence!
  await childList.getByRole("button", { name: "Move News up", exact: true }).click()
  await page.getByText("Reordered “News”.").waitFor()

  const titlesAfterReorder = await childList.locator(".entries-child-title").allInnerTexts()
  assert.deepEqual(titlesAfterReorder, ["News", "Guides"])

  // Verify reload persistence!
  await page.reload()
  await signIn(page, credA.token)
  await page.waitForURL(/\/admin\/entries$/)
  await childOpen(page, "News").waitFor()
  const titlesAfterReload = await childList.locator(".entries-child-title").allInnerTexts()
  assert.deepEqual(titlesAfterReload, ["News", "Guides"])

  // 7. Stale-version 409 conflict retains selection and surfaces actionable Refresh latest state prompt!
  await childOpen(page, "Guides").click()
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await childOpen(page, "/xss-safe").waitFor()

  // Open xssArticle so it is selected, then bump its version out-of-band via API!
  await childOpen(page, "/xss-safe").click()
  await page.waitForURL(new RegExp(`/admin/entries/${xssArticle.id}$`))
  await page.getByText("Version 1", { exact: true }).waitFor()

  const bumpXss = await apiJson(origin, credA.token, `entries/${xssArticle.id}/draft`, {
    method: "PUT",
    body: {
      expected_version: 1,
      title: xssTitle,
      content: articleContent("Updated externally"),
    },
  })
  assert.equal(bumpXss.status, 200)
  assert.equal(bumpXss.data.version, 2)

  // Attempt Archive on stale version 1 -> 409 conflict MUST retain selection on xssArticle!
  await page.locator(".entries-active-actions").getByRole("button", { name: "Archive", exact: true }).click()
  const archDialog = page.getByRole("dialog", { name: "Archive entry" })
  await archDialog.waitFor()
  await archDialog.getByRole("button", { name: "Confirm archive", exact: true }).click()

  const conflictAlert = page.locator(".entries-alert")
  await conflictAlert.getByText(/Version conflict/).waitFor()
  assert.ok(page.url().endsWith(`/admin/entries/${xssArticle.id}`), "selection URL must be retained after 409 conflict")
  await page.getByText("Version 1", { exact: true }).waitFor()

  // Click Refresh latest state -> updates to Version 2 while retaining selection!
  await conflictAlert.getByRole("button", { name: "Refresh latest state", exact: true }).click()
  await page.getByText("Version 2", { exact: true }).waitFor()
  assert.ok(page.url().endsWith(`/admin/entries/${xssArticle.id}`))

  // 8. Archive confirmation dialog: Escape cancels without archiving and returns focus; Confirm archive succeeds + persists!
  const archiveBtn = page.locator(".entries-active-actions").getByRole("button", { name: "Archive", exact: true })
  await archiveBtn.click()
  await archDialog.waitFor()
  await page.keyboard.press("Escape")
  await archDialog.waitFor({ state: "hidden" })
  assert.ok(await archiveBtn.evaluate(el => document.activeElement === el), "focus must return to Archive trigger on cancel")

  await archiveBtn.click()
  await archDialog.waitFor()
  await archDialog.getByRole("button", { name: "Confirm archive", exact: true }).click()
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await page.waitForFunction(() => !document.body.innerText.includes("/xss-safe"))

  // Confirm archival persisted after reload.
  await page.reload()
  await signIn(page, credA.token)
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await childOpen(page, "Live Doc").waitFor()
  assert.equal(await childList.getByText("/xss-safe").count(), 0)
  assert.ok(newsChild.id)
  await checkBrowserState(page, [credA.token])
})

test("permissions, filtered unauthorized siblings, permitted vs prohibited move, deep links, identity scope, and complete state wipe on Space switch / expiry", async t => {
  const {
    page, origin, cli, spaceA, spaceB, adminA, editorA, viewerA, adminB, issue,
  } = await setup(t, { production: false })

  const credAdminA = issue(spaceA, adminA)
  const credEditorA = issue(spaceA, editorA)
  const credViewerA = issue(spaceA, viewerA)
  const credIdentityA = issue(spaceA, adminA, 300, "identity")
  const credAdminB = issue(spaceB, adminB)

  const rootA = (await apiJson(origin, credAdminA.token, "entries")).data.parent_id
  const rootB = (await apiJson(origin, credAdminB.token, "entries")).data.parent_id

  // Seed Space A:
  //   - SourceSection (editor has view_draft + move + create)
  //       - MovableDoc (inherits view_draft + move)
  //   - AllowedDest (editor has view_draft + move + create)
  //   - ReadOnlyDest (editor has view_draft ONLY -> prohibited move target!)
  //   - SecretSection (editor has NO access -> filtered unauthorized sibling!)
  const sourceSec = await createSection(origin, credAdminA.token, rootA, "source-sec", "Source Section")
  const movableDoc = await createArticle(origin, credAdminA.token, sourceSec.id, "movable-doc", "Movable Doc")
  const allowedDest = await createSection(origin, credAdminA.token, rootA, "allowed-dest", "Allowed Dest")
  const readOnlyDest = await createSection(origin, credAdminA.token, rootA, "readonly-dest", "Read Only Dest")
  const secretSec = await createSection(origin, credAdminA.token, rootA, "secret-sec", "Secret Section")

  // Seed Space B with one distinct entry to verify zero cross-Space leakage.
  const spaceBEntry = await createArticle(origin, credAdminB.token, rootB, "beta-only", "Beta Only Entry")

  // Grant granular permissions to Editor A (NO Space root grant!).
  for (const action of ["view_draft", "move", "create"]) {
    await grantAction(origin, credAdminA.token, { kind: "entry", id: sourceSec.id }, editorA, action)
    await grantAction(origin, credAdminA.token, { kind: "entry", id: allowedDest.id }, editorA, action)
  }
  await grantAction(origin, credAdminA.token, { kind: "entry", id: readOnlyDest.id }, editorA, "view_draft")

  // 1. Identity-scoped credential cannot access /admin/entries and does not see Content nav link.
  await page.goto("/admin/entries")
  await signIn(page, credIdentityA.token)
  await heading(page, "Content")
  await page.getByRole("heading", { name: "Manage credential required", exact: true }).waitFor()
  assert.equal(await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Content" }).count(), 0)
  await button(page, "Sign out").click()
  await heading(page, "Sign in")

  // 2. Viewer with NO accessible entries sees empty / no-access state without create/move/archive controls.
  await page.goto("/admin/entries")
  await signIn(page, credViewerA.token)
  await page.getByRole("heading", { name: "No accessible entries", exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: /New entry|Create first entry/ }).count(), 0)
  await button(page, "Sign out").click()
  await heading(page, "Sign in")

  // 3. Editor A: filtered unauthorized sibling (Secret Section hidden!), deep link to MovableDoc,
  //    permitted vs prohibited move (Read Only Dest disabled; Allowed Dest enabled; server 403 enforcement).
  await page.goto(`/admin/entries/${movableDoc.id}`)
  await signIn(page, credEditorA.token)
  await page.waitForURL(new RegExp(`/admin/entries/${movableDoc.id}$`))
  await page.getByRole("heading", { name: "Movable Doc", exact: true }).waitFor()

  // Tree displays permitted root siblings and hides Secret Section!
  const tree = page.getByRole("tree", { name: "Entry tree" })
  await tree.getByRole("treeitem", { name: /Source Section/ }).waitFor()
  await tree.getByRole("treeitem", { name: /Allowed Dest/ }).waitFor()
  await tree.getByRole("treeitem", { name: /Read Only Dest/ }).waitFor()
  assert.equal(await tree.getByRole("treeitem", { name: /Secret Section/ }).count(), 0, "unauthorized sibling must be filtered out")

  // Delete/Archive is hidden because Editor A lacks delete permission!
  assert.equal(await page.locator(".entries-active-actions").getByRole("button", { name: "Archive", exact: true }).count(), 0)

  // Open Move dialog on Movable Doc: verify Allowed Dest is enabled, Read Only Dest is disabled ("Not permitted"),
  // and Source Section is disabled ("Current parent").
  await page.locator(".entries-active-actions").getByRole("button", { name: "Move", exact: true }).click()
  const moveDialog = page.getByRole("dialog", { name: "Move entry" })
  await moveDialog.waitFor()

  const allowedRadio = moveDialog.getByRole("radio", { name: /Allowed Dest/ })
  const readOnlyRadio = moveDialog.getByRole("radio", { name: /Read Only Dest/ })
  const currentParentRadio = moveDialog.getByRole("radio", { name: /Source Section/ })
  const selfRadio = moveDialog.getByRole("radio", { name: /Movable Doc/ })

  await allowedRadio.waitFor()
  assert.equal(await allowedRadio.isDisabled(), false, "permitted destination must be selectable")
  assert.equal(await readOnlyRadio.isDisabled(), true, "prohibited destination must be disabled")
  assert.equal(await currentParentRadio.isDisabled(), true, "current parent must be disabled")
  assert.equal(await selfRadio.isDisabled(), true, "self/descendant must be disabled")
  await moveDialog.getByText("Not permitted", { exact: true }).waitFor()

  // Server-side enforcement test: revoke create on Allowed Dest mid-flight before confirming move!
  await grantAction(origin, credAdminA.token, { kind: "entry", id: allowedDest.id }, editorA, "create", false)
  await allowedRadio.check()
  await moveDialog.getByRole("button", { name: "Confirm move", exact: true }).click()

  // Server rejects with 403 Forbidden; UI retains selection on Movable Doc and shows refresh prompt!
  await page.locator(".entries-alert").getByText(/Permission denied/).waitFor()
  assert.ok(page.url().endsWith(`/admin/entries/${movableDoc.id}`), "selection must be retained after 403 move denial")

  // Re-grant create on Allowed Dest, refresh, and perform the permitted move!
  await grantAction(origin, credAdminA.token, { kind: "entry", id: allowedDest.id }, editorA, "create", true)
  await page.locator(".entries-alert").getByRole("button", { name: "Refresh latest state", exact: true }).click()
  await page.getByRole("heading", { name: "Movable Doc", exact: true }).waitFor()

  await page.locator(".entries-active-actions").getByRole("button", { name: "Move", exact: true }).click()
  await moveDialog.waitFor()
  await moveDialog.getByRole("radio", { name: /Allowed Dest/ }).check()
  await moveDialog.getByRole("button", { name: "Confirm move", exact: true }).click()
  await page.getByText("Moved “Movable Doc”.").waitFor()

  // Breadcrumb updates immediately to Allowed Dest and persists across reload!
  const breadcrumb = page.getByRole("navigation", { name: "Entry breadcrumb" })
  await breadcrumb.getByRole("button", { name: "Allowed Dest", exact: true }).waitFor()

  await page.reload()
  await signIn(page, credEditorA.token)
  await page.waitForURL(new RegExp(`/admin/entries/${movableDoc.id}$`))
  await breadcrumb.getByRole("button", { name: "Allowed Dest", exact: true }).waitFor()

  // Unauthorized / cross-Space deep link returns clean Entry unavailable state without leaking existence.
  await page.goto(`/admin/entries/${secretSec.id}`)
  await signIn(page, credEditorA.token)
  await page.getByRole("heading", { name: "Entry unavailable", exact: true }).waitFor()
  assert.ok(!(await page.locator("body").innerText()).includes("Secret Section"))

  // 4. Complete state wipe on Space switch (Space A deep link -> Switch Space -> Space B).
  await page.goto(`/admin/entries/${movableDoc.id}`)
  await signIn(page, credAdminA.token)
  await page.getByRole("heading", { name: "Movable Doc", exact: true }).waitFor()
  await breadcrumb.getByRole("button", { name: "Allowed Dest", exact: true }).waitFor()

  await button(page, "Switch Space").click()
  await heading(page, "Sign in")
  await page.getByText("Enter the personal credential for the Space you want to open.").waitFor()
  assert.ok(!page.url().includes(movableDoc.id), "Space A Entry ID must be cleared from URL on Switch Space")
  assert.ok(!(await page.locator("body").innerText()).includes("Movable Doc"))
  assert.ok(!(await page.locator("body").innerText()).includes("Allowed Dest"))

  await signIn(page, credAdminB.token)
  await heading(page, "Dashboard")
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Content" }).click()
  await heading(page, "Content")
  await childOpen(page, "Beta Only Entry").waitFor()
  const spaceBText = await page.locator("body").innerText()
  assert.ok(!spaceBText.includes("Movable Doc"))
  assert.ok(!spaceBText.includes("Allowed Dest"))
  assert.ok(!spaceBText.includes("Source Section"))
  assert.ok(spaceBEntry.id)

  // 5. Session revocation (401) while on /admin/entries/:id scrubs Entry ID from URL and wipes state!
  await childOpen(page, "Beta Only Entry").click()
  await page.waitForURL(new RegExp(`/admin/entries/${spaceBEntry.id}$`))
  await page.getByRole("heading", { name: "Beta Only Entry", exact: true }).waitFor()
  await page.getByRole("heading", { name: "No child entries yet", exact: true }).waitFor()
  cli("identity", "revoke", "--space", spaceB, "--credential", credAdminB.credential_id)
  await button(page, "Refresh").click()
  await heading(page, "Sign in")
  assert.ok(!page.url().includes(spaceBEntry.id), "Space B Entry ID must be scrubbed from URL on 401 revocation")
  assert.ok(new URL(page.url()).pathname.endsWith("/admin/entries"))

  // 6. Session timer expiry while on /admin/entries/:id also scrubs Entry ID from URL and wipes cached state!
  const shortB = issue(spaceB, adminB, 2)
  await page.goto(`/admin/entries/${spaceBEntry.id}`)
  await signIn(page, shortB.token)
  await page.getByRole("heading", { name: "Beta Only Entry", exact: true }).waitFor()
  await page.getByText(/session expired/).waitFor({ timeout: 6000 })
  await heading(page, "Sign in")
  assert.ok(!page.url().includes(spaceBEntry.id), "Space B Entry ID must be scrubbed from URL on session expiry")
  assert.ok(!(await page.locator("body").innerText()).includes("Beta Only Entry"))
  await checkBrowserState(page, [credAdminA.token, credEditorA.token, credAdminB.token, shortB.token])
})

test("360px phone production preview layout: deep link, tree, child listing, dialogs and zero horizontal overflow", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: true })
  const credA = issue(spaceA, adminA)

  const rootA = (await apiJson(origin, credA.token, "entries")).data.parent_id
  const docs = await createSection(origin, credA.token, rootA, "docs", "Documentation")
  const intro = await createArticle(origin, credA.token, docs.id, "welcome-guide", "Welcome Guide")
  await createArticle(origin, credA.token, docs.id, "second-guide", "Second Guide")

  // Deep link directly to nested entry on 360px viewport in production preview!
  await page.goto(`/admin/entries/${docs.id}`)
  await signIn(page, credA.token)
  await page.waitForURL(new RegExp(`/admin/entries/${docs.id}$`))
  await page.getByRole("heading", { name: "Documentation", exact: true }).waitFor()
  await childOpen(page, "Welcome Guide").waitFor()
  await checkBrowserState(page, [credA.token])

  // Reorder on 360px viewport and verify zero horizontal overflow.
  await page.getByRole("button", { name: "Move Second Guide up", exact: true }).click()
  await page.getByText("Reordered “Second Guide”.").waitFor()
  await checkBrowserState(page, [credA.token])

  // Navigate into child entry on 360px and back to Space root via breadcrumb.
  await childOpen(page, "Welcome Guide").click()
  await page.waitForURL(new RegExp(`/admin/entries/${intro.id}$`))
  await checkBrowserState(page, [credA.token])

  await page.getByRole("navigation", { name: "Entry breadcrumb" }).getByRole("button", { name: "Space root", exact: true }).click()
  await page.waitForURL(/\/admin\/entries$/)
  await checkBrowserState(page, [credA.token])
})
