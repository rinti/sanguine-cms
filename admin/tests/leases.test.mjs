import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { setup, button, signIn, checkBrowserState, apiJson, grantAction } from "./editor-fixture.mjs"

const title = page => page.getByLabel("Entry title", { exact: true })
const paragraph = page => page.locator('[data-part-kind="paragraph"]').getByLabel("Text", { exact: true })
const held = page => page.getByText(/You hold the edit lock until/).waitFor()
const lost = page => page.locator(".edit-lock").getByText(/Lock lost/).waitFor()
const history = page => page.getByRole("link", { name: "History", exact: true })

async function fixture(t) {
  const app = await setup(t, { production: true })
  const { page, origin, adminA, spaceA, issue } = app
  const admin = issue(spaceA, adminA).token
  const seeded = await apiJson(origin, admin, "entries", {
    method: "POST",
    body: {
      slug: "guide", title: "Guide", type_key: "layout_page",
      content: { title: "Guide", body: [{ id: "intro", kind: "paragraph", value: { text: "First" } }] },
    },
  })
  assert.equal(seeded.status, 201)
  const path = "entries/" + seeded.data.id
  async function read(suffix = "", token = admin) {
    const result = await apiJson(origin, token, path + suffix)
    assert.equal(result.status, 200)
    return result.data
  }
  async function open(target = page, token = admin) {
    await target.goto("/admin/" + path + "/edit")
    await signIn(target, token)
  }
  return { ...app, admin, open, read, path }
}

test("two sessions, confirmed admin takeover at 360px, failed save and version check on retry", async t => {
  const { page, open, read, origin, admin, issue, spaceA, authorA } = await fixture(t)
  for (const action of ["view_draft", "edit_any"]) {
    await grantAction(origin, admin, { kind: "space", id: spaceA }, authorA, action)
  }
  const author = issue(spaceA, authorA).token
  const writer = await page.context().browser().newPage({ baseURL: origin })
  writer.setDefaultTimeout(7000)
  await open(writer, author)
  await held(writer)
  await title(writer).fill("Local title")
  await paragraph(writer).fill("Keep this paragraph")

  await open()
  const banner = page.locator(".edit-lock").getByRole("alert")
  await banner.getByText("Remy Author", { exact: true }).waitFor()
  const status = await read("/lease")
  assert.equal(status.held_by_me, false)
  assert.equal(await banner.locator("time").getAttribute("datetime"), new Date(status.expires_at_ms).toISOString())
  assert.equal(await title(page).isDisabled(), true)
  assert.equal(await paragraph(page).isDisabled(), true)
  assert.equal(await button(page, "Save draft").count(), 0)
  await button(page, "Retry lock").click()
  await button(page, "Take over lock").click()
  await page.keyboard.press("Escape")
  assert.equal((await read("/lease", author)).held_by_me, true)
  await button(page, "Take over lock").click()
  await checkBrowserState(page, [admin, author])
  await button(page, "Confirm takeover").click()
  await held(page)
  assert.equal((await read("/lease")).held_by_me, true)

  await button(writer, "Save draft").click()
  await lost(writer)
  await writer.locator(".edit-lock").getByText("Alice Admin", { exact: true }).waitFor()
  assert.equal(await button(writer, "Take over lock").count(), 0)
  assert.equal(await title(writer).isDisabled(), true)
  await history(writer).click()
  await button(writer, "Stay on page").click()
  await writer.getByRole("dialog").waitFor({ state: "hidden" })
  assert.equal((await read()).version, 1)
  await title(page).fill("Admin change")
  await button(page, "Save draft").click()
  await page.getByText(/Draft saved/).waitFor()
  await exitAndCheck(page, history(page), read)

  await button(writer, "Retry lock").click()
  await held(writer)
  await writer.getByText("Version conflict (409)").waitFor()
  assert.equal(await button(writer, "Save draft").isDisabled(), true)
  assert.equal(await title(writer).inputValue(), "Local title")
  assert.equal(await paragraph(writer).inputValue(), "Keep this paragraph")
  await button(writer, "Keep my edits on latest version").click()
  await writer.getByText(/Rebased onto version 2/).waitFor()
  await button(writer, "Save draft").click()
  await writer.getByText("Draft saved (version 3).").waitFor()
  assert.equal((await read()).content.body[0].value.text, "Keep this paragraph")
})

