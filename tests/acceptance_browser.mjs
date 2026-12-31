/**
 * Persistent Playwright browser driver for tests/acceptance.py.
 *
 * Reads newline-delimited JSON commands on stdin (so bearer tokens never appear
 * in argv or temporary files) and writes newline-delimited JSON responses to stdout.
 */

import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { chromium } from "../admin/node_modules/playwright/index.mjs"

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })
const link = (page, name) => page.getByRole("link", { name, exact: true })
const select = (page, name) => page.getByRole("combobox", { name, exact: true })
const see = (page, text) => page.getByText(text, { exact: typeof text === "string" }).first().waitFor()
const expand = (page, text) => page.locator("summary", { hasText: text }).click()

async function signIn(page, token) {
  await field(page).fill(token)
  await field(page).press("Enter")
}

async function checkBrowserState(page, tokens = []) {
  const state = await page.evaluate(async forbidden => {
    const domUrls = Array.from(document.querySelectorAll("img[src], a[href], object[data], iframe[src]"))
      .map(el => el.getAttribute("src") || el.getAttribute("href") || el.getAttribute("data") || "")
    const leaked = forbidden.some(tok =>
      tok && (domUrls.some(url => url.includes(tok)) || location.href.includes(tok)),
    )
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

async function installObjectUrlTracker(context) {
  await context.addInitScript(() => {
    window.__activeObjectUrls = new Set()
    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = blob => {
      const url = origCreate(blob)
      window.__activeObjectUrls.add(url)
      return url
    }
    URL.revokeObjectURL = url => {
      window.__activeObjectUrls.delete(url)
      origRevoke(url)
    }
  })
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

async function pickMedia(page, trigger, name) {
  await trigger.press("Enter")
  const modal = page.getByRole("dialog", { name: "Select media" })
  await button(modal, name).waitFor()
  assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth && el.contains(document.activeElement)), true)
  await modal.getByLabel("Search media").fill(name)
  await button(modal, name).waitFor()
  await button(modal, name).click()
  await modal.waitFor({ state: "hidden" })
}

function log(msg) {
  process.stderr.write(`[browser] ${msg}\n`)
}

async function grantInAccessUi(page, recipientLabel, permissionLabel) {
  await select(page, "Recipient").selectOption({ label: recipientLabel })
  await select(page, "Permission").selectOption({ label: permissionLabel })
  const [resp] = await Promise.all([
    page.waitForResponse(r => r.url().includes("/v1/manage/policy/grants") && r.request().method() === "POST"),
    button(page, "Grant access").click(),
  ])
  assert.equal(resp.status(), 200)
  await page.getByText("Access updated.", { exact: true }).waitFor()
}

async function createGroupInAccessUi(page, groupName, memberPrincipalId, actions) {
  await page.getByLabel("Group name").fill(groupName)
  const [groupResp] = await Promise.all([
    page.waitForResponse(r => r.url().includes("/v1/manage/policy/groups") && r.request().method() === "POST"),
    button(page, "Create group").click(),
  ])
  assert.equal(groupResp.status(), 200)
  await heading(page, groupName)
  const groupCard = page.getByRole("article", { name: groupName, exact: true })
  await groupCard.getByLabel("New member").selectOption(memberPrincipalId)
  const [memResp] = await Promise.all([
    page.waitForResponse(r => r.url().includes("/v1/manage/policy/members") && r.request().method() === "POST"),
    button(groupCard, "Add member").click(),
  ])
  assert.equal(memResp.status(), 200)
  await page.getByText("Access updated.", { exact: true }).waitFor()
  for (const action of actions) {
    await grantInAccessUi(page, "Group · " + groupName, action)
  }
}

async function confirmDialog(page, action, expectedId) {
  const modal = page.getByRole("dialog")
  if (expectedId) {
    await modal.getByText(expectedId, { exact: true }).first().waitFor()
  }
  assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await button(modal, "Confirm " + action).click()
  await modal.waitFor({ state: "hidden" })
}

async function apiJson(origin, token, path, { method = "GET", body } = {}) {
  const headers = { Authorization: "Bearer " + token, Accept: "application/json" }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(origin + "/v1/manage/" + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  })
  return { status: res.status, data: await res.json() }
}

let browser = null
const diagnostics = []
const pageErrors = []
const allSecrets = new Set()

function trackSecrets(list = []) {
  for (const s of list) {
    if (s) allSecrets.add(s)
  }
}

async function makeContext(origin, viewport = { width: 1366, height: 850 }) {
  const context = await browser.newContext({ baseURL: origin, viewport })
  await installObjectUrlTracker(context)
  context.on("console", event => diagnostics.push(event.text()))
  context.on("request", request => diagnostics.push(request.url()))
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  page.on("pageerror", err => pageErrors.push(String(err)))
  return { context, page }
}

async function runPhase1(params) {
  const {
    origin,
    mockFrontendBase,
    adminToken,
    authorToken,
    authorId,
    reviewerId,
    publisherId,
    heroPngBase64,
    restrictedPngBase64,
    secrets,
  } = params
  trackSecrets(secrets)

  const { context: adminCtx, page } = await makeContext(origin, { width: 1366, height: 850 })
  try {
    // 1. Space sign-in & access delegation in browser (/admin/access)
    log("phase1: sign-in & access delegation")
    const navResp = await page.goto("/admin/access")
    assert.equal(navResp.status(), 200)
    assert.equal(navResp.headers()["x-frame-options"], "DENY")
    assert.equal(navResp.headers()["x-content-type-options"], "nosniff")
    assert.equal(navResp.headers()["referrer-policy"], "no-referrer")

    await signIn(page, adminToken)
    await heading(page, "Grants")
    await checkBrowserState(page, [...allSecrets])

    await createGroupInAccessUi(page, "Authors", authorId, [
      "View drafts",
      "Create",
      "Edit any",
      "Preview",
      "Manage media",
    ])
    await createGroupInAccessUi(page, "Reviewers", reviewerId, [
      "View drafts",
      "Review",
      "Audit",
    ])
    await createGroupInAccessUi(page, "Publishers", publisherId, [
      "View drafts",
      "Review",
      "Publish",
    ])
    await checkBrowserState(page, [...allSecrets])

    // 2. Media upload + focal-point crop + public release vs restricted media (/admin/media)
    log("phase1: media upload & focal-point crop")
    await link(page, "Media").click()
    await heading(page, "Media")
    await button(page, "Create first folder").click()
    await page.getByLabel("Folder name").fill("Editorial")
    await button(page, "Create folder").click()
    await see(page, "Created folder “Editorial”.")

    const heroPng = Buffer.from(heroPngBase64, "base64")
    const restrictedPng = Buffer.from(restrictedPngBase64, "base64")

    await page.locator("#media-upload-input").setInputFiles({
      name: "hero-bands.png",
      mimeType: "image/png",
      buffer: heroPng,
    })
    await see(page, "Uploaded “hero-bands.png”.")

    await page.locator("#media-upload-input").setInputFiles({
      name: "restricted-internal.png",
      mimeType: "image/png",
      buffer: restrictedPng,
    })
    await see(page, "Uploaded “restricted-internal.png”.")

    const assetsList = await apiJson(origin, adminToken, "assets?limit=20&offset=0")
    assert.equal(assetsList.status, 200)
    const heroAsset = assetsList.data.items.find(item => item.filename === "hero-bands.png")
    const restrictedAsset = assetsList.data.items.find(item => item.filename === "restricted-internal.png")
    assert.ok(heroAsset && restrictedAsset, "uploaded assets must exist")

    // Select hero-bands.png, edit metadata, drag + arrow-adjust focal point into blue band, enable public release
    await page.locator(`[data-asset-id="${heroAsset.id}"]`).click()
    const savedThumb = page.getByRole("img", { name: "Saved thumb preview" })
    await savedThumb.waitFor()
    const beforeCenter = await centerPixel(savedThumb)
    assert.ok(beforeCenter[1] > 100, `expected green center before crop, got ${beforeCenter}`)
    const initialThumbUrl = await savedThumb.getAttribute("src")
    assert.match(initialThumbUrl, /^blob:/)

    await page.getByLabel("Alt text", { exact: true }).fill("Editorial hero bands")
    await page.getByLabel("Attribution", { exact: true }).fill("Sanguine Studio")

    const focalTarget = button(page, "Adjust focal point")
    await focalTarget.scrollIntoViewIfNeeded()
    const rect = await focalTarget.boundingBox()
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await page.mouse.down()
    await page.mouse.move(rect.x + rect.width * 0.9, rect.y + rect.height * 0.25, { steps: 4 })
    await page.mouse.up()
    await focalTarget.press("ArrowRight")
    await focalTarget.press("ArrowUp")
    await see(page, "Public release · Off")
    await page.getByLabel("Allow public release").check()
    await button(page, "Save metadata").click()
    await see(page, "Public release · On")

    const afterCenter = await centerPixel(savedThumb)
    assert.ok(afterCenter[2] > 220, `expected blue center after focal crop, got ${afterCenter}`)
    assert.notEqual(await savedThumb.getAttribute("src"), initialThumbUrl)
    await page.getByLabel("Preview variant").selectOption("card")
    await page.getByRole("img", { name: "Saved card preview" }).waitFor()
    await checkBrowserState(page, [...allSecrets])

    // Confirm restricted-internal.png stays Private (Public release · Off)
    await page.locator(`[data-asset-id="${restrictedAsset.id}"]`).click()
    await see(page, "Public release · Off")

    // Leaving Media revokes all Blob object URLs
    await link(page, "Dashboard").click()
    await page.waitForFunction(() => window.__activeObjectUrls.size === 0)
    await button(page, "Sign out").click()
    await field(page).waitFor()

    // 3. Authoring as Remy Author (desktop): rich_article + reusable_article + external preview handoff
    log("phase1: authoring Launch Story (rich_article)")
    await signIn(page, authorToken)
    await heading(page, "Dashboard")
    await link(page, "Content").click()
    await button(page, "New entry").click()
    await heading(page, "New entry")
    await page.evaluate(() => { window.__xssExecuted = false })

    await page.getByLabel("Content type").selectOption("rich_article")
    await page.getByLabel("Entry title", { exact: true }).fill("Launch Story")

    const cover = page.getByRole("group", { name: "Cover image" })
    await pickMedia(page, button(cover, "Select media"), "hero-bands.png")
    await cover.getByLabel("Alt text for this use").fill("Launch hero banner")
    await cover.getByLabel("Image variant").selectOption("card")

    const bodyField = page.locator("#field__content__body")
    await bodyField.getByLabel("Text segment 1").fill("Launch overview with <img onerror=alert(1)> safely escaped.")
    await bodyField.getByRole("button", { name: "Bold (segment 1)" }).click()
    await bodyField.getByRole("button", { name: "External link" }).click()
    await bodyField.getByLabel("External link 2 text").fill("Sanguine Docs")
    await bodyField.getByLabel("External link 2 URL").fill("https://example.com/sanguine")
    await pickMedia(page, button(bodyField, "Add image"), "hero-bands.png")
    await bodyField.getByLabel("Alt text for this use").fill("Inline launch diagram")
    await bodyField.getByLabel("Image variant").selectOption("hero")
    await bodyField.locator('.rt-preview-content img[alt="Inline launch diagram"][src^="blob:"]').waitFor()
    const xssCheck = await page.evaluate(() => ({
      executed: Boolean(window.__xssExecuted),
      nonBlobImgs: Array.from(document.querySelectorAll(".rt-preview-content img")).filter(i => !i.src.startsWith("blob:")).length,
    }))
    assert.deepEqual(xssCheck, { executed: false, nonBlobImgs: 0 })

    const sections = page.locator('[data-composer-container="/content/sections"]')
    await sections.locator('button[data-part-kind-pick="image"]').click()
    await pickMedia(page, button(sections, "Select media"), "hero-bands.png")
    await sections.getByLabel("Alt text for this use").fill("Section media card")
    await sections.getByLabel("Image variant").selectOption("card")

    await sections.locator('button[data-part-kind-pick="rich_block"]').click()
    const richPart = sections.locator('[data-composer-part][data-part-kind="rich_block"]')
    await richPart.getByLabel("Section Heading", { exact: true }).fill("Technical Notes")
    await richPart.getByLabel("Text segment 1").fill("Structured rich block prose.")

    await sections.locator('button[data-part-kind-pick="note"]').click()
    const notePart = sections.locator('[data-composer-part][data-part-kind="note"]')
    const notePartId = await notePart.getAttribute("data-part-id")
    await notePart.getByLabel("Text", { exact: true }).fill("Initial launch note.")

    await button(page, "Create entry").click()
    await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
    const launchStoryId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
    assert.ok(launchStoryId)
    await checkBrowserState(page, [...allSecrets])

    // 4. Saved and unsaved external preview handoff (POST /v1/preview/exchange on mock frontend)
    log("phase1: saved & unsaved preview handoff")
    const previewSecrets = []
    page.on("response", async response => {
      if (response.status() === 201 && response.url().endsWith("/previews")) {
        try {
          const { secret } = await response.json()
          if (secret) {
            previewSecrets.push(secret)
            allSecrets.add(secret)
          }
        } catch {
          // ignore
        }
      }
    })

    await button(page, "Preview").press("Enter")
    await button(page, "Preview saved draft").waitFor()

    async function openAndVerifyPreview(triggerBtn, expectedStatus, expectedText, reloadCheck = false) {
      const [tab] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 10000 }),
        triggerBtn.click(),
      ])
      await tab.waitForLoadState()
      assert.equal(tab.url(), mockFrontendBase + "/preview/web")
      assert.equal(await tab.evaluate(() => window.opener === null), true)
      const statusAttr = await tab.locator("body").getAttribute("data-preview-status")
      assert.equal(statusAttr, String(expectedStatus))
      const text = await tab.locator("body").innerText()
      assert.ok(text.includes(expectedText), `expected "${expectedText}" in preview body: ${text}`)
      await checkBrowserState(tab, [...allSecrets])
      if (reloadCheck) {
        const reloadResp = await tab.reload({ timeout: 5000 })
        assert.equal(reloadResp.status(), 404)
        assert.ok((await tab.locator("body").innerText()).includes("Preview unavailable"))
      }
      await tab.close()
    }

    await openAndVerifyPreview(button(page, "Preview saved draft"), 200, "Launch Story")
    // Replay of consumed single-use grant must fail with 404!
    await openAndVerifyPreview(button(page, "Open preview"), 404, "Preview unavailable")

    // Unsaved candidate preview (does not create a revision or publish)
    const entryTitleInput = page.getByLabel("Entry title", { exact: true })
    await entryTitleInput.fill("Launch Story Unsaved Candidate")
    await openAndVerifyPreview(button(page, "Preview unsaved changes"), 200, "Launch Story Unsaved Candidate", true)
    assert.equal(await entryTitleInput.inputValue(), "Launch Story Unsaved Candidate")
    // Restore original saved title so form is clean before navigating away
    await entryTitleInput.fill("Launch Story")
    await see(page, "No unsaved changes")
    await checkBrowserState(page, [...allSecrets])

    // 5. Create reusable_article picking Launch Callout (verifying Beta Foreign Callout is absent!)
    log("phase1: authoring Launch Guide (reusable_article)")
    await page.goto("/admin/entries/new")
    await signIn(page, authorToken)
    await heading(page, "New entry")
    await page.getByLabel("Content type").selectOption("reusable_article")
    await page.getByLabel("Entry title", { exact: true }).fill("Launch Guide")

    const picker = page.locator("dialog.entry-picker-dialog")
    await page.locator('[data-field-pointer="/content/featured_callout"]').getByRole("button", { name: "Choose entry" }).click()
    await picker.waitFor()
    await picker.getByText("Launch Callout", { exact: true }).waitFor()
    assert.equal(await picker.getByText("Beta Foreign Callout").count(), 0, "cross-Space callout must never appear")
    await picker.getByRole("button", { name: /Launch Callout/ }).click()

    const guideBody = page.locator('[data-composer-container="/content/body"]')
    await guideBody.locator('button[data-part-kind-pick="paragraph"]').click()
    await guideBody.locator('[data-composer-part][data-part-kind="paragraph"]').getByLabel("Text", { exact: true }).fill("Guide lead copy for reusable reference expansion.")
    await guideBody.locator('button[data-part-kind-pick="reusable_ref"]').click()
    await guideBody.locator('[data-composer-part][data-part-kind="reusable_ref"]').getByRole("button", { name: "Choose entry" }).click()
    await picker.waitFor()
    await picker.getByRole("button", { name: /Launch Callout/ }).click()

    await button(page, "Create entry").click()
    await page.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
    const launchGuideId = /\/admin\/entries\/([^/]+)\/edit$/.exec(page.url())?.[1]
    assert.ok(launchGuideId)
    await checkBrowserState(page, [...allSecrets])

    // 6. 360px phone viewport: nested Composition Parts (Two Columns -> Left Column -> Paragraph + Heading reorder)
    log("phase1: 360px phone layout_page + explorer + media")
    const { context: phoneCtx, page: phonePage } = await makeContext(origin, { width: 360, height: 740 })
    let mobileLayoutId
    try {
      await phonePage.goto("/admin/entries/new")
      await signIn(phonePage, authorToken)
      await heading(phonePage, "New entry")
      await phonePage.getByLabel("Content type").selectOption("layout_page")
      await phonePage.getByLabel("Entry title", { exact: true }).fill("Mobile Layout")

      const layoutBody = phonePage.locator('[data-composer-container="/content/body"]')
      await layoutBody.locator('> .composer-picker-primary button[data-part-kind-pick="heading"]').click()
      const hCard = layoutBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(0)
      const hId = await hCard.getAttribute("data-part-id")
      await hCard.getByLabel("Text", { exact: true }).fill("Mobile Overview")

      await layoutBody.locator('> .composer-picker-primary button[data-part-kind-pick="columns"]').click()
      const cCard = layoutBody.locator('> .composer-parts-list > .composer-part-slot > [data-composer-part]').nth(1)
      const leftCol = cCard.locator('[data-composer-container="/content/body/1/value/left"]')
      await leftCol.locator('> .composer-picker-primary button[data-part-kind-pick="paragraph"]').click()
      await leftCol.getByLabel("Text", { exact: true }).fill("Nested left column content on 360px viewport.")
      await checkBrowserState(phonePage, [...allSecrets])

      // Reorder heading down preserving its Part ID
      await phonePage.locator(`[data-composer-part][data-part-id="${hId}"] > .composer-part-header [data-part-control="move-down"]`).click()
      await button(phonePage, "Create entry").click()
      await phonePage.waitForURL(/\/admin\/entries\/([^/]+)\/edit$/)
      mobileLayoutId = /\/admin\/entries\/([^/]+)\/edit$/.exec(phonePage.url())?.[1]
      assert.ok(mobileLayoutId)
      await checkBrowserState(phonePage, [...allSecrets])

      // Check Entry explorer & Media at 360px viewport for zero overflow
      await link(phonePage, "Content").click()
      await heading(phonePage, "Content")
      await checkBrowserState(phonePage, [...allSecrets])
      await link(phonePage, "Media").click()
      await heading(phonePage, "Media")
      await checkBrowserState(phonePage, [...allSecrets])
      await button(phonePage, "Sign out").click()
      await phonePage.waitForFunction(() => window.__activeObjectUrls.size === 0)
    } finally {
      await phoneCtx.close()
    }

    return {
      heroAssetId: heroAsset.id,
      restrictedAssetId: restrictedAsset.id,
      launchStoryId,
      notePartId,
      launchGuideId,
      mobileLayoutId,
      previewSecretsCount: previewSecrets.length,
    }
  } finally {
    await adminCtx.close()
  }
}

