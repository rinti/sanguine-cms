import assert from "node:assert/strict"
import { test } from "node:test"
import { setup, heading, button, signIn, checkBrowserState, apiJson, grantAction } from "./editor-fixture.mjs"

async function fixture(t, production = false) {
  const app = await setup(t, { production })
  const { page, origin, adminA, spaceA, issue } = app
  const admin = issue(spaceA, adminA).token
  async function request(path, method = "GET", body) {
    const { status, data } = await apiJson(origin, admin, "entries" + path, { method, body })
    assert.ok([200, 201].includes(status), JSON.stringify(data))
    return data
  }
  const create = (slug, props = {}) => request("", "POST", {
    slug, title: slug, type_key: "index", content: { title: slug }, ...props,
  })
  const publish = entry => request(`/${entry.id}/publish`, "POST", {
    expected_version: entry.version, revision_id: entry.draft_revision_id,
  })
  const grant = (user, action, add = true) => grantAction(origin, admin, { kind: "space", id: spaceA }, user, action, add)
  async function open(entry, token = admin, route = "edit") {
    await page.goto(`/admin/entries/${entry.id}/${route}`)
    await signIn(page, token)
    await button(page, route === "edit" ? "Refresh entry" : "Refresh history").waitFor()
  }
  return { ...app, admin, grant, open, request, create, publish }
}

const historyRow = (page, id) => page.locator(".revision-list li").filter({ has: page.getByText(id, { exact: true }) })
const historyLink = page => page.getByRole("link", { name: "History", exact: true })

async function confirm(page, action, id) {
  const modal = page.getByRole("dialog")
  await modal.getByText(id, { exact: true }).first().waitFor()
  assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await button(modal, "Confirm " + action).click()
  await modal.waitFor({ state: "hidden" })
}

test("author restrictions, publisher confirmation, concurrent edit and live capability revocation", async t => {
  const { page, open, grant, create, request, authorA, viewerA, spaceA, issue, origin } = await fixture(t)
  const entry = await create("story")
  const draft = entry.draft_revision_id
  for (const action of ["view_draft", "edit_any"]) await grant(authorA, action)
  for (const action of ["view_draft", "publish"]) await grant(viewerA, action)
  const author = issue(spaceA, authorA).token
  const publisher = issue(spaceA, viewerA).token
  await open(entry, author)
  await page.getByText(/need Publish permission/).waitFor()
  for (const label of ["Publish", "Withdraw"]) assert.equal(await button(page, label).isDisabled(), true)
  assert.equal((await apiJson(origin, author, `entries/${entry.id}/publish`, {
    method: "POST", body: { expected_version: entry.version, revision_id: draft },
  })).status, 403)

  const other = await page.context().browser().newPage({ baseURL: origin })
  other.setDefaultTimeout(7000)
  await other.goto(`/admin/entries/${entry.id}/edit`)
  await signIn(other, publisher)
  await button(other, "Publish").click()
  await other.keyboard.press("Escape")
  assert.equal(await button(other, "Publish").evaluate(el => el === document.activeElement), true)
  await button(other, "Publish").click()
  await page.getByLabel("Entry title", { exact: true }).fill("Changed elsewhere")
  await button(page, "Save draft").click()
  await page.getByText(/Draft saved/).waitFor()
  await confirm(other, "publish", draft)
  await other.getByRole("alert").filter({ hasText: "Version conflict" }).waitFor()
  const latest = await request("/" + entry.id)
  assert.equal(latest.published_revision_id, null)
  await button(other, "Refresh entry").click()
  await heading(other, "Edit Changed elsewhere")
  await button(other, "Publish").click()
  await confirm(other, "publish", latest.draft_revision_id)
  await other.getByText(/Published revision .*\.$/).waitFor()
  assert.equal((await request("/" + entry.id)).published_revision_id, latest.draft_revision_id)
  await historyLink(other).click()
  await other.getByText(/need edit permission/).waitFor()
  assert.equal(await button(historyRow(other, draft), "Restore as draft").isDisabled(), true)
  await other.getByRole("link", { name: "Edit draft" }).click()
  await button(other, "Withdraw").click()
  await grant(viewerA, "publish", false)
  await confirm(other, "withdraw", latest.draft_revision_id)
  await other.getByRole("alert").filter({ hasText: "Permission denied" }).waitFor()
  await button(other, "Refresh entry").click()
  await other.getByText(/need Publish permission/).waitFor()
  assert.equal(await button(other, "Withdraw").isDisabled(), true)
  assert.equal((await request("/" + entry.id)).published_revision_id, latest.draft_revision_id)
  await grant(viewerA, "publish")
  await button(other, "Refresh entry").click()
  await button(other, "Withdraw").click()
  await confirm(other, "withdraw", latest.draft_revision_id)
  assert.equal((await request("/" + entry.id)).published_revision_id, null)
  await other.close()

  await open(entry, author, "history")
  await button(historyRow(page, draft), "Restore as draft").click()
  await grant(authorA, "edit_any", false)
  await confirm(page, "restore", draft)
  await page.getByRole("alert").filter({ hasText: "Permission denied" }).waitFor()
  await button(page, "Refresh history").click()
  await page.getByText(/need edit permission/).waitFor()
  assert.equal((await request("/" + entry.id)).draft_revision_id, latest.draft_revision_id)
  await button(page, "Switch Space").click()
  await page.getByLabel("Personal credential", { exact: true }).waitFor()
  assert.ok(!page.url().includes(entry.id))
  assert.equal(await page.getByText(draft, { exact: true }).count(), 0)
})

