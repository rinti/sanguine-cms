import assert from "node:assert/strict"
import { test } from "node:test"
import { apiJson, button, checkBrowserState, grantAction, setup, signIn } from "./editor-fixture.mjs"

async function fixture(t, width = 1366) {
  const app = await setup(t, { production: true })
  const { page, origin, adminA, spaceA, issue, cli } = app
  await page.setViewportSize({ width, height: width === 360 ? 740 : 850 })
  const admin = issue(spaceA, adminA).token
  const service = cli("identity", "provision", "--space", spaceA, "--kind", "service", "--name", "Public site")
  const delivery = issue(spaceA, service, 300, "delivery").token
  const published = async id => {
    const response = await fetch(origin + "/v1/delivery/entries/" + id, { headers: { Authorization: "Bearer " + delivery } })
    assert.equal(response.status, 200)
    return response.json()
  }
  async function request(path, method = "GET", body) {
    const { status, data } = await apiJson(origin, admin, path, { method, body })
    assert.ok([200, 201].includes(status), JSON.stringify(data))
    return data
  }
  const folder = await request("folders", "POST", { name: "Editorial" })
  const png = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 600
    canvas.height = 240
    const ctx = canvas.getContext("2d")
    for (const [i, color] of ["red", "green", "blue"].entries()) {
      ctx.fillStyle = color
      ctx.fillRect(i * 200, 0, 200, 240)
    }
    return canvas.toDataURL().split(",")[1]
  }), "base64")
  async function upload(filename, mime = "image/png", body = png) {
    const params = new URLSearchParams({ folder_id: folder.id, filename, alt_text: "Library description" })
    const response = await fetch(origin + "/v1/manage/assets?" + params, {
      method: "POST", headers: { Authorization: "Bearer " + admin, "Content-Type": mime }, body,
    })
    assert.equal(response.status, 201)
    return response.json()
  }
  const first = await upload("bands.png")
  await page.addInitScript(() => {
    window.urls = new Set()
    const { createObjectURL, revokeObjectURL } = URL
    URL.createObjectURL = blob => {
      const url = createObjectURL(blob)
      window.urls.add(url)
      return url
    }
    URL.revokeObjectURL = url => {
      window.urls.delete(url)
      revokeObjectURL(url)
    }
  })
  const variants = []
  page.on("request", req => {
    if (req.url().includes("/variants/")) variants.push(req.headers().authorization === "Bearer " + admin)
  })
  return { ...app, admin, first, folder, request, upload, published, png, variants }
}

async function pick(page, trigger, name) {
  await trigger.press("Enter")
  const modal = page.getByRole("dialog", { name: "Select media" })
  await button(modal, name).waitFor()
  assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth && el.contains(document.activeElement)), true)
  assert.equal(await button(modal, "print.pdf").count(), 0)
  await modal.getByLabel("Search media").fill(name)
  await button(modal, name).waitFor()
  for (let i = 0; i < 10; i++) {
    if (await button(modal, name).evaluate(el => el === document.activeElement)) break
    await page.keyboard.press("Tab")
  }
  assert.ok(await button(modal, name).evaluate(el => el.matches(":focus-visible")))
  await page.keyboard.press("Enter")
  await modal.waitFor({ state: "hidden" })
}

async function publish(page) {
  await button(page, "Publish").click()
  await button(page, "Confirm publish").click()
  await page.getByText(/Published revision .*\.$/).waitFor()
}

async function centerPixel(locator) {
  return locator.evaluate(async el => {
    if (el instanceof HTMLImageElement) await el.decode()
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext("2d")
    ctx.drawImage(el, 0, 0, 1, 1)
    return [...ctx.getImageData(0, 0, 1, 1).data]
  })
}