async function runPhase2(params) {
  log("phase2: start")
  const {
    origin,
    authorToken,
    reviewerToken,
    publisherToken,
    launchStoryId,
    notePartId,
    secrets,
  } = params
  trackSecrets(secrets)

  const { context: authorCtx, page: authorPage } = await makeContext(origin, { width: 1366, height: 850 })
  const { context: reviewerCtx, page: reviewerPage } = await makeContext(origin, { width: 1366, height: 850 })
  const { context: pubCtx, page: pubPage } = await makeContext(origin, { width: 360, height: 740 })

  try {
    // 1. Author submits Launch Story for 2-stage review (Publish disabled while unapproved)
    log("phase2: author submit for review")
    await authorPage.goto(`/admin/entries/${launchStoryId}/edit`)
    await signIn(authorPage, authorToken)
    await see(authorPage, /Review required · Stage 1 of 2/)
    assert.equal(await button(authorPage, "Publish").isDisabled(), true)
    await button(authorPage, "Submit for review").click()
    await see(authorPage, /Pending review/)

    // 2. Stage 1 Reviewer inspects revision, opens Part-anchored discussion, replies, requests changes
    log("phase2: reviewer inspect & Part-anchored discussion")
    await reviewerPage.goto("/admin/reviews")
    await signIn(reviewerPage, reviewerToken)
    await heading(reviewerPage, "Assigned to you")
    const storyData = (await apiJson(origin, reviewerToken, `entries/${launchStoryId}`)).data
    await link(reviewerPage, "Inspect revision " + storyData.draft_revision_id).click()
    await reviewerPage.getByRole("region", { name: "Revision inspection" }).getByText(/Initial launch note/).waitFor()
    await link(reviewerPage, "Edit draft").click()
    await see(reviewerPage, /Pending review/)
    await expand(reviewerPage, "Discussions")
    await reviewerPage.getByLabel("Anchor").selectOption(notePartId)
    const commentText = "<b>Tighten section copy</b>"
    await reviewerPage.getByLabel("New comment").fill(commentText)
    await button(reviewerPage, "Open thread").click()
    await see(reviewerPage, commentText)
    assert.equal(await reviewerPage.locator(".comment-body b").count(), 0, "discussion comments must be text-safe")
    await see(reviewerPage, "Part " + notePartId)
    await reviewerPage.getByLabel("Reply text").fill("Move note above rich block")
    await button(reviewerPage, "Reply").click()
    await see(reviewerPage, "Move note above rich block")
    await checkBrowserState(reviewerPage, [...allSecrets])

    log("phase2: reviewer request changes")
    await link(reviewerPage, "Reviews").click()
    await button(reviewerPage, "Request changes").waitFor()
    assert.equal(await button(reviewerPage, "Request changes").isDisabled(), true)
    await reviewerPage.getByLabel("Reason for changes").fill("Tighten intro and reorder note")
    await button(reviewerPage, "Request changes").click()
    await see(reviewerPage, /No pending reviews/)

    // 3. Author sees change request, reorders note Part up (preserving ID), saves new revision, resubmits
    log("phase2: author update revision & resubmit")
    await button(authorPage, "Refresh entry").click()
    await see(authorPage, "Tighten intro and reorder note")
    await authorPage.locator(`[data-composer-part][data-part-id="${notePartId}"] > .composer-part-header [data-part-control="move-up"]`).click()
    await authorPage.getByLabel("Entry title", { exact: true }).fill("Launch Story Final")
    await button(authorPage, "Save draft").click()
    await see(authorPage, /Draft saved/)
    await expand(authorPage, "Discussions")
    await see(authorPage, "moved")
    await button(authorPage, "Submit for review").click()
    await see(authorPage, /Pending review/)

    // 4. Stage 1 Reviewer approves -> advances to Stage 2 of 2
    log("phase2: stage 1 reviewer approve")
    await button(reviewerPage, "Refresh inbox").click()
    const updatedStory = (await apiJson(origin, reviewerToken, `entries/${launchStoryId}`)).data
    assert.notEqual(updatedStory.draft_revision_id, storyData.draft_revision_id)
    await link(reviewerPage, "Inspect revision " + updatedStory.draft_revision_id).waitFor()
    await button(reviewerPage, "Approve").click()
    await see(reviewerPage, /Stage approved/)

    // 5. Stage 2 Publisher (on 360px phone viewport) approves Stage 2 of 2 -> fully approved!
    log("phase2: stage 2 publisher approve & schedule check (360px)")
    await pubPage.goto("/admin/reviews")
    await signIn(pubPage, publisherToken)
    await heading(pubPage, "Assigned to you")
    await see(pubPage, /Stage 2 of 2/)
    await checkBrowserState(pubPage, [...allSecrets])
    await button(pubPage, "Approve").click()
    await see(pubPage, /Review approved/)

    // Verify Publisher sees Approved + Schedule controls with UTC preview at 360px
    await pubPage.goto(`/admin/entries/${launchStoryId}/edit`)
    await signIn(pubPage, publisherToken)
    await see(pubPage, /Approved · Stage/)
    assert.equal(await button(pubPage, "Publish").isEnabled(), true)
    await expand(pubPage, "Schedule")
    await pubPage.getByLabel("Publish at (local)").fill("2035-07-15T14:00")
    await button(pubPage, "Review schedule").click()
    await see(pubPage, /UTC 2035-07-15/)
    await button(pubPage, "Confirm schedule").click()
    await button(pubPage, "Cancel publication").waitFor()
    await checkBrowserState(pubPage, [...allSecrets])
    // Cancel the far-future schedule so Python can schedule an immediate worker-executed release
    await button(pubPage, "Cancel publication").click()
    await see(pubPage, "cancelled")

    // Sign out cleanly so leases are released
    await button(authorPage, "Sign out").click()
    return { approvedRevisionId: updatedStory.draft_revision_id }
  } finally {
    await Promise.all([authorCtx.close(), reviewerCtx.close(), pubCtx.close()])
  }
}

