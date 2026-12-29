import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { chromium } from "playwright"
import { createServer, preview } from "vite"

const binary = resolve(process.env.SANGUINE_BINARY ?? "../sanguine")
const host = "127.0.0.1"

async function setup(t, { production = false } = {}) {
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

  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => diagnostics.push(request.url()))

  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => assert.deepEqual(errors, []))

  return {
    page,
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

test("create from explorer, nested inline validation errors, explicit false/0/empty/unset values, reload persistence, and unsaved-change guards", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: false })
  const credAdmin = issue(spaceA, adminA)

  // Seed a parent section under Space root.
  const rootId = (await apiJson(origin, credAdmin.token, "entries")).data.parent_id
  const guidesRes = await apiJson(origin, credAdmin.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "index",
      slug: "guides",
      title: "Guides",
      content: { title: "Guides" },
    },
  })
  assert.equal(guidesRes.status, 201)
  const guides = guidesRes.data

  // 1. Navigate in explorer to Guides -> click New child entry -> lands on /admin/entries/new?parent=<guides.id>.
  await page.goto("/admin/entries")
  await signIn(page, credAdmin.token)
  await heading(page, "Content")
  await childOpen(page, "Guides").click()
  await page.waitForURL(new RegExp(`/admin/entries/${guides.id}$`))
  await page.locator(".entries-active-actions").getByRole("button", { name: "New child entry", exact: true }).click()
  await page.waitForURL(new RegExp(`/admin/entries/new\\?parent=${guides.id}$`))
  await heading(page, "New entry")

  // Schema metadata rendered dynamically: labels, help text, required indicators, constraints, nested Author record.
  await page.getByLabel("Content type").selectOption("article")
  await page.locator(".entry-form-section-help", { hasText: "Structured editorial article." }).waitFor()
  await page.getByText("Integer · 0 to 240").waitFor()
  await page.getByText("Options: news, guide, release").waitFor()
  const authorFieldset = page.locator("fieldset.form-record", { hasText: "Author" })
  await authorFieldset.waitFor()
  await authorFieldset.getByText("Author display name.").waitFor()

  // 2. Trigger nested server validation error: missing required `/content/author/name`.
  await page.getByLabel("Entry title", { exact: true }).fill("Zero and False Guide")
  assert.equal(await page.getByLabel("Slug", { exact: true }).inputValue(), "zero-and-false-guide")
  assert.equal(await page.getByLabel("Title", { exact: true }).inputValue(), "Zero and False Guide")
  await button(page, "Create entry").click()

  const summary = page.locator(".entry-form-error-summary")
  await summary.waitFor()
  await summary.getByText("/content/author/name").waitFor()

  const authorNameInput = authorFieldset.getByLabel("Name", { exact: true })
  assert.equal(await authorNameInput.getAttribute("aria-invalid"), "true")
  const nameDescribedBy = await authorNameInput.getAttribute("aria-describedby")
  assert.ok(nameDescribedBy && nameDescribedBy.includes("--error"), `expected error ID in aria-describedby, got ${nameDescribedBy}`)
  const nameErrId = nameDescribedBy.split(/\s+/).find(id => id.endsWith("--error"))
  assert.ok(await page.locator(`#${nameErrId}`).innerText())

  // Clicking the summary link focuses the exact offending nested field!
  await summary.getByRole("button", { name: /Author \/ Name/ }).click()
  assert.ok(await authorNameInput.evaluate(el => document.activeElement === el))

  // 3. Trigger nested format validation error at `/content/author/website`.
  await authorNameInput.fill("Ada Lovelace")
  const websiteInput = authorFieldset.getByLabel("Website", { exact: true })
  await websiteInput.fill("not-a-valid-url")
  await button(page, "Create entry").click()

  await summary.getByText("/content/author/website").waitFor()
  assert.equal(await websiteInput.getAttribute("aria-invalid"), "true")
  const websiteDescribedBy = await websiteInput.getAttribute("aria-describedby")
  assert.ok(websiteDescribedBy && websiteDescribedBy.includes("--error"))

  // 4. Fix website and submit explicit `0`, explicit `false` (both required checkbox and optional boolean),
  //    leaving optional `summary` and `canonical_slug` unset.
  await websiteInput.fill("https://ada.example.org")
  await page.getByLabel("Reading Minutes", { exact: true }).fill("0")
  const featuredBox = page.getByLabel("Featured", { exact: true })
  assert.equal(await featuredBox.isChecked(), false)
  await page.getByLabel("Category", { exact: true }).selectOption("guide")
  await authorFieldset.getByLabel("Verified Byline", { exact: true }).selectOption("false")

  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Zero and False Guide”.").waitFor()

  const entryId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
  assert.ok(entryId)

  // Verify exact wire values on server: 0, false, false, and unset keys strictly omitted (never null).
  const createdFromApi = await apiJson(origin, credAdmin.token, `entries/${entryId}`)
  assert.equal(createdFromApi.status, 200)
  assert.equal(createdFromApi.data.parent_id, guides.id)
  assert.equal(createdFromApi.data.content.reading_minutes, 0)
  assert.strictEqual(createdFromApi.data.content.featured, false)
  assert.strictEqual(createdFromApi.data.content.author.verified, false)
  assert.equal(Object.prototype.hasOwnProperty.call(createdFromApi.data.content, "summary"), false)
  assert.equal(Object.prototype.hasOwnProperty.call(createdFromApi.data.content, "canonical_slug"), false)

  // 5. Verify reload persistence of 0 and false in the edit form!
  await page.reload()
  await signIn(page, credAdmin.token)
  await page.waitForURL(new RegExp(`/admin/entries/${entryId}/edit$`))
  await heading(page, "Edit Zero and False Guide")
  assert.equal(await page.getByLabel("Reading Minutes", { exact: true }).inputValue(), "0")
  assert.equal(await page.getByLabel("Featured", { exact: true }).isChecked(), false)
  assert.equal(await page.locator("fieldset.form-record").getByLabel("Verified Byline", { exact: true }).inputValue(), "false")
  await page.getByText("No unsaved changes", { exact: true }).waitFor()

  // 6. Distinguish explicit empty string "" vs unset on optional plain text field (`summary`).
  const saveEmptyRes = await apiJson(origin, credAdmin.token, `entries/${entryId}/draft`, {
    method: "PUT",
    body: {
      expected_version: createdFromApi.data.version,
      title: "Zero and False Guide",
      content: {
        ...createdFromApi.data.content,
        summary: "",
      },
    },
  })
  assert.equal(saveEmptyRes.status, 200)
  assert.strictEqual(saveEmptyRes.data.content.summary, "")

  await page.reload()
  await signIn(page, credAdmin.token)
  await heading(page, "Edit Zero and False Guide")
  await page.getByText('Empty string ("")', { exact: true }).waitFor()

  // Edit another field (Bio) and save -> verify summary: "" is preserved (NOT coerced to unset)!
  await page.locator("fieldset.form-record").getByLabel("Bio", { exact: true }).fill("Pioneer of computing.")
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 3).").waitFor()

  const afterBioSave = await apiJson(origin, credAdmin.token, `entries/${entryId}`)
  assert.strictEqual(afterBioSave.data.content.summary, "")
  assert.equal(afterBioSave.data.content.author.bio, "Pioneer of computing.")

  // Click Unset on Summary -> dirty flips to Unsaved changes -> save -> summary is now omitted!
  await button(page, "Unset").click()
  await page.getByText("Unsaved changes", { exact: true }).waitFor()
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 4).").waitFor()

  const afterUnset = await apiJson(origin, credAdmin.token, `entries/${entryId}`)
  assert.equal(Object.prototype.hasOwnProperty.call(afterUnset.data.content, "summary"), false)

  // 7. Dirty tracking + in-app navigation guard + beforeunload guard!
  await page.getByText("No unsaved changes", { exact: true }).waitFor()
  const beforeUnloadClean = await page.evaluate(() => {
    const ev = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  assert.equal(beforeUnloadClean, false, "beforeunload must not trigger when form is clean")

  const summaryInput = page.getByLabel("Summary", { exact: true })
  await summaryInput.fill("Unsaved teaser draft")
  await page.getByText("Unsaved changes", { exact: true }).waitFor()

  const beforeUnloadDirty = await page.evaluate(() => {
    const ev = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  assert.equal(beforeUnloadDirty, true, "beforeunload must prevent unload when form has unsaved changes")

  // Attempt in-app navigation via sidebar -> blocked by Unsaved changes dialog!
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Dashboard" }).click()
  const guardDialog = page.getByRole("dialog", { name: "Unsaved changes" })
  await guardDialog.waitFor()
  await guardDialog.getByRole("button", { name: "Stay on page", exact: true }).click()
  await guardDialog.waitFor({ state: "hidden" })
  assert.ok(page.url().endsWith(`/admin/entries/${entryId}/edit`))
  assert.equal(await summaryInput.inputValue(), "Unsaved teaser draft")

  // Clearing back to original unset state returns dirty state to clean!
  await summaryInput.fill("")
  await page.getByText("No unsaved changes", { exact: true }).waitFor()

  // Edit again -> Back to Content -> Leave without saving -> navigates cleanly!
  await summaryInput.fill("Another unsaved edit")
  await page.getByText("Unsaved changes", { exact: true }).waitFor()
  await page.getByRole("link", { name: "Back to Content" }).click()
  await guardDialog.waitFor()
  await guardDialog.getByRole("button", { name: "Leave without saving", exact: true }).click()
  await page.waitForURL(new RegExp(`/admin/entries/${entryId}$`))
  await checkBrowserState(page, [credAdmin.token])
})

test("read-only and hidden fields, mid-flight 403 field_forbidden, viewer read-only mode, and 409 conflict preserving user input", async t => {
  const { page, origin, spaceA, adminA, authorA, viewerA, issue } = await setup(t, { production: false })
  const credAdmin = issue(spaceA, adminA)
  const credAuthor = issue(spaceA, authorA)
  const credViewer = issue(spaceA, viewerA)

  const rootId = (await apiJson(origin, credAdmin.token, "entries")).data.parent_id
  for (const action of ["view_draft", "create", "edit_any"]) {
    await grantAction(origin, credAdmin.token, { kind: "space", id: spaceA }, authorA, action)
  }
  await grantAction(origin, credAdmin.token, { kind: "space", id: spaceA }, viewerA, "view_draft")

  // Admin creates an article with protected top-level and nested record fields populated.
  const seeded = await apiJson(origin, credAdmin.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "article",
      slug: "policy-article",
      title: "Policy Article",
      content: {
        title: "Policy Article",
        summary: "Initial summary",
        reading_minutes: 6,
        featured: true,
        category: "news",
        editorial_status: "approved",
        internal_notes: "Top secret admin note",
        author: {
          name: "Ada Lovelace",
          verified: true,
          internal_email: "ada@internal.example",
        },
      },
    },
  })
  assert.equal(seeded.status, 201, JSON.stringify(seeded.data))
  const entry = seeded.data

  // 1. Author opens /admin/entries/:id/edit -> hidden fields absent, read-only fields disabled, permitted edit preserves all protected fields!
  await page.goto(`/admin/entries/${entry.id}/edit`)
  await signIn(page, credAuthor.token)
  await heading(page, "Edit Policy Article")

  assert.equal(await page.getByLabel("Internal Notes").count(), 0, "hidden field must not be rendered for author")
  assert.equal(await page.getByLabel("Internal Contact Email").count(), 0, "hidden nested field must not be rendered for author")
  assert.ok(!(await page.locator("body").innerText()).includes("Top secret admin note"))
  assert.ok(!(await page.locator("body").innerText()).includes("ada@internal.example"))

  const editorialStatusSelect = page.getByLabel("Editorial Status", { exact: true })
  assert.equal(await editorialStatusSelect.isDisabled(), true)
  assert.equal(await editorialStatusSelect.inputValue(), "approved")

  const verifiedSelect = page.locator("fieldset.form-record").getByLabel("Verified Byline", { exact: true })
  assert.equal(await verifiedSelect.isDisabled(), true)
  assert.equal(await verifiedSelect.inputValue(), "true")

  // Author edits permitted fields (Summary + Featured=false) and saves.
  await page.getByLabel("Summary", { exact: true }).fill("Author updated summary")
  await page.getByLabel("Featured", { exact: true }).uncheck()
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()

  // Verify on server as Admin that ALL 4 protected fields survived untouched!
  const adminRead = await apiJson(origin, credAdmin.token, `entries/${entry.id}`)
  assert.equal(adminRead.status, 200)
  assert.equal(adminRead.data.version, 2)
  assert.equal(adminRead.data.content.summary, "Author updated summary")
  assert.strictEqual(adminRead.data.content.featured, false)
  assert.equal(adminRead.data.content.editorial_status, "approved")
  assert.equal(adminRead.data.content.internal_notes, "Top secret admin note")
  assert.strictEqual(adminRead.data.content.author.verified, true)
  assert.equal(adminRead.data.content.author.internal_email, "ada@internal.example")

  // 2. Mid-flight permission revocation -> 403 field_forbidden mapped inline onto `/content/editorial_status`!
  await grantAction(origin, credAdmin.token, { kind: "space", id: spaceA }, authorA, "review", true)
  await page.reload()
  await signIn(page, credAuthor.token)
  await heading(page, "Edit Policy Article")

  assert.equal(await editorialStatusSelect.isDisabled(), false, "review grant must make Editorial Status editable")
  await editorialStatusSelect.selectOption("embargoed")

  // Admin revokes `review` before Author clicks Save!
  await grantAction(origin, credAdmin.token, { kind: "space", id: spaceA }, authorA, "review", false)
  await button(page, "Save draft").click()

  const summary = page.locator(".entry-form-error-summary")
  await summary.waitFor()
  await summary.getByText("/content/editorial_status").waitFor()
  assert.equal(await editorialStatusSelect.getAttribute("aria-invalid"), "true")
  const edDescribedBy = await editorialStatusSelect.getAttribute("aria-describedby")
  assert.ok(edDescribedBy && edDescribedBy.includes("--error"))

  // Reload latest permissions -> ETag invalidated by policy change, field flips back to disabled Read-only!
  await summary.getByRole("button", { name: "Reload latest permissions", exact: true }).click()
  await summary.waitFor({ state: "hidden" })
  await editorialStatusSelect.waitFor()
  assert.equal(await editorialStatusSelect.isDisabled(), true)

  // 3. 409 stale-version conflict preserves user input + supports Copy JSON, Keep my edits, and Reload latest!
  await page.getByLabel("Summary", { exact: true }).fill("My careful local summary")
  await page.getByLabel("Reading Minutes", { exact: true }).fill("12")
  await page.locator("fieldset.form-record").getByLabel("Bio", { exact: true }).fill("Preserved local bio")

  // Out-of-band Admin bumps version 2 -> version 3!
  const bump3 = await apiJson(origin, credAdmin.token, `entries/${entry.id}/draft`, {
    method: "PUT",
    body: {
      expected_version: 2,
      title: "Policy Article",
      content: {
        ...adminRead.data.content,
        summary: "Server remote v3 summary",
        reading_minutes: 9,
      },
    },
  })
  assert.equal(bump3.status, 200)
  assert.equal(bump3.data.version, 3)

  await button(page, "Save draft").click()

  const conflictBanner = page.locator(".entry-form-conflict")
  await conflictBanner.waitFor()
  await conflictBanner.getByText(/Version conflict \(409\)/).waitFor()

  // All user edits MUST remain completely intact in the form!
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "My careful local summary")
  assert.equal(await page.getByLabel("Reading Minutes", { exact: true }).inputValue(), "12")
  assert.equal(await page.locator("fieldset.form-record").getByLabel("Bio", { exact: true }).inputValue(), "Preserved local bio")

  // Copy my edits (JSON) exposes the exact unsaved JSON payload.
  await conflictBanner.getByRole("button", { name: /Copy my edits/ }).click()
  const copyBox = conflictBanner.locator("#conflict-edits-json")
  await copyBox.waitFor()
  const copiedText = await copyBox.inputValue()
  assert.ok(copiedText.includes("My careful local summary"))
  assert.ok(copiedText.includes('"reading_minutes": 12'))

  // Keep my edits on latest version -> rebases expected_version to 3 while preserving user input -> Save succeeds as v4!
  await conflictBanner.getByRole("button", { name: "Keep my edits on latest version", exact: true }).click()
  await page.getByText("Version 3", { exact: true }).waitFor()
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "My careful local summary")
  assert.equal(await page.getByLabel("Reading Minutes", { exact: true }).inputValue(), "12")
  assert.equal(await page.locator("fieldset.form-record").getByLabel("Bio", { exact: true }).inputValue(), "Preserved local bio")

  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 4).").waitFor()

  const v4 = await apiJson(origin, credAdmin.token, `entries/${entry.id}`)
  assert.equal(v4.data.version, 4)
  assert.equal(v4.data.content.summary, "My careful local summary")
  assert.equal(v4.data.content.reading_minutes, 12)
  assert.equal(v4.data.content.author.bio, "Preserved local bio")

  // Trigger a second 409 conflict and use Reload latest server state -> resets to latest server v5 cleanly!
  const bump5 = await apiJson(origin, credAdmin.token, `entries/${entry.id}/draft`, {
    method: "PUT",
    body: {
      expected_version: 4,
      title: "Policy Article",
      content: {
        ...v4.data.content,
        summary: "Latest server winner v5",
      },
    },
  })
  assert.equal(bump5.status, 200)

  await page.getByLabel("Summary", { exact: true }).fill("Discardable edit")
  await button(page, "Save draft").click()
  await conflictBanner.waitFor()
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "Discardable edit")

  await conflictBanner.getByRole("button", { name: "Reload latest server state", exact: true }).click()
  await page.getByText("Loaded latest server state (version 5).").waitFor()
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "Latest server winner v5")
  await page.getByText("No unsaved changes", { exact: true }).waitFor()

  // 4. Viewer (view_draft only) sees read-only edit page and creation-denied new page!
  await button(page, "Sign out").click()
  await heading(page, "Sign in")
  await page.goto(`/admin/entries/${entry.id}/edit`)
  await signIn(page, credViewer.token)
  await heading(page, "Edit Policy Article")
  await page.getByText(/Read-only view/).waitFor()
  assert.equal(await page.getByLabel("Entry title", { exact: true }).isDisabled(), true)
  assert.equal(await page.getByLabel("Summary", { exact: true }).isDisabled(), true)
  assert.equal(await page.getByRole("button", { name: "Save draft" }).count(), 0)

  await page.goto("/admin/entries/new")
  await signIn(page, credViewer.token)
  await page.getByRole("heading", { name: "Creation not permitted", exact: true }).waitFor()
  await checkBrowserState(page, [credAdmin.token, credAuthor.token, credViewer.token])
})