for (const production of [false, true]) {
  test(`inspect, compare across pages, restore over conflict and withdraw at ${production ? 360 : 1366}px`, async t => {
    const { page, admin, open, request, create, publish } = await fixture(t, production)
    const attack = '<img src=x onerror=alert(1)>'
    const part = (id, text) => ({ id, kind: "paragraph", value: { text } })
    const original = await create("layout", { type_key: "layout_page", content: {
      title: "Page", body: [part("first", attack), part("second", "Second"), part("gone", "Old")],
    } })
    const source = original.draft_revision_id
    const path = "/" + original.id
    const content = { title: "Page", body: [part("second", "Second"), part("first", "Updated"), part("new", "New")] }
    const save = entry => request(path + "/draft", "PUT", { expected_version: entry.version, content })
    let draft = original
    for (let i = 0; i < 10; i++) draft = await save(draft)
    const live = await publish(draft)
    const target = live.published_revision_id
    await open(live)
    await page.getByText(/Last updated/).waitFor()
    assert.equal(await button(page, "Publish").isDisabled(), true)
    const title = page.getByLabel("Entry title", { exact: true })
    await title.fill("Uncommitted")
    assert.equal(await button(page, "Withdraw").isDisabled(), true)
    await historyLink(page).click()
    await button(page, "Stay on page").click()
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    assert.equal(await title.inputValue(), "Uncommitted")
    if (production) {
      await historyLink(page).click()
      await button(page, "Leave without saving").click()
    } else {
      await title.fill(live.title)
      assert.equal(await title.inputValue(), live.title)
      await page.getByText("No unsaved changes").waitFor()
      await historyLink(page).click()
    }
    await page.waitForURL(`**/entries/${original.id}/history`)
    const row = historyRow(page, target)
    await row.getByText("Draft", { exact: true }).waitFor()
    await row.getByText("Live", { exact: true }).waitFor()
    assert.equal(await page.locator(".revision-list li").count(), 10)
    await button(page, "Older revisions").click()
    const old = historyRow(page, source)
    await button(old, "Inspect").click()
    const inspection = page.getByRole("region", { name: "Revision inspection" })
    await inspection.getByText(attack, { exact: false }).waitFor()
    assert.equal(await inspection.locator("img").count(), 0)
    await button(page, "Close inspection").click()
    await page.getByRole("radio", { name: "From " + source }).check()
    await button(page, "Compare").click()
    await heading(page, "Revision comparison")
    for (const text of ["Moved Part first", "Moved Part second", "Added Part new", "Removed Part gone", "Edited Part first", attack, "Updated"]) {
      await inspection.getByText(text, { exact: false }).first().waitFor()
    }
    assert.equal(await inspection.locator("img").count(), 0)
    await checkBrowserState(page, [admin])
    await button(old, "Restore as draft").click()
    await page.getByRole("dialog").getByText(target, { exact: true }).first().waitFor()
    const competing = await save(live)
    await confirm(page, "restore", source)
    await page.getByRole("alert").filter({ hasText: "Version conflict" }).waitFor()
    await button(page, "Refresh history").click()
    await heading(page, "Revision comparison")
    await inspection.getByText(target, { exact: true }).waitFor()
    await button(old, "Restore as draft").click()
    await page.getByRole("dialog").getByText(competing.draft_revision_id, { exact: true }).waitFor()
    await confirm(page, "restore", source)
    await page.getByText(/as new draft/).waitFor()
    const restored = await request(path)
    assert.equal(restored.version, competing.version + 1)
    assert.equal(restored.published_revision_id, target)
    assert.notEqual(restored.draft_revision_id, source)
    assert.deepEqual(restored.content, original.content)
    await historyRow(page, restored.draft_revision_id).getByText(/Restored from/).waitFor()
    await page.getByRole("link", { name: "Edit draft" }).click()
    await page.getByText("Unpublished changes", { exact: true }).waitFor()
    await checkBrowserState(page, [admin])
    await button(page, "Withdraw").click()
    await confirm(page, "withdraw", target)
    await page.getByText(/Withdrew revision/).waitFor()
    const withdrawn = await request(path)
    assert.equal(withdrawn.published_revision_id, null)
    assert.equal(withdrawn.draft_revision_id, restored.draft_revision_id)
    await checkBrowserState(page, [admin])
  })
}