for (const width of [1366, 360]) {
  test(`keyboard media picker, draft isolation, usage, release and focal previews at ${width}px`, async t => {
    const { admin, first, page, request, upload, published, png, variants } = await fixture(t, width)
    const second = await upload("replacement.png")
    await upload("print.pdf", "application/pdf", Buffer.from("%PDF-1.7\n%%EOF\n"))
    await request("assets/" + second.id, "PATCH", { version: second.version, public_release: true })
    await page.goto("/admin/media")
    await signIn(page, admin)
    const card = page.locator(`[data-asset-id="${first.id}"]`)
    await card.click()
    const target = button(page, "Adjust focal point")
    const saved = page.getByRole("img", { name: "Saved thumb preview" })
    assert.ok((await centerPixel(saved))[1] > 100)
    const initialUrl = await saved.getAttribute("src")
    assert.match(initialUrl, /^blob:/)
    await target.scrollIntoViewIfNeeded()
    const rect = await target.boundingBox()
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width * .9, rect.y + rect.height * .25, { steps: 4 })
    await page.mouse.up()
    const liveCrop = page.getByRole("img", { name: "Live thumb preview" })
    assert.ok((await centerPixel(liveCrop))[2] > 240)
    await target.press("ArrowRight")
    await target.press("ArrowUp")
    await page.getByText("Public release · Off").waitFor()
    await page.getByLabel("Allow public release").check()
    await button(page, "Save metadata").click()
    await page.getByText("Public release · On").waitFor()
    assert.ok((await centerPixel(saved))[2] > 240)
    assert.notEqual(await saved.getAttribute("src"), initialUrl)
    assert.equal(await page.evaluate(url => window.urls.has(url), initialUrl), false)
    const latest = await request("assets/" + first.id)
    assert.equal(latest.version, first.version + 1)
    assert.ok(Math.abs(latest.focal_x - .91) < .01 && Math.abs(latest.focal_y - .24) < .01)
    assert.equal(latest.public_release, true)
    await page.getByLabel("Preview variant").selectOption("card")
    await page.getByRole("img", { name: "Saved card preview" }).waitFor()
    await checkBrowserState(page, [admin])

    await page.getByRole("link", { name: "Content", exact: true }).click()
    await page.waitForFunction(() => window.urls.size === 0)
    await button(page, "New entry").click()
    await page.getByLabel("Content type").selectOption("rich_article")
    await page.getByLabel("Entry title", { exact: true }).fill("Color study")
    const cover = page.getByRole("group", { name: "Cover image" })
    const doc = page.getByRole("group", { name: "Document", exact: true })
    const dialog = page.getByRole("dialog", { name: "Select media" })
    await button(doc, "Select media").press("Enter")
    await button(dialog, "print.pdf").waitFor()
    assert.equal(await button(dialog, "bands.png").count(), 0)
    await page.keyboard.press("Escape")
    assert.equal(await button(doc, "Select media").evaluate(el => el === document.activeElement), true)
    await button(cover, "Select media").click()
    const file = dialog.getByLabel("Upload and select")
    await file.setInputFiles({ name: "bad.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7") })
    await dialog.getByRole("alert").waitFor()
    await file.setInputFiles({ name: "inline.png", mimeType: "image/png", buffer: png })
    await cover.getByText(/inline.png/).waitFor()
    await cover.getByText("Alternative text required.").waitFor()
    assert.deepEqual(await cover.locator("select option").allTextContents(), ["No preference (preview card)", "card", "hero"])
    await button(cover, "Remove media").click()
    const sections = page.locator('[data-composer-container="/content/sections"]')
    await sections.locator('[data-part-kind-pick="image"]').press("Enter")
    // The composer restores keyboard focus on the next frame after insertion.
    await sections.locator('[data-part-control="header"]:focus').waitFor()
    await pick(page, button(sections, "Select media"), "bands.png")
    const alt = sections.getByLabel("Alt text for this use")
    assert.equal(await alt.inputValue(), "Library description")
    await alt.fill("Bands in a Part")
    await sections.getByLabel("Image variant").selectOption("card")
    const body = page.locator("#field__content__body")
    await pick(page, button(body, "Add image"), "bands.png")
    await body.getByLabel("Alt text for this use").fill("Bands in body")
    await body.getByLabel("Image variant").selectOption("hero")
    await body.locator('.rt-preview-content img[alt="Bands in body"][src^="blob:"]').waitFor()
    await checkBrowserState(page, [admin])
    await button(page, "Create entry").click()
    await page.waitForURL(/\/entries\/[^/]+\/edit$/)
    const id = page.url().split("/").at(-2)
    await publish(page)
    const before = await published(id)
    assert.equal(before.content.sections[0].value.image.alt_text, "Bands in a Part")
    assert.equal(before.content.sections[0].value.image.preset, "card")
    assert.equal(before.content.body.blocks.at(-1).alt_text, "Bands in body")
    assert.equal(before.content.body.blocks.at(-1).preset, "hero")
    assert.equal(before.content.body.blocks.at(-1).asset_id, first.id)
    await pick(page, button(sections, "Replace media"), "replacement.png")
    await pick(page, button(body, "Replace media"), "replacement.png")
    await button(page, "Save draft").click()
    await page.getByText(/Draft saved/).waitFor()
    assert.deepEqual(await published(id), before)
    assert.equal((await request("entries/" + id)).content.sections[0].value.image.asset_id, second.id)
    await page.getByRole("link", { name: "Media", exact: true }).click()
    await card.click()
    const usage = page.getByRole("region", { name: "Active usage" })
    await usage.getByText("/sections/0/value/image").waitFor()
    await usage.getByText("/body/blocks/1/asset_id").waitFor()
    assert.equal(await usage.getByText("Published", { exact: true }).count(), 2)
    await button(page, "Archive asset").click()
    await button(page, "Confirm archive").click()
    await page.getByText(/Archive blocked \(409\)/).waitFor()
    await checkBrowserState(page, [admin])
    await usage.getByRole("link", { name: "Color study" }).first().click()
    await publish(page)
    const after = await published(id)
    assert.equal(after.content.sections[0].value.image.asset_id, second.id)
    assert.equal(after.content.body.blocks.at(-1).asset_id, second.id)
    assert.ok(variants.length > 0 && variants.every(Boolean))
    await button(page, "Switch Space").click()
    await page.waitForFunction(() => window.urls.size === 0)
  })
}