test("unknown and unsupported field preservation (composition, rich_text, mocked future field kind) and Space switch state wipe", async t => {
  const { page, origin, spaceA, spaceB, adminA, adminB, issue } = await setup(t, { production: false })
  const credAdminA = issue(spaceA, adminA)
  const credAdminB = issue(spaceB, adminB)
  const rootId = (await apiJson(origin, credAdminA.token, "entries")).data.parent_id

  // 1. Seed a real `layout_page` with Composition Parts and a real `rich_article` with RichText documents.
  const layoutRes = await apiJson(origin, credAdminA.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "layout_page",
      slug: "landing-layout",
      title: "Landing Layout",
      content: {
        title: "Landing Layout",
        body: [
          {
            id: "part-hero-1",
            kind: "heading",
            value: { level: 2, text: "Welcome Hero" },
          },
          {
            id: "part-para-2",
            kind: "paragraph",
            value: { text: "Keep this part untouched." },
          },
        ],
      },
    },
  })
  assert.equal(layoutRes.status, 201, JSON.stringify(layoutRes.data))
  const layoutPage = layoutRes.data

  const richRes = await apiJson(origin, credAdminA.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "rich_article",
      slug: "rich-story",
      title: "Rich Story",
      content: {
        title: "Rich Story",
        intro: {
          version: 1,
          blocks: [
            { type: "paragraph", children: [{ type: "text", text: "Preserved intro text.", marks: ["strong"] }] },
          ],
        },
        body: {
          version: 1,
          blocks: [
            { type: "paragraph", children: [{ type: "text", text: "Preserved rich body.", marks: [] }] },
          ],
        },
        sections: [],
      },
    },
  })
  assert.equal(richRes.status, 201, JSON.stringify(richRes.data))
  const richArticle = richRes.data

  // 2. Edit layout_page title in browser -> Composition `body` renders interactively and preserves Part IDs verbatim!
  await page.goto(`/admin/entries/${layoutPage.id}/edit`)
  await signIn(page, credAdminA.token)
  await heading(page, "Edit Landing Layout")
  await page.locator('[data-composer-part][data-part-id="part-hero-1"]').waitFor()
  await page.locator(".composer-part-id", { hasText: "part-hero-1" }).waitFor()

  await page.getByLabel("Entry title", { exact: true }).fill("Landing Layout Updated")
  await page.getByLabel("Title", { exact: true }).fill("Landing Layout Updated")
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()

  const layoutAfter = await apiJson(origin, credAdminA.token, `entries/${layoutPage.id}`)
  assert.equal(layoutAfter.data.title, "Landing Layout Updated")
  assert.deepEqual(layoutAfter.data.content.body, layoutPage.content.body)

  // 3. Edit rich_article title in browser -> RichText `intro` and `body` render interactively and preserve verbatim!
  await page.goto(`/admin/entries/${richArticle.id}/edit`)
  await signIn(page, credAdminA.token)
  await heading(page, "Edit Rich Story")
  await page.locator(".rt-preview-content", { hasText: "Preserved intro text." }).waitFor()

  await page.getByLabel("Title", { exact: true }).fill("Rich Story Updated")
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()

  const richAfter = await apiJson(origin, credAdminA.token, `entries/${richArticle.id}`)
  assert.equal(richAfter.data.content.title, "Rich Story Updated")
  assert.deepEqual(richAfter.data.content.intro, richArticle.content.intro)
  assert.deepEqual(richAfter.data.content.body, richArticle.content.body)

  // 4. Future unknown field kind (`geo_point`) + unknown extra object property round-trip without stripping/coercing!
  const sectionRes = await apiJson(origin, credAdminA.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "index",
      slug: "future-kind",
      title: "Future Kind",
      content: { title: "Future Kind" },
    },
  })
  assert.equal(sectionRes.status, 201)
  const section = sectionRes.data

  const futureGeoValue = { lat: 47.37, lng: 8.54, altitude: 0, verified: false, label: "" }
  const unknownExtraValue = { flag: false, count: 0, empty: "" }
  let capturedPutBody = null

  await page.route(`**/v1/manage/schemas/index*`, async route => {
    const resp = await route.fetch()
    const json = await resp.json()
    json.fields.push({
      key: "location",
      label: "Location",
      help: "Future custom coordinate kind.",
      kind: "geo_point",
      required: false,
      public: true,
      editable: true,
      constraints: {},
    })
    await route.fulfill({ response: resp, json })
  })

  await page.route(`**/v1/manage/entries/${section.id}`, async route => {
    if (route.request().method() !== "GET") return route.continue()
    const resp = await route.fetch()
    const json = await resp.json()
    json.content.location = futureGeoValue
    json.content.legacy_meta = unknownExtraValue
    await route.fulfill({ response: resp, json })
  })

  await page.route(`**/v1/manage/entries/${section.id}/draft`, async route => {
    if (route.request().method() === "PUT") {
      capturedPutBody = route.request().postDataJSON()
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...section,
          version: 2,
          title: capturedPutBody.title,
          content: capturedPutBody.content,
        }),
      })
      return
    }
    await route.continue()
  })

  await page.goto(`/admin/entries/${section.id}/edit`)
  await signIn(page, credAdminA.token)
  await heading(page, "Edit Future Kind")
  await page.getByText("geo_point", { exact: true }).waitFor()
  await page.getByText("/content/legacy_meta", { exact: true }).waitFor()

  await page.getByLabel("Title", { exact: true }).fill("Future Kind Edited")
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()

  assert.ok(capturedPutBody, "expected PUT draft payload to be captured")
  assert.equal(capturedPutBody.content.title, "Future Kind Edited")
  assert.deepEqual(capturedPutBody.content.location, futureGeoValue)
  assert.deepEqual(capturedPutBody.content.legacy_meta, unknownExtraValue)

  await page.unrouteAll()

  // 5. Space switch from dirty edit form scrubs Entry ID from URL without blocking teardown!
  await page.getByLabel("Title", { exact: true }).fill("Unsaved before switch")
  await page.getByText("Unsaved changes", { exact: true }).waitFor()
  await button(page, "Switch Space").click()
  await heading(page, "Sign in")
  assert.ok(!page.url().includes(section.id), "Space A Entry ID must be scrubbed on Switch Space")
  await signIn(page, credAdminB.token)
  await heading(page, "Dashboard")
  await checkBrowserState(page, [credAdminA.token, credAdminB.token])
})