async function runPhase3(params) {
  log("phase3: start (diff, restore, lease handoff, withdraw, space switch)")
  const {
    origin,
    adminToken,
    authorToken,
    publisherToken,
    betaAdminToken,
    alphaSpaceId,
    betaSpaceId,
    launchStoryId,
    notePartId,
    mobileLayoutId,
    secrets,
  } = params
  trackSecrets(secrets)

  const { context: adminCtx, page: adminPage } = await makeContext(origin, { width: 1366, height: 850 })
  try {
    // 1. Verify worker-executed schedule appears in browser, edit draft, compare revisions, restore as draft
    await adminPage.goto(`/admin/entries/${launchStoryId}/edit`)
    await signIn(adminPage, adminToken)
    await expand(adminPage, "Schedule")
    await see(adminPage, "executed")

    const beforeEdit = (await apiJson(origin, adminToken, `entries/${launchStoryId}`)).data
    const liveRevId = beforeEdit.published_revision_id
    assert.ok(liveRevId, "launch-story must be published before diff/restore")

    await adminPage.locator(`[data-composer-part][data-part-id="${notePartId}"] > .composer-part-header [data-part-control="move-down"]`).click()
    await adminPage.getByLabel("Entry title", { exact: true }).fill("Launch Story Post-Live Draft")
    await button(adminPage, "Save draft").click()
    await see(adminPage, /Draft saved/)

    const afterEdit = (await apiJson(origin, adminToken, `entries/${launchStoryId}`)).data
    assert.equal(afterEdit.published_revision_id, liveRevId)
    assert.notEqual(afterEdit.draft_revision_id, liveRevId)

    await link(adminPage, "History").click()
    await adminPage.waitForURL(`**/entries/${launchStoryId}/history`)
    const historyRow = id => adminPage.locator(".revision-list li").filter({ has: adminPage.getByText(id, { exact: true }) })
    await historyRow(afterEdit.draft_revision_id).getByText("Draft", { exact: true }).waitFor()
    await historyRow(liveRevId).getByText("Live", { exact: true }).waitFor()

    await adminPage.getByRole("radio", { name: "From " + liveRevId }).check()
    await button(adminPage, "Compare").click()
    await heading(adminPage, "Revision comparison")
    const inspection = adminPage.getByRole("region", { name: "Revision inspection" })
    await inspection.getByText("Moved Part " + notePartId, { exact: false }).first().waitFor()
    await checkBrowserState(adminPage, [...allSecrets])

    // Restore the live revision as a new draft (preserving live pointer & immutable history)
    await button(historyRow(liveRevId), "Restore as draft").click()
    await confirmDialog(adminPage, "restore", liveRevId)
    await see(adminPage, /as new draft/)
    const afterRestore = (await apiJson(origin, adminToken, `entries/${launchStoryId}`)).data
    assert.equal(afterRestore.published_revision_id, liveRevId)
    assert.notEqual(afterRestore.draft_revision_id, liveRevId)
    assert.notEqual(afterRestore.draft_revision_id, afterEdit.draft_revision_id)
    await historyRow(afterRestore.draft_revision_id).getByText(/Restored from/).waitFor()
    await button(adminPage, "Sign out").click()
    await field(adminPage).waitFor()

    // 2. Edit lease handoff (Author on desktop vs Admin takeover on 360px phone viewport)
    log("phase3: edit lease handoff (desktop author vs 360px admin takeover)")
    const { context: authorCtx, page: authorPage } = await makeContext(origin, { width: 1366, height: 850 })
    const { context: phoneCtx, page: phoneAdmin } = await makeContext(origin, { width: 360, height: 740 })
    try {
      await authorPage.goto(`/admin/entries/${mobileLayoutId}/edit`)
      await signIn(authorPage, authorToken)
      await see(authorPage, /You hold the edit lock until/)
      const authorTitle = authorPage.getByLabel("Entry title", { exact: true })
      await authorTitle.fill("Author Local Lease Edit")

      await phoneAdmin.goto(`/admin/entries/${mobileLayoutId}/edit`)
      await signIn(phoneAdmin, adminToken)
      await phoneAdmin.locator(".edit-lock").getByRole("alert").getByText("Remy Author", { exact: true }).waitFor()
      assert.equal(await phoneAdmin.getByLabel("Entry title", { exact: true }).isDisabled(), true)
      await checkBrowserState(phoneAdmin, [...allSecrets])

      await button(phoneAdmin, "Take over lock").click()
      await button(phoneAdmin, "Confirm takeover").click()
      await see(phoneAdmin, /You hold the edit lock until/)

      // Author attempts save -> Lock lost while unsaved edits stay intact!
      await button(authorPage, "Save draft").click()
      await authorPage.locator(".edit-lock").getByText(/Lock lost/).waitFor()
      assert.equal(await authorTitle.inputValue(), "Author Local Lease Edit")

      // Admin saves and leaves editor (releasing lease cleanly)
      await phoneAdmin.getByLabel("Entry title", { exact: true }).fill("Admin Takeover Edit")
      await button(phoneAdmin, "Save draft").click()
      await see(phoneAdmin, /Draft saved/)
      const releasePromise = phoneAdmin.waitForResponse(
        res => res.url().endsWith("/lease") && res.request().method() === "DELETE",
      )
      await link(phoneAdmin, "History").click()
      const released = await releasePromise
      assert.equal(released.status(), 200)

      // Author retries lock -> gets 409 conflict banner -> rebases & saves -> signs out
      await button(authorPage, "Retry lock").click()
      await see(authorPage, /You hold the edit lock until/)
      await see(authorPage, "Version conflict (409)")
      await button(authorPage, "Keep my edits on latest version").click()
      await see(authorPage, /Rebased onto version/)
      await button(authorPage, "Save draft").click()
      await see(authorPage, /Draft saved/)
      await button(authorPage, "Sign out").click()
      await field(authorPage).waitFor()
    } finally {
      await Promise.all([authorCtx.close(), phoneCtx.close()])
    }

    // 3. Withdrawal of Launch Story as Publisher + Space switch teardown into Space beta
    log("phase3: withdraw Launch Story & Space switch teardown")
    await adminPage.goto(`/admin/entries/${launchStoryId}/edit`)
    await signIn(adminPage, publisherToken)
    await button(adminPage, "Withdraw").click()
    await confirmDialog(adminPage, "withdraw", liveRevId)
    await see(adminPage, /Withdrew revision/)

    // Switch Space from alpha to beta and verify complete teardown (no alpha IDs/titles/URL leaks)
    await button(adminPage, "Switch Space").click()
    await field(adminPage).waitFor()
    assert.ok(!adminPage.url().includes(launchStoryId), "Space switch must scrub Entry ID from URL")
    await signIn(adminPage, betaAdminToken)
    await heading(adminPage, "Dashboard")
    await adminPage.getByText(betaSpaceId, { exact: true }).waitFor()
    await link(adminPage, "Content").click()
    await heading(adminPage, "Content")
    const betaBodyText = await adminPage.locator("body").innerText()
    for (const forbidden of [alphaSpaceId, launchStoryId, "Launch Story", "Launch Guide", "Mobile Layout"]) {
      assert.ok(!betaBodyText.includes(forbidden), `alpha data "${forbidden}" leaked into beta UI`)
    }
    await checkBrowserState(adminPage, [...allSecrets])
    await adminPage.waitForFunction(() => window.__activeObjectUrls.size === 0)

    return { restoredDraftRevisionId: afterRestore.draft_revision_id, withdrawnRevisionId: liveRevId }
  } finally {
    await adminCtx.close()
  }
}