test("restricted folder and Entry permissions protect previews, release and hidden usage", async t => {
  const { page, first, folder, admin, origin, request, spaceA, authorA, viewerA, issue } = await fixture(t)
  const entry = await request("entries", "POST", {
    title: "Hidden draft", slug: "hidden", type_key: "rich_article",
    content: { title: "Hidden draft", cover: first.id, body: { version: 1, blocks: [] } },
  })
  const scope = { kind: "space", id: spaceA }
  for (const action of ["view_draft", "edit_any"]) await grantAction(origin, admin, scope, authorA, action)
  await grantAction(origin, admin, { kind: "folder", id: folder.id }, viewerA, "media")
  await page.goto(`/admin/entries/${entry.id}/edit`)
  await signIn(page, issue(spaceA, authorA).token)
  const cover = page.getByRole("group", { name: "Cover image" })
  await cover.getByRole("alert").filter({ hasText: "unavailable" }).waitFor()
  assert.equal(await cover.locator("img").count(), 0)
  assert.equal(await page.getByText(/bands.png|Library description/).count(), 0)
  await button(cover, "Replace media").click()
  const modal = page.getByRole("dialog", { name: "Select media" })
  await modal.getByText(/No accessible folders/).waitFor()
  assert.equal(await modal.locator('input[type="file"]').count(), 0)
  await button(modal, "Cancel").click()
  await page.getByLabel("Entry title", { exact: true }).fill("Changed")
  await button(page, "Save draft").click()
  await cover.getByText(/Replace it or check your folder access/).waitFor()
  assert.equal((await request("entries/" + entry.id)).content.cover, first.id)
  await button(page, "Switch Space").click()
  await signIn(page, issue(spaceA, viewerA).token)
  await page.getByRole("link", { name: "Media", exact: true }).click()
  await page.locator(`[data-asset-id="${first.id}"]`).click()
  await page.getByText(/No visible references/).waitFor()
  assert.equal(await page.getByLabel("Allow public release").isDisabled(), true)
  await button(page, "Archive asset").click()
  await button(page, "Confirm archive").click()
  await page.getByText(/Archive blocked \(409\)/).waitFor()
  assert.equal(await page.getByText(entry.id).count(), 0)
  assert.equal(await page.getByText("Hidden draft").count(), 0)

  const target = button(page, "Adjust focal point")
  await page.locator(".focal-target:enabled").waitFor()
  await target.press("ArrowRight")
  await request("assets/" + first.id, "PATCH", { version: first.version, focal_x: .3 })
  await button(page, "Save metadata").click()
  await page.getByText(/Version conflict/).waitFor()
  await button(page, "Reload latest version").click()
  await page.getByText("X 30%, Y 50%").waitFor()
  await page.locator(".focal-target:enabled").waitFor()
  await target.press("ArrowRight")
  await button(page, "Save metadata").click()
  await page.getByText("Metadata saved.").waitFor()
  assert.equal((await request("assets/" + first.id)).focal_x, .31)
})

test("folder paths, filtered pages, picker cleanup and contextual alt reset", async t => {
  const { page, admin, folder, request, upload } = await fixture(t)
  const child = await request("folders", "POST", { name: "Posters", parent_id: folder.id })
  for (let i = 0; i < 12; i++) await upload(`print-${i}.pdf`, "application/pdf", Buffer.from("%PDF-1.7\n%%EOF\n"))
  await page.goto("/admin/entries/new")
  await signIn(page, admin)
  await page.getByLabel("Content type").selectOption("rich_article")
  await page.getByLabel("Entry title", { exact: true }).fill("Poster")
  const cover = page.getByRole("group", { name: "Cover image" })
  await button(cover, "Select media").click()
  const modal = page.getByRole("dialog", { name: "Select media" })
  const folders = modal.getByLabel("Folder")
  await folders.selectOption({ label: "Editorial / Posters" })
  assert.equal(await folders.inputValue(), child.id)
  await modal.getByText("No matching media on this page.").waitFor()
  await folders.selectOption(folder.id)
  await button(modal, "Next").click()
  await modal.locator('img[src^="blob:"]').waitFor()
  await button(modal, "Previous").click()
  await page.waitForFunction(() => window.urls.size === 0)
  await button(modal, "Next").click()
  await button(modal, "bands.png").click()
  const alt = cover.getByLabel("Alt text for this use")
  await alt.fill("")
  await button(page, "Create entry").click()
  await cover.getByText("Provide alternative text for this image.").waitFor()
  await button(cover, "Use library alt text").click()
  assert.equal(await alt.inputValue(), "Library description")
  await button(page, "Create entry").click()
  await page.waitForURL(/\/entries\/[^/]+\/edit$/)
  const saved = await request("entries/" + page.url().split("/").at(-2))
  assert.equal(Object.hasOwn(saved.content.cover, "alt_override"), false)
})