test("withdrawal explains published descendants and required live references", async t => {
  const { page, open, create, publish, request } = await fixture(t)
  const entry = await publish(await create("guides"))
  const child = await publish(await create("child", { parent_id: entry.id }))
  await open(entry)
  await button(page, "Withdraw").click()
  await confirm(page, "withdraw", entry.published_revision_id)
  await page.getByRole("alert").filter({ hasText: "Published descendants" }).waitFor()
  await request(`/${child.id}/withdraw`, "POST", {
    expected_version: child.version, revision_id: child.published_revision_id,
  })
  await button(page, "Refresh entry").click()
  await button(page, "Withdraw").click()
  await confirm(page, "withdraw", entry.published_revision_id)
  assert.equal((await request("/" + entry.id)).published_revision_id, null)
  const target = await publish(await create("target", { type_key: "article", content: {
    title: "Target", category: "news", reading_minutes: 3, featured: false, author: { name: "Ada", verified: true },
  } }))
  await publish(await create("source", { type_key: "linked_article", content: {
    title: "Links", sections: [{ kind: "ref_card", value: { entry: target.id } }],
  } }))
  await open(target)
  await button(page, "Withdraw").click()
  await confirm(page, "withdraw", target.published_revision_id)
  await page.getByRole("alert").filter({ hasText: "Another live entry requires" }).waitFor()
  assert.equal((await request("/" + target.id)).published_revision_id, target.published_revision_id)
})

test("publish a composed draft, compare a saved reorder with live and restore the published revision", async t => {
  const { page, admin, request } = await fixture(t)
  await page.goto("/admin/entries/new")
  await signIn(page, admin)
  await page.getByLabel("Content type").selectOption("layout_page")
  await page.getByLabel("Entry title", { exact: true }).fill("Guide")
  const body = page.locator('[data-composer-container="/content/body"]')
  const paragraphs = body.locator('[data-part-kind="paragraph"]')
  for (const text of ["First", "Second"]) {
    await body.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]').click()
    await paragraphs.last().getByLabel("Text", { exact: true }).fill(text)
  }
  await button(page, "Create entry").click()
  await heading(page, "Edit Guide")
  const path = "/" + page.url().split("/").at(-2)
  const original = await request(path)
  const source = original.draft_revision_id
  await button(page, "Publish").click()
  await confirm(page, "publish", source)
  await paragraphs.last().locator('[data-part-control="move-up"]').click()
  await paragraphs.first().getByLabel("Text", { exact: true }).fill("Revised")
  await button(page, "Save draft").click()
  await page.getByText(/Draft saved/).waitFor()
  const changed = await request(path)
  assert.equal(changed.published_revision_id, source)
  assert.notEqual(changed.draft_revision_id, source)
  await historyLink(page).click()
  await button(page, "Compare").click()
  await heading(page, "Revision comparison")
  assert.equal(await page.locator(".revision-change.moved").count(), 2)
  await page.getByText('"Revised"', { exact: true }).waitFor()
  await button(historyRow(page, source), "Restore as draft").click()
  await confirm(page, "restore", source)
  const restored = await request(path)
  assert.deepEqual(restored.content, original.content)
  assert.equal(restored.published_revision_id, source)
  await page.getByRole("link", { name: "Edit draft" }).click()
  await button(page, "Withdraw").click()
  await confirm(page, "withdraw", source)
  assert.equal((await request(path)).published_revision_id, null)
})