test("switching Space during a version conflict releases the lease and clears local edits", async t => {
  const { page, open, read, origin, admin, path, spaceB, adminB, issue } = await fixture(t)
  const other = issue(spaceB, adminB).token
  await open()
  await held(page)
  const initial = await read()
  const localTitle = "<em>Local title</em>"
  const localPart = "<strong>Unsent paragraph</strong>"
  await title(page).fill(localTitle)
  await paragraph(page).fill(localPart)
  const saved = await apiJson(origin, admin, path + "/draft", {
    method: "PUT",
    body: { expected_version: initial.version, title: "Other tab", content: initial.content },
  })
  assert.equal(saved.status, 200)
  await button(page, "Save draft").click()
  await page.getByText("Version conflict (409)").waitFor()
  assert.equal(await title(page).inputValue(), localTitle)
  assert.equal(await paragraph(page).inputValue(), localPart)
  await checkBrowserState(page, [admin, localTitle, localPart])

  await exitAndCheck(page, button(page, "Switch Space"), read)
  await signIn(page, other)
  await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor()
  assert.equal(await page.locator(".entry-form-conflict").count(), 0)
  const privateValues = [initial.id, initial.draft_revision_id, localTitle, localPart, "Other tab"]
  const screen = await page.locator("body").innerText()
  for (const value of privateValues) assert.ok(!screen.includes(value))
  await checkBrowserState(page, [admin, other, ...privateValues])
  assert.equal((await read()).draft_revision_id, saved.data.draft_revision_id)
})

test("heartbeat renews the generation, expiry preserves composer edits and retry claims a fresh lock", async t => {
  const { page, open, read, path, dbPath } = await fixture(t)
  await page.clock.install()
  await open()
  await held(page)
  await paragraph(page).fill("Waiting for a new lock")
  const first = await read("/lease")
  const heartbeat = page.waitForResponse(response => response.url().endsWith(path + "/lease") &&
    response.request().method() === "POST")
  await page.clock.fastForward(61_000)
  const renewal = await heartbeat
  assert.equal(renewal.status(), 200)
  assert.equal(renewal.request().postDataJSON().lease_generation, first.lease_generation)
  const renewed = await renewal.json()
  assert.equal(renewed.lease_generation, first.lease_generation)
  assert.ok(renewed.expires_at_ms > first.expires_at_ms)
  await page.locator('time[datetime="' + new Date(renewed.expires_at_ms).toISOString() + '"]').waitFor()

  // Age the disposable server row and wake the browser after the deadline.
  const db = new DatabaseSync(dbPath)
  try {
    assert.equal(db.prepare("UPDATE entry_leases SET acquired_at_ms=1, expires_at_ms=120001 WHERE lease_generation=?")
      .run(first.lease_generation).changes, 1)
  } finally {
    db.close()
  }
  await page.clock.fastForward(121_000)
  await lost(page)
  assert.equal(await paragraph(page).isDisabled(), true)
  assert.equal(await paragraph(page).inputValue(), "Waiting for a new lock")
  assert.equal((await read("/lease")).active, false)
  await page.clock.setSystemTime(Date.now())
  await button(page, "Retry lock").click()
  await held(page)
  assert.notEqual((await read("/lease")).lease_generation, first.lease_generation)
  await button(page, "Save draft").click()
  await page.getByText("Draft saved (version 2).").waitFor()
  assert.equal((await read()).content.body[0].value.text, "Waiting for a new lock")
})

