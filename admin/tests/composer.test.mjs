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
  const dir = await mkdtemp(join(tmpdir(), "sanguine-composer-admin-"))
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

  const adminA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", "Alice Composer")
  cli("identity", "first-admin", "--space", spaceA, "--principal", adminA)

  const adminB = cli("identity", "provision", "--space", spaceB, "--kind", "user", "--name", "Bea OtherSpace")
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
    viewport: production ? { width: 360, height: 740 } : { width: 1366, height: 900 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)

  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => diagnostics.push(request.url()))

  const dialogs = []
  page.on("dialog", async dialog => {
    dialogs.push(dialog.message())
    await dialog.dismiss()
  })

  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => {
    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`)
    assert.deepEqual(dialogs, [], `unexpected JS dialog (possible XSS): ${dialogs.join("; ")}`)
  })

  return { page, origin, spaceA, spaceB, adminA, adminB, issue }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })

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

function collectPartIds(parts, out = new Set()) {
  if (!Array.isArray(parts)) return out
  for (const p of parts) {
    if (p && typeof p.id === "string") out.add(p.id)
    if (p && p.value && typeof p.value === "object") {
      for (const v of Object.values(p.value)) {
        if (Array.isArray(v)) collectPartIds(v, out)
      }
    }
  }
  return out
}

async function pointerDrag(page, handleLocator, targetLocator, { targetHalf = "bottom" } = {}) {
  await handleLocator.evaluate(el => el.scrollIntoView({ block: "start" }))
  const start = await handleLocator.boundingBox()
  const end = await targetLocator.boundingBox()
  assert.ok(start && end, "drag source and target must have bounding boxes")

  const startX = start.x + start.width / 2
  const startY = start.y + start.height / 2
  const endX = end.x + end.width / 2
  const endY = targetHalf === "top" ? end.y + Math.min(18, end.height * 0.25) : end.y + end.height * 0.75

  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX, startY + 10, { steps: 3 })
  await page.mouse.move(endX, endY, { steps: 12 })
  await page.mouse.up()
}

test("visual Composition composer: nested two-column group, insert at index, keyboard & pointer drag reorder preserving IDs, duplicate fresh nested IDs, delete/undo/redo, focus restoration, save & reload", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: false })
  const cred = issue(spaceA, adminA)

  // Create a new Layout Page (v3) from /admin/entries/new.
  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")

  await page.getByLabel("Content type").selectOption("layout_page")
  await page.getByLabel("Entry title", { exact: true }).fill("Nested Layout Showcase")

  const rootBody = page.locator('[data-composer-container="/content/body"]')

  // 1. Add Heading, Paragraph, and Two Columns at root.
  await rootBody.locator('> .composer-picker-primary button[data-part-kind-pick="heading"]').click()
  const firstHeadingCard = rootBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
  const firstHeadingId = await firstHeadingCard.getAttribute("data-part-id")
  assert.ok(firstHeadingId && /^[A-Za-z0-9_-]{1,64}$/.test(firstHeadingId), `valid part id expected, got ${firstHeadingId}`)

  // Assert focus restored cleanly to newly inserted Part!
  const focusedAfterInsert = await page.evaluate(() =>
    document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id") ?? null,
  )
  assert.equal(focusedAfterInsert, firstHeadingId, "focus should land inside newly inserted part")
  await firstHeadingCard.getByLabel("Text", { exact: true }).fill("Primary Heading")

  await rootBody.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]').click()
  const paraCard = rootBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(1)
  const paraId = await paraCard.getAttribute("data-part-id")
  assert.notEqual(paraId, firstHeadingId)
  await paraCard.getByLabel("Text", { exact: true }).fill("Movable intro paragraph")

  await rootBody.locator('> .composer-picker-primary button[data-part-kind-pick="columns"]').click()
  const colsCard = rootBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(2)
  const colsId = await colsCard.getAttribute("data-part-id")

  // Populate nested Left Column (Heading + Gallery -> Image) and Right Column (Paragraph).
  const leftCol = colsCard.locator('[data-composer-container="/content/body/2/value/left"]')
  const rightCol = colsCard.locator('[data-composer-container="/content/body/2/value/right"]')

  await leftCol.locator('> .composer-picker-primary button[data-part-kind-pick="heading"]').click()
  const leftHeadingCard = leftCol.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
  const leftHeadingId = await leftHeadingCard.getAttribute("data-part-id")
  await leftHeadingCard.getByLabel("Text", { exact: true }).fill("Left Column Heading")

  await leftCol.locator('> .composer-picker-primary button[data-part-kind-pick="gallery"]').click()
  const galleryCard = leftCol.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(1)
  const galleryId = await galleryCard.getAttribute("data-part-id")
  const photosContainer = galleryCard.locator('[data-composer-container$="/value/photos"]')
  await photosContainer.locator('> .composer-picker-primary button[data-part-kind-pick="image"]').click()
  const imageCard = photosContainer.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
  const imageId = await imageCard.getAttribute("data-part-id")
  await imageCard.getByLabel("Alternative Text", { exact: true }).fill("Studio Desk")
  await imageCard.getByLabel("Source URL", { exact: true }).fill("https://example.com/studio.jpg")

  await rightCol.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]').click()
  const rightParaCard = rightCol.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
  const rightParaId = await rightParaCard.getAttribute("data-part-id")
  await rightParaCard.getByLabel("Text", { exact: true }).fill("Right column notes")

  // 2. Insert at index (Insert before Part #2 -> inserts at index 1).
  await paraCard.getByRole("button", { name: "Insert part before Paragraph 2" }).click()
  await rootBody.locator('.composer-picker-inline button[data-part-kind-pick="heading"]').click()
  const insertedCard = rootBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(1)
  const insertedId = await insertedCard.getAttribute("data-part-id")
  assert.notEqual(insertedId, firstHeadingId)
  assert.notEqual(insertedId, paraId)
  await insertedCard.getByLabel("Text", { exact: true }).fill("Inserted Second Heading")

  const topIds = () => rootBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]')
    .evaluateAll(els => els.map(el => el.getAttribute("data-part-id")))
  assert.deepEqual(await topIds(), [firstHeadingId, insertedId, paraId, colsId])

  // 3. Collapse and expand Two Columns Part.
  const colsToggle = page.locator(`[data-composer-part][data-part-id="${colsId}"] > .composer-part-header [data-part-control="header"]`)
  await colsToggle.click()
  assert.equal(await colsToggle.getAttribute("aria-expanded"), "false")
  await colsToggle.click()
  assert.equal(await colsToggle.getAttribute("aria-expanded"), "true")

  // 4. Accessible keyboard reorder: Move down & Move up preserving exact IDs + focus restoration.
  const moveDownBtn = page.locator(`[data-composer-part][data-part-id="${firstHeadingId}"] > .composer-part-header [data-part-control="move-down"]`)
  await moveDownBtn.focus()
  await moveDownBtn.press("Enter")
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, paraId, colsId])
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    firstHeadingId,
    "focus must follow moved part after keyboard Move down",
  )

  const moveUpBtn = page.locator(`[data-composer-part][data-part-id="${firstHeadingId}"] > .composer-part-header [data-part-control="move-up"]`)
  await moveUpBtn.focus()
  await moveUpBtn.press("Enter")
  assert.deepEqual(await topIds(), [firstHeadingId, insertedId, paraId, colsId])
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    firstHeadingId,
    "focus must stay on moved part even when Move up becomes disabled at index 0",
  )

  // 5. Accessible keyboard Move into group: move Paragraph into Two Columns -> Right Column preserving exact ID!
  await page.locator(`[data-composer-part][data-part-id="${paraId}"] > .composer-part-header [data-part-control="move-to"]`).click()
  await page.locator(`[data-composer-part][data-part-id="${paraId}"] .composer-move-menu`).getByRole("button", { name: /Right Column/ }).click()

  assert.deepEqual(await topIds(), [firstHeadingId, insertedId, colsId])
  const rightIdsAfterMove = await page.locator(`[data-composer-part][data-part-id="${colsId}"] [data-composer-container$="/value/right"] > .composer-parts-list > .composer-part-slot > [data-composer-part]`)
    .evaluateAll(els => els.map(el => el.getAttribute("data-part-id")))
  assert.deepEqual(rightIdsAfterMove, [rightParaId, paraId], "Move into group must preserve exact Part ID")
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    paraId,
    "focus must follow Part moved into group",
  )

  // 6. Pointer drag-and-drop reorder at top level preserving exact IDs!
  const dragHandle0 = page.locator(`[data-composer-part][data-part-id="${firstHeadingId}"] > .composer-part-header [data-part-control="drag"]`)
  const targetCard1 = page.locator(`[data-composer-part][data-part-id="${insertedId}"]`)
  await pointerDrag(page, dragHandle0, targetCard1, { targetHalf: "bottom" })
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId], "pointer drag reorder must update order preserving IDs")
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    firstHeadingId,
    "focus must restore to dragged Part after pointer drop",
  )

  // 7. Duplicate Two Columns Part -> assert distinct fresh IDs at EVERY nested level!
  await page.locator(`[data-composer-part][data-part-id="${colsId}"] > .composer-part-header [data-part-control="duplicate"]`).click()
  const topIdsAfterDup = await topIds()
  assert.equal(topIdsAfterDup.length, 4)
  const dupColsId = topIdsAfterDup[3]
  assert.ok(dupColsId && dupColsId !== colsId, "duplicated part must have a distinct ID")
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    dupColsId,
    "focus must land on newly duplicated Part",
  )

  const origNestedIds = new Set([colsId, leftHeadingId, galleryId, imageId, rightParaId, paraId])
  const dupNestedIds = await page.locator(`[data-composer-part][data-part-id="${dupColsId}"] [data-composer-part]`)
    .evaluateAll(els => els.map(el => el.getAttribute("data-part-id")))
  assert.equal(dupNestedIds.length, 5, "duplicate columns must include all 5 nested parts")
  assert.equal(new Set(dupNestedIds).size, 5, "all duplicated nested part IDs must be mutually distinct")
  for (const id of [dupColsId, ...dupNestedIds]) {
    assert.ok(!origNestedIds.has(id), `duplicate ID ${id} must not collide with original IDs`)
  }

  // 8. Delete duplicated Two Columns -> Undo restores it -> Redo deletes it again -> Undo keeps it for save!
  await page.locator(`[data-composer-part][data-part-id="${dupColsId}"] > .composer-part-header [data-part-control="delete"]`).click()
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId])
  const focusedAfterDelete = await page.evaluate(() =>
    document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id") ?? null,
  )
  assert.equal(focusedAfterDelete, colsId, "focus must restore to adjacent sibling Part after delete")

  await button(page, "Undo").click()
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId, dupColsId], "Undo must restore deleted Part")
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    dupColsId,
    "focus must restore to restored Part on Undo",
  )

  await button(page, "Redo").click()
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId], "Redo must re-apply delete")
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest("[data-composer-part]")?.getAttribute("data-part-id")),
    colsId,
    "focus must restore cleanly on Redo",
  )

  // Undo once more so both original and duplicated Two Columns save to server for full ID persistence verification!
  await button(page, "Undo").click()
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId, dupColsId])

  // 9. Value-change Undo / Redo check.
  const firstHeadingInput = page.locator(`[data-composer-part][data-part-id="${firstHeadingId}"]`).getByLabel("Text", { exact: true })
  await firstHeadingInput.fill("Temporarily Changed Heading")
  await button(page, "Undo").click()
  assert.equal(await firstHeadingInput.inputValue(), "Primary Heading")
  await button(page, "Redo").click()
  assert.equal(await firstHeadingInput.inputValue(), "Temporarily Changed Heading")

  // 10. Create entry, save draft, and reload!
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Nested Layout Showcase”.").waitFor()
  const entryId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
  assert.ok(entryId)

  // Make one more edit & save via PUT /v1/manage/entries/{id}/draft.
  await page.locator(`[data-composer-part][data-part-id="${firstHeadingId}"]`).getByLabel("Text", { exact: true }).fill("Primary Heading Saved")
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()

  // Reload browser and sign in again.
  await page.reload()
  await signIn(page, cred.token)
  await heading(page, "Edit Nested Layout Showcase")
  assert.deepEqual(await topIds(), [insertedId, firstHeadingId, colsId, dupColsId])

  const persisted = await apiJson(origin, cred.token, `entries/${entryId}`)
  assert.equal(persisted.status, 200)
  const savedBody = persisted.data.content.body
  assert.deepEqual(savedBody.map(p => p.id), [insertedId, firstHeadingId, colsId, dupColsId])
  assert.equal(savedBody[1].value.text, "Primary Heading Saved")
  assert.deepEqual(savedBody[2].value.right.map(p => p.id), [rightParaId, paraId])

  const savedOrigIds = collectPartIds([savedBody[2]])
  const savedDupIds = collectPartIds([savedBody[3]])
  assert.equal(savedOrigIds.size, 6)
  assert.equal(savedDupIds.size, 6)
  for (const id of savedDupIds) {
    assert.ok(!savedOrigIds.has(id), `persisted duplicate ID ${id} must remain distinct after save & reload`)
  }

  await checkBrowserState(page, [cred.token])
})

test("enforced total and per-kind min/max count limits and MAX_NESTING_DEPTH=8 enforcement", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: false })
  const cred = issue(spaceA, adminA)

  // 1. Test real `page` v1 schema: min_items=1, max_items=20, heading min_count=1 max_count=3, callout max_count=2.
  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")

  await page.getByLabel("Content type").selectOption("page")
  await page.getByLabel("Entry title", { exact: true }).fill("Bounded Page")

  const body = page.locator('[data-composer-container="/content/body"]')
  await body.getByText(/Minimum required: Heading \(0\/1\)/).waitFor()

  const addHeading = body.locator('> .composer-picker-primary button[data-part-kind-pick="heading"]')
  const addCallout = body.locator('> .composer-picker-primary button[data-part-kind-pick="callout"]')
  const addPara = body.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]')

  // Add 3 headings (max_count = 3) -> Heading add button and Heading duplicate button become disabled!
  for (let i = 0; i < 3; i++) {
    assert.equal(await addHeading.isDisabled(), false)
    await addHeading.click()
    await body.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(i)
      .getByLabel("Text", { exact: true }).fill(`Heading ${i + 1}`)
  }
  assert.equal(await addHeading.isDisabled(), true, "Heading picker must disable at max_count=3")
  assert.equal(
    await body.locator('[data-composer-part][data-part-kind="heading"]').first().locator('[data-part-control="duplicate"]').isDisabled(),
    true,
    "Duplicate must disable on Heading at max_count=3",
  )
  assert.equal(await addPara.isDisabled(), false, "Paragraph must remain enabled")

  // Add 2 callouts (max_count = 2) -> Callout picker disables, deleting 1 re-enables!
  for (let i = 0; i < 2; i++) {
    await addCallout.click()
    await body.locator('[data-composer-part][data-part-kind="callout"]').nth(i)
      .getByLabel("Text", { exact: true }).fill(`Callout ${i + 1}`)
  }
  assert.equal(await addCallout.isDisabled(), true, "Callout picker must disable at max_count=2")
  await body.locator('[data-composer-part][data-part-kind="callout"]').nth(1).locator('[data-part-control="delete"]').click()
  assert.equal(await addCallout.isDisabled(), false, "Callout picker must re-enable after delete")

  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Bounded Page”.").waitFor()

  // 2. Test MAX_NESTING_DEPTH = 8 enforcement with a depth-8 nested composition schema.
  const rootId = (await apiJson(origin, cred.token, "entries")).data.parent_id
  const deepRes = await apiJson(origin, cred.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootId,
      type_key: "index",
      slug: "depth-check",
      title: "Depth Check",
      content: { title: "Depth Check" },
    },
  })
  assert.equal(deepRes.status, 201)
  const deepEntry = deepRes.data

  // Construct an 8-level nested composition schema + matching nested payload sitting at depth 8.
  function makeNestedField(level) {
    if (level === 9) {
      return {
        key: "items",
        label: `Level ${level} Items`,
        help: "",
        kind: "composition",
        required: false,
        public: true,
        editable: true,
        constraints: {
          min_items: 0,
          max_items: 5,
          parts: [{
            kind: "leaf",
            label: "Leaf",
            help: "",
            fields: [{ key: "text", label: "Text", help: "", kind: "text", required: false, public: true, editable: true, constraints: {} }],
          }],
        },
      }
    }
    return {
      key: "items",
      label: `Level ${level} Items`,
      help: "",
      kind: "composition",
      required: false,
      public: true,
      editable: true,
      constraints: {
        min_items: 0,
        max_items: 5,
        parts: [{
          kind: "box",
          label: `Box L${level}`,
          help: "",
          fields: [makeNestedField(level + 1)],
        }],
      },
    }
  }
  function makeNestedValue(level) {
    if (level === 9) return []
    return [{ id: `d_${level}`, kind: "box", value: { items: makeNestedValue(level + 1) } }]
  }

  await page.route(`**/v1/manage/schemas/index*`, async route => {
    const resp = await route.fetch()
    const json = await resp.json()
    json.fields.push(makeNestedField(1))
    await route.fulfill({ response: resp, json })
  })
  await page.route(`**/v1/manage/entries/${deepEntry.id}`, async route => {
    if (route.request().method() !== "GET") return route.continue()
    const resp = await route.fetch()
    const json = await resp.json()
    json.content.items = makeNestedValue(1)
    await route.fulfill({ response: resp, json })
  })

  await page.goto(`/admin/entries/${deepEntry.id}/edit`)
  await signIn(page, cred.token)
  await heading(page, "Edit Depth Check")

  const level8Container = page.locator('[data-composer-depth="8"]')
  await level8Container.waitFor()
  await level8Container.getByText(/Maximum nesting depth \(8\) reached/).waitFor()
  assert.equal(
    await level8Container.locator('button[data-part-kind-pick="leaf"]').isDisabled(),
    true,
    "adding parts beyond MAX_NESTING_DEPTH=8 must be disabled",
  )

  await page.unrouteAll()
  await checkBrowserState(page, [cred.token])
})

test("structured rich-text editor: feature flags, bold/italic/lists/links, zero XSS for <img onerror=alert(1)>, and nested Part inline JSON Pointer validation", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: false })
  const cred = issue(spaceA, adminA)

  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")
  await page.evaluate(() => { window.__xssExecuted = false })

  await page.getByLabel("Content type").selectOption("rich_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Rich Safety Article")

  // 1. Verify `intro` respects restricted schema feature flags (blocks: ["paragraph"] only, max_depth: 1).
  const introField = page.locator("#field__content__intro")
  await introField.getByRole("button", { name: "Start rich text" }).click()
  assert.equal(await introField.getByRole("button", { name: "Add heading" }).count(), 0, "heading must not be offered when disallowed")
  assert.equal(await introField.getByRole("button", { name: "Add bullet list" }).count(), 0, "bullet list must not be offered when disallowed")
  assert.equal(await introField.getByRole("button", { name: "Add ordered list" }).count(), 0, "ordered list must not be offered when disallowed")
  assert.equal(await introField.getByRole("button", { name: "Entry link" }).count(), 0, "entry link must not be offered when disabled")

  const xssPayload = `<img onerror=alert(1)> <script>window.__xssExecuted=true</script>`
  await introField.getByLabel("Text segment 1").fill(xssPayload)
  await introField.getByRole("button", { name: "Bold (segment 1)" }).click()
  await introField.getByRole("button", { name: "Italic (segment 1)" }).click()
  await introField.locator(".rt-preview-content", { hasText: "<img onerror=alert(1)>" }).waitFor()

  // Verify zero injected <img> or <script> elements in preview and zero script execution!
  const xssAudit = await page.evaluate(() => ({
    executed: Boolean(window.__xssExecuted),
    injectedImgs: document.querySelectorAll(".rt-preview-content img").length,
    injectedScripts: document.querySelectorAll(".rt-preview-content script").length,
  }))
  assert.deepEqual(xssAudit, { executed: false, injectedImgs: 0, injectedScripts: 0 })

  // 2. Author rich structured `body` (heading, paragraph with bold/italic + external HTTPS link, bullet list, ordered list).
  const bodyField = page.locator("#field__content__body")
  await bodyField.getByLabel("Text segment 1").fill("Introductory prose with <img onerror=alert(1)> safely rendered.")
  await bodyField.getByRole("button", { name: "External link" }).click()
  await bodyField.getByLabel("External link 2 text").fill("Official Guide")
  await bodyField.getByLabel("External link 2 URL").fill("https://example.com/guide")

  const bodyAddBar = bodyField.locator("> .rt-blocks > .rt-add-block-bar")
  await bodyAddBar.getByRole("button", { name: "Add heading" }).click()
  await bodyField.locator("> .rt-blocks > .rt-block-card").nth(1).getByLabel("Text segment 1").fill("Key Points")

  await bodyAddBar.getByRole("button", { name: "Add bullet list" }).click()
  await bodyField.locator("> .rt-blocks > .rt-block-card").nth(2).getByLabel("Text segment 1").fill("Bullet item one")

  await bodyAddBar.getByRole("button", { name: "Add ordered list" }).click()
  await bodyField.locator("> .rt-blocks > .rt-block-card").nth(3).getByLabel("Text segment 1").fill("Step one")

  // 3. Add a nested `rich_block` Part inside `sections`, put an INVALID href (`javascript:alert(1)`),
  // collapse the Part, submit, and assert auto-expand + inline RFC 6901 JSON Pointer error!
  const sections = page.locator('[data-composer-container="/content/sections"]')
  await sections.locator('button[data-part-kind-pick="rich_block"]').click()
  const richPart = sections.locator('[data-composer-part]').first()
  const richPartId = await richPart.getAttribute("data-part-id")
  await richPart.getByLabel("Section Heading", { exact: true }).fill("Appendix")
  await richPart.getByLabel("Text segment 1").fill("See details: ")
  await richPart.getByRole("button", { name: "External link" }).click()
  await richPart.getByLabel("External link 2 text").fill("Bad Link")
  await richPart.getByLabel("External link 2 URL").fill("javascript:alert(1)")

  // Collapse the Part before submitting to verify auto-expand on nested validation error!
  await richPart.locator('[data-part-control="header"]').click()
  assert.equal(await richPart.locator('[data-part-control="header"]').getAttribute("aria-expanded"), "false")

  await button(page, "Create entry").click()
  await page.locator(".entry-form-error-summary").waitFor()
  await page.locator(".entry-form-error-summary", { hasText: "/content/sections/0/value/content/blocks/0/children/1/href" }).waitFor()
  assert.equal(
    await richPart.locator('[data-part-control="header"]').getAttribute("aria-expanded"),
    "true",
    "collapsed Part containing nested validation error must auto-expand",
  )
  await richPart.getByRole("alert").filter({ hasText: /http:\/\/ or https:\/\// }).waitFor()

  // Fix invalid URL, save, reload, and verify exact structured JSON (zero HTML strings) & zero XSS!
  await richPart.getByLabel("External link 2 URL").fill("https://example.org/safe")
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Rich Safety Article”.").waitFor()
  const entryId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]

  await page.reload()
  await signIn(page, cred.token)
  await heading(page, "Edit Rich Safety Article")
  await page.locator("#field__content__intro .rt-preview-content", { hasText: "<img onerror=alert(1)>" }).waitFor()

  const saved = await apiJson(origin, cred.token, `entries/${entryId}`)
  assert.equal(saved.status, 200)
  assert.equal(saved.data.content.intro.version, 1)
  assert.equal(saved.data.content.intro.blocks[0].children[0].text, xssPayload)
  assert.deepEqual(saved.data.content.intro.blocks[0].children[0].marks, ["emphasis", "strong"])
  assert.equal(saved.data.content.sections[0].id, richPartId)
  assert.equal(saved.data.content.sections[0].value.content.blocks[0].children[1].href, "https://example.org/safe")

  const xssAfterReload = await page.evaluate(() => ({
    executed: Boolean(window.__xssExecuted),
    injectedImgs: document.querySelectorAll(".rt-preview-content img").length,
  }))
  assert.deepEqual(xssAfterReload, { executed: false, injectedImgs: 0 })
  await checkBrowserState(page, [cred.token])
})

test("Space-scoped Entry reference picker: reusable-Entry Parts, single & multiple entry_ref, rich_text entry_link, type filtering, and cross-Space isolation", async t => {
  const { page, origin, spaceA, spaceB, adminA, adminB, issue } = await setup(t, { production: false })
  const credA = issue(spaceA, adminA)
  const credB = issue(spaceB, adminB)

  const rootA = (await apiJson(origin, credA.token, "entries")).data.parent_id
  const rootB = (await apiJson(origin, credB.token, "entries")).data.parent_id

  // Seed nested /reusables folder in Space A containing a live reusable callout + an archived callout.
  const reusablesFolder = (await apiJson(origin, credA.token, "entries", {
    method: "POST",
    body: { parent_id: rootA, type_key: "index", slug: "reusables", title: "Reusables", content: { title: "Reusables" } },
  })).data
  const promoCallout = (await apiJson(origin, credA.token, "entries", {
    method: "POST",
    body: {
      parent_id: reusablesFolder.id,
      type_key: "callout",
      slug: "promo-callout",
      title: "Promo Callout",
      content: { tone: "promo", heading: "Launch Week", body: "Reusable callout copy." },
    },
  })).data
  const archivedCallout = (await apiJson(origin, credA.token, "entries", {
    method: "POST",
    body: {
      parent_id: reusablesFolder.id,
      type_key: "callout",
      slug: "old-callout",
      title: "Archived Callout",
      content: { tone: "info", heading: "Old", body: "Archived copy." },
    },
  })).data
  await apiJson(origin, credA.token, `entries/${archivedCallout.id}/archive`, {
    method: "POST",
    body: { expected_version: archivedCallout.version },
  })

  // Seed a regular article in Space A (not reusable, type_key = "article").
  const guideRes = await apiJson(origin, credA.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootA,
      type_key: "article",
      slug: "target-guide",
      title: "Target Guide",
      content: { title: "Target Guide", category: "news", reading_minutes: 3, featured: false, author: { name: "Alice" } },
    },
  })
  assert.equal(guideRes.status, 201, JSON.stringify(guideRes.data))
  const guideArticle = guideRes.data

  // Seed a reusable callout in Space B — must NEVER appear in Space A's picker!
  await apiJson(origin, credB.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootB,
      type_key: "callout",
      slug: "foreign-callout",
      title: "Foreign SpaceB Callout",
      content: { tone: "warning", heading: "Foreign", body: "Other Space" },
    },
  })

  // 1. Author a `reusable_article` using the Space-scoped Entry picker for both `featured_callout` and `reusable_ref` Part!
  await page.goto("/admin/entries/new")
  await signIn(page, credA.token)
  await heading(page, "New entry")

  await page.getByLabel("Content type").selectOption("reusable_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Article With Reusable")

  await page.locator('[data-field-pointer="/content/featured_callout"]').getByRole("button", { name: "Choose entry" }).click()
  const picker = page.locator("dialog.entry-picker-dialog")
  await picker.waitFor()
  await picker.getByText("Promo Callout", { exact: true }).waitFor()
  assert.equal(await picker.getByText("Target Guide").count(), 0, "non-reusable article must be filtered out")
  assert.equal(await picker.getByText("Archived Callout").count(), 0, "archived entry must be filtered out")
  assert.equal(await picker.getByText("Foreign SpaceB Callout").count(), 0, "other Space entry must never leak")
  await picker.getByRole("button", { name: /Promo Callout/ }).click()

  // Add a Paragraph and a Reusable Entry Part in `body`.
  const body = page.locator('[data-composer-container="/content/body"]')
  await body.locator('button[data-part-kind-pick="paragraph"]').click()
  await body.locator('[data-composer-part][data-part-kind="paragraph"]').getByLabel("Text", { exact: true }).fill("Lead paragraph")

  await body.locator('button[data-part-kind-pick="reusable_ref"]').click()
  const refPart = body.locator('[data-composer-part][data-part-kind="reusable_ref"]')
  await refPart.getByRole("button", { name: "Choose entry" }).click()
  await picker.waitFor()
  await picker.getByRole("button", { name: /Promo Callout/ }).click()

  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Article With Reusable”.").waitFor()
  const reusableArtId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]

  const savedReusable = await apiJson(origin, credA.token, `entries/${reusableArtId}`)
  assert.equal(savedReusable.data.content.featured_callout, promoCallout.id)
  assert.equal(savedReusable.data.content.body[1].kind, "reusable_ref")
  assert.deepEqual(savedReusable.data.content.body[1].value, { target_id: promoCallout.id })

  // 2. Author a `linked_article` (v2) with single `entry_ref`, list `entry_ref`, `rich_text` `entry_link`, and nested `group`/`ref_card`!
  await page.goto("/admin/entries/new")
  await signIn(page, credA.token)
  await heading(page, "New entry")
  await page.getByLabel("Content type").selectOption("linked_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Linked Knowledge")

  await page.locator('[data-field-pointer="/content/featured"]').getByRole("button", { name: "Choose entry" }).click()
  await picker.waitFor()
  await picker.getByText("Target Guide", { exact: true }).waitFor()
  assert.equal(await picker.getByText("Promo Callout").count(), 0, "callout must be filtered out when allowed_types=[article, linked_article]")
  await picker.getByRole("button", { name: /Target Guide/ }).click()

  await page.locator('[data-field-pointer="/content/related"]').getByRole("button", { name: "Add entry" }).click()
  await picker.waitFor()
  await picker.getByRole("button", { name: /Target Guide/ }).click()

  const rtBody = page.locator("#field__content__body")
  await rtBody.getByRole("button", { name: "Start rich text" }).click()
  await rtBody.getByLabel("Text segment 1").fill("Read next: ")
  await rtBody.getByRole("button", { name: "Entry link" }).click()
  await picker.waitFor()
  await picker.getByRole("button", { name: /Target Guide/ }).click()

  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Linked Knowledge”.").waitFor()
  const linkedId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]

  const savedLinked = await apiJson(origin, credA.token, `entries/${linkedId}`)
  assert.equal(savedLinked.data.content.featured, guideArticle.id)
  assert.deepEqual(savedLinked.data.content.related, [guideArticle.id])
  assert.equal(savedLinked.data.content.body.blocks[0].children[1].type, "entry_link")
  assert.equal(savedLinked.data.content.body.blocks[0].children[1].target_id, guideArticle.id)

  await checkBrowserState(page, [credA.token, credB.token])
})

test("360px phone production preview layout: mixed nested composition, rich text XSS safety, reusable reference, reorder, duplicate, undo/redo, save, reload, and zero horizontal overflow", async t => {
  const { page, origin, spaceA, adminA, issue } = await setup(t, { production: true })
  const cred = issue(spaceA, adminA)
  const rootA = (await apiJson(origin, cred.token, "entries")).data.parent_id

  // Seed a reusable callout for the 360px reusable reference flow.
  const callout = (await apiJson(origin, cred.token, "entries", {
    method: "POST",
    body: {
      parent_id: rootA,
      type_key: "callout",
      slug: "mobile-callout",
      title: "Mobile Callout",
      content: { tone: "info", heading: "Tip", body: "Fits 360px cleanly." },
    },
  })).data

  // 1. Mobile nested two-column layout page: add, reorder, duplicate, undo, redo, save, reload, zero overflow!
  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")
  await page.getByLabel("Content type").selectOption("layout_page")
  await page.getByLabel("Entry title", { exact: true }).fill("Mobile Nested Page")

  const body = page.locator('[data-composer-container="/content/body"]')
  await body.locator('> .composer-picker-primary button[data-part-kind-pick="heading"]').click()
  const hCard = body.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
  const hId = await hCard.getAttribute("data-part-id")
  await hCard.getByLabel("Text", { exact: true }).fill("Mobile Heading")

  await body.locator('> .composer-picker-primary button[data-part-kind-pick="columns"]').click()
  const cCard = body.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(1)
  const cId = await cCard.getAttribute("data-part-id")
  const leftCol = cCard.locator('[data-composer-container="/content/body/1/value/left"]')
  await leftCol.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]').click()
  await leftCol.getByLabel("Text", { exact: true }).fill("Left column on 360px")
  await checkBrowserState(page, [cred.token])

  // Keyboard move heading down, duplicate, undo, save!
  await page.locator(`[data-composer-part][data-part-id="${hId}"] > .composer-part-header [data-part-control="move-down"]`).click()
  await page.locator(`[data-composer-part][data-part-id="${hId}"] > .composer-part-header [data-part-control="duplicate"]`).click()
  await button(page, "Undo").click()
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Mobile Nested Page”.").waitFor()
  const layoutId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
  const savedLayout = await apiJson(origin, cred.token, `entries/${layoutId}`)
  assert.deepEqual(savedLayout.data.content.body.map(p => p.id), [cId, hId])
  await checkBrowserState(page, [cred.token])

  // 2. Mobile rich text with literal <img onerror=alert(1)> + zero overflow!
  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")
  await page.getByLabel("Content type").selectOption("rich_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Mobile Rich")
  await page.locator("#field__content__body").getByLabel("Text segment 1").fill("<img onerror=alert(1)> safe on 360px")
  await page.locator("#field__content__body .rt-preview-content", { hasText: "<img onerror=alert(1)>" }).waitFor()
  await checkBrowserState(page, [cred.token])
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Mobile Rich”.").waitFor()

  // 3. Mobile reusable reference picker + zero overflow!
  await page.goto("/admin/entries/new")
  await signIn(page, cred.token)
  await heading(page, "New entry")
  await page.getByLabel("Content type").selectOption("reusable_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Mobile Reusable")
  const rBody = page.locator('[data-composer-container="/content/body"]')
  await rBody.locator('button[data-part-kind-pick="reusable_ref"]').click()
  await rBody.getByRole("button", { name: "Choose entry" }).click()
  const picker = page.locator("dialog.entry-picker-dialog")
  await picker.waitFor()
  await checkBrowserState(page, [cred.token])
  await picker.getByRole("button", { name: /Mobile Callout/ }).click()
  await button(page, "Create entry").click()
  await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
  await page.getByText("Created “Mobile Reusable”.").waitFor()
  const rId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
  const savedR = await apiJson(origin, cred.token, `entries/${rId}`)
  assert.equal(savedR.data.content.body[0].value.target_id, callout.id)
  await checkBrowserState(page, [cred.token])
})