async function main() {
  const channel = process.env.PLAYWRIGHT_CHANNEL !== undefined
    ? (process.env.PLAYWRIGHT_CHANNEL || undefined)
    : (existsSync("/Applications/Google Chrome.app") ? "chrome" : undefined)

  browser = await chromium.launch({
    channel,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      const req = JSON.parse(line)
      log(`received command id=${req.id} phase=${req.phase}`)
      try {
        let result = null
        if (req.phase === "phase1") {
          result = await runPhase1(req.params)
        } else if (req.phase === "phase2") {
          result = await runPhase2(req.params)
        } else if (req.phase === "phase3") {
          result = await runPhase3(req.params)
        } else if (req.phase === "shutdown") {
          assert.deepEqual(pageErrors, [], `unexpected browser page errors: ${pageErrors.join("; ")}`)
          const combined = diagnostics.join("\n")
          for (const secret of allSecrets) {
            assert.ok(!combined.includes(secret), "secret leaked into browser console or request URL")
          }
          process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { diagnosticsCount: diagnostics.length } }) + "\n")
          break
        } else {
          throw new Error(`unknown phase: ${req.phase}`)
        }
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n")
      } catch (err) {
        log(`ERROR in ${req.phase}: ${err?.message || err}`)
        process.stdout.write(JSON.stringify({
          id: req.id,
          ok: false,
          error: err?.stack || String(err),
        }) + "\n")
        break
      }
    }
  } finally {
    rl.close()
    process.stdin.pause()
  }
}

main()
  .catch(err => {
    process.stderr.write((err?.stack || String(err)) + "\n")
    process.exitCode = 1
  })
  .finally(async () => {
    if (browser) {
      await browser.close().catch(() => {})
    }
  })