test("offline and reconnect recover the same lease without dropping unsaved form or Part input", async t => {
  const { page, open, read } = await fixture(t)
  await open()
  await held(page)
  const before = await read("/lease")
  await title(page).fill("Offline changes")
  await paragraph(page).fill("Still here")
  await page.context().setOffline(true)
  await lost(page)
  assert.equal(await title(page).isDisabled(), true)
  assert.equal(await button(page, "Refresh entry").isDisabled(), true)
  await page.getByText("Unsaved changes", { exact: true }).waitFor()
  await page.context().setOffline(false)
  await button(page, "Retry lock").click()
  await held(page)
  assert.equal((await read("/lease")).lease_generation, before.lease_generation)
  assert.equal(await title(page).inputValue(), "Offline changes")
  assert.equal(await paragraph(page).inputValue(), "Still here")
  await button(page, "Save draft").click()
  await page.getByText(/Draft saved/).waitFor()
  const saved = await read()
  assert.equal(saved.title, "Offline changes")
  assert.equal(saved.content.body[0].value.text, "Still here")
})

async function exitAndCheck(page, action, read) {
  const current = await read("/lease")
  const response = page.waitForResponse(res => res.url().endsWith("/lease") && res.request().method() === "DELETE")
  await action.click()
  const released = await response
  assert.equal(released.request().postDataJSON().lease_generation, current.lease_generation)
  assert.equal(released.status(), 200)
  assert.equal((await read("/lease")).active, false)
}

test("sign out and Space switch release the holder generation, viewers never acquire", async t => {
  const { page, open, read, admin, origin, spaceA, issue, viewerA } = await fixture(t)
  for (const action of ["Sign out", "Switch Space"]) {
    await open()
    await held(page)
    await exitAndCheck(page, button(page, action), read)
    await page.getByLabel("Personal credential", { exact: true }).waitFor()
  }
  await grantAction(origin, admin, { kind: "space", id: spaceA }, viewerA, "view_draft")
  const methods = []
  page.on("request", req => { if (req.url().endsWith("/lease")) methods.push(req.method()) })
  const status = page.waitForResponse(res => res.url().endsWith("/lease"))
  await open(page, issue(spaceA, viewerA).token)
  assert.equal((await status).status(), 200)
  await page.getByText(/Read-only view/).waitFor()
  assert.deepEqual(methods, ["GET"])
  assert.equal((await read("/lease")).active, false)
})

test("failed heartbeat stops edits until a successful version check", async t => {
  const { page, open, path, read } = await fixture(t)
  await page.clock.install()
  await open()
  await held(page)
  await title(page).fill("Pending change")
  await page.route("**/" + path + "/lease", route => route.abort(), { times: 1 })
  await page.clock.fastForward(61_000)
  await lost(page)
  await page.route("**/" + path, route => route.abort(), { times: 1 })
  await button(page, "Retry lock").click()
  await lost(page)
  assert.equal(await title(page).isDisabled(), true)
  assert.equal(await button(page, "Save draft").count(), 0)
  assert.equal((await read()).version, 1)
  await button(page, "Retry lock").click()
  await held(page)
  assert.equal(await title(page).inputValue(), "Pending change")
  await button(page, "Save draft").click()
  await page.getByText(/Draft saved/).waitFor()
  assert.equal((await read()).title, "Pending change")
})

test("an Entry administrator without edit rights can clear a lock but cannot edit", async t => {
  const { page, open, read, path, admin, origin, spaceA, issue, viewerA } = await fixture(t)
  for (const action of ["view_draft", "admin"]) {
    await grantAction(origin, admin, { kind: "entry", id: path.split("/")[1] }, viewerA, action)
  }
  assert.equal((await apiJson(origin, admin, path + "/lease", { method: "POST", body: {} })).status, 200)
  await open(page, issue(spaceA, viewerA).token)
  await button(page, "Take over lock").click()
  await page.getByRole("dialog").getByText(/without granting you edit access/).waitFor()
  await button(page, "Confirm takeover").click()
  await page.locator(".edit-lock").waitFor({ state: "hidden" })
  await page.getByText(/Checking edit lock/).waitFor({ state: "hidden" })
  assert.equal((await read("/lease")).active, false)
  assert.equal(await title(page).isDisabled(), true)
  assert.equal(await button(page, "Save draft").count(), 0)
})