test("360px phone production preview layout: schema form create, nested validation, edit with 0/false, and zero overflow", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: true })
  const credAdmin = issue(spaceA, adminA)

  await page.goto("/admin/entries")
  await signIn(page, credAdmin.token)
  await heading(page, "Content")
  await checkBrowserState(page, [credAdmin.token])

  // Create entry from empty root on 360px phone viewport.
  await button(page, "Create first entry").click()
  await page.waitForURL(/\/admin\/entries\/new$/)
  await heading(page, "New entry")
  await checkBrowserState(page, [credAdmin.token])

  await page.getByLabel("Content type").selectOption("article")
  await page.getByLabel("Entry title", { exact: true }).fill("Mobile Draft")

  // Trigger nested validation error and confirm zero horizontal overflow on 360px!
  await button(page, "Create entry").click()
  await page.locator(".entry-form-error-summary").waitFor()
  await checkBrowserState(page, [credAdmin.token])

  await page.locator("fieldset.form-record").getByLabel("Name", { exact: true }).fill("Mobile Author")
  await page.getByLabel("Reading Minutes", { exact: true }).fill("0")
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Mobile Draft”.").waitFor()
  await checkBrowserState(page, [credAdmin.token])

  const entryId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
  const saved = await apiJson(origin, credAdmin.token, `entries/${entryId}`)
  assert.equal(saved.data.content.reading_minutes, 0)
  assert.strictEqual(saved.data.content.featured, false)
})
