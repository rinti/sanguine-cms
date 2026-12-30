import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { apiJson, button, checkBrowserState, grantAction, setup, signIn } from "./editor-fixture.mjs"

const saved = "Winter guide"
const content = { title: "Winter", reading_minutes: 4, category: "guide", featured: false, author: { name: "Ada" } }
const unsaved = "Spring draft"
const cancel = "Cancel and revoke preview"
const preview = "Preview unsaved changes"

async function fixture(t, production = false) {
  const services = new Map()
  const posted = []
  const issued = []
  let origin, admin
  async function exchange(path, secret) {
    return fetch(origin + "/v1/preview/exchange", {
      method: "POST",
      headers: { Authorization: "Bearer " + services.get(path), "Content-Type": "application/json" },
      body: JSON.stringify({ secret }),
    })
  }
  const frontend = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store")
    if (req.method !== "POST" || !services.has(req.url)) return res.writeHead(404).end()
    let body = ""
    for await (const chunk of req) body += chunk
    const secret = new URLSearchParams(body).get("secret")
    const clean = !req.headers.authorization && !req.headers.referer &&
      !JSON.stringify(req.headers).includes(admin) && !body.includes(admin) &&
      req.headers["content-type"] === "application/x-www-form-urlencoded" && body === "secret=" + secret
    const result = await exchange(req.url, secret)
    posted.push({ path: req.url, clean, status: result.status })
    const doc = await result.json()
    res.setHeader("Content-Type", "text/plain; charset=utf-8")
    res.writeHead(result.status).end(result.ok ? [doc.title, doc.content.title, doc.content.reading_minutes].join(" / ") : "Unavailable")
  }).listen(0, "127.0.0.1")
  await once(frontend, "listening")
  t.after(() => new Promise(resolve => frontend.close(resolve)))
  const base = "http://127.0.0.1:" + frontend.address().port
  const app = await setup(t, {
    production,
    previewAudiences: ({ cli, spaceA, issue }) => ["web", "mobile"].map(audience => {
      const service = cli("identity", "provision", "--space", spaceA, "--kind", "service", "--name", audience)
      services.set("/" + audience, issue(spaceA, service, 300, "preview").token)
      return { space_id: spaceA, principal_id: service, audience, handoff_url: base + "/" + audience }
    }),
  })
  origin = app.origin
  admin = app.issue(app.spaceA, app.adminA).token
  const { page, secrets } = app
  page.on("response", async response => {
    if (response.status() === 201 && response.url().endsWith("/previews")) {
      const { secret } = await response.json()
      secrets.push(secret)
      issued.push(secret)
    }
  })
  const created = await apiJson(origin, admin, "entries", {
    method: "POST", body: { type_key: "article", title: saved, slug: "winter", content },
  })
  assert.equal(created.status, 201)
  const path = "entries/" + created.data.id
  const published = await apiJson(origin, admin, path + "/publish", {
    method: "POST", body: { expected_version: created.data.version, revision_id: created.data.draft_revision_id },
  })
  assert.equal(published.status, 200)
  async function open(token = admin) {
    await page.goto("/admin/" + path + "/edit")
    await signIn(page, token)
    await button(page, "Preview").press("Enter")
  }
  async function render(control, audience, expected, reload = false) {
    const [tab] = await Promise.all([page.context().waitForEvent("page", { timeout: 8000 }), control.click()])
    await tab.waitForLoadState()
    assert.ok(tab.url() === base + "/" + audience)
    assert.equal(await tab.evaluate(() => window.opener === null), true)
    assert.equal(await tab.locator("body").innerText(), expected)
    await checkBrowserState(tab, secrets)
    if (reload) {
      const response = await tab.reload({ timeout: 5000 })
      assert.equal(response.status(), 404)
      assert.equal(await tab.locator("body").innerText(), "Unavailable")
    }
    await tab.close()
  }
  return { ...app, admin, open, render, path, entry: published.data, posted, issued, exchange }
}

function publication(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      revisions: db.prepare("SELECT id FROM revisions ORDER BY id").all(),
      search: db.prepare("SELECT * FROM public_search_docs ORDER BY entry_id").all(),
      entries: db.prepare("SELECT id, version, draft_id, published_id, published_path FROM entries ORDER BY id").all(),
    }
  } finally {
    db.close()
  }
}

for (const production of [false, true]) {
  test(`external POST, one-time exchange and unchanged publication at ${production ? 360 : 1366}px`, async t => {
    const { page, render, open, posted, dbPath, secrets, issued } = await fixture(t, production)
    const initial = publication(dbPath)
    assert.ok(initial.search.length)
    await open()
    const savedButton = button(page, "Preview saved draft")
    await savedButton.waitFor()
    assert.equal(await button(page, preview).count(), 0)
    await render(savedButton, "web", "Winter guide / Winter / 4")
    await render(button(page, "Open preview"), "web", "Unavailable")
    await page.getByLabel("Entry title", { exact: true }).fill(unsaved)
    await page.getByLabel("Title", { exact: true }).fill("Spring")
    await page.getByLabel("Reading Minutes", { exact: true }).fill("12")
    await page.getByLabel("Frontend").selectOption("mobile")
    await render(button(page, preview), "mobile", "Spring draft / Spring / 12", true)
    await render(savedButton, "mobile", "Winter guide / Winter / 4")
    assert.equal(issued.length, 3)
    assert.ok(posted.every(post => post.clean))
    assert.deepEqual(posted.map(post => post.status), [200, 404, 200, 404, 200])
    assert.equal(await page.getByLabel("Entry title", { exact: true }).inputValue(), unsaved)
    assert.deepEqual(publication(dbPath), initial)
    await checkBrowserState(page, secrets)
    assert.equal(await page.locator("input[name=secret]").count(), 0)
  })
}

test("blocked tab fallback, cancellation, revocation and expiry", async t => {
  const { page, render, open, posted, issued, exchange } = await fixture(t)
  await open()
  await page.getByLabel("Entry title", { exact: true }).fill(unsaved)
  // Simulate silent popup blocking. The fallback must submit from the click itself.
  await page.evaluate(() => {
    const submit = HTMLFormElement.prototype.submit
    HTMLFormElement.prototype.submit = function () {
      if (this.target === "_blank") {
        window.handoff = [this.method, this.rel, this.target]
        return
      }
      submit.call(this)
    }
    window.unblock = () => { HTMLFormElement.prototype.submit = submit }
  })
  await button(page, preview).click()
  await page.getByText(/If the tab was blocked/).waitFor()
  assert.deepEqual(await page.evaluate(() => window.handoff), ["post", "noopener noreferrer", "_blank"])
  assert.equal(posted.length, 0)
  await button(page, cancel).click()
  await page.getByText(/Preview revoked/).waitFor()
  assert.equal(issued.length, 1)
  assert.equal((await exchange("/web", issued[0])).status, 404)
  await button(page, preview).click()
  await page.getByText(/Preview requested/).waitFor()
  await page.evaluate(() => window.unblock())
  await render(button(page, "Open preview"), "web", "Spring draft / Winter / 4")
  await page.getByRole("timer").waitFor()
  await page.clock.install()
  await page.clock.fastForward(301000)
  await page.getByText(/Preview expired/).waitFor()
  assert.equal(await button(page, "Open preview").count(), 0)
})

test("unsafe URL, changed allowlist and permission denial never post externally", async t => {
  const { page, open, posted, issued, admin, origin, entry, spaceA, viewerA, issue } = await fixture(t)
  const destinations = "**/preview-destinations"
  await page.route(destinations, route => route.fulfill({ json: [{ audience: "web", handoff_url: "javascript:alert(1)" }] }))
  await open()
  await button(page, "Preview saved draft").click()
  await page.getByText(/destination is invalid/).waitFor()
  assert.equal(issued.length, 0)
  await page.unroute(destinations)
  await button(page, "Reload destinations").click()
  await page.getByLabel("Frontend").waitFor()
  await page.route(destinations, async route => {
    const response = await route.fetch()
    const [target] = await response.json()
    await route.fulfill({ json: [{ ...target, handoff_url: target.handoff_url + "/changed" }] })
  })
  await button(page, "Preview saved draft").click()
  await page.getByText(/destination is invalid/).waitFor()
  await button(page, "Open preview").click()
  await button(page, cancel).click()
  await page.getByText(/Preview revoked/).waitFor()
  assert.equal(issued.length, 1)
  assert.equal(posted.length, 0)
  await grantAction(origin, admin, { kind: "entry", id: entry.id }, viewerA, "view_draft")
  await open(issue(spaceA, viewerA).token)
  await page.getByText(/need Preview permission/).waitFor()
  assert.equal(await button(page, "Preview saved draft").count(), 0)
})

test("failed allowlist refresh prevents fallback until destinations are reloaded", async t => {
  const { page, open, posted } = await fixture(t)
  await open()
  await page.getByLabel("Frontend").waitFor()
  await page.route("**/preview-destinations", route => route.abort(), { times: 1 })
  await button(page, "Preview saved draft").click()
  await page.getByText(/Could not complete the preview request/).waitFor()
  await button(page, "Open preview").click()
  await page.getByText(/destination is invalid/).waitFor()
  await button(page, cancel).click()
  await page.getByText(/Preview revoked/).waitFor()
  assert.equal(posted.length, 0)
})

test("candidate validation and stale version preserve local edits", async t => {
  const { page, open, origin, admin, path, entry, posted } = await fixture(t)
  await open()
  const title = page.getByLabel("Entry title", { exact: true })
  const minutes = page.getByLabel("Reading Minutes", { exact: true })
  await title.fill(unsaved)
  await minutes.fill("900")
  await button(page, preview).click()
  await page.locator(".entry-form-error-summary").getByText("/content/reading_minutes").waitFor()
  assert.equal(await minutes.getAttribute("aria-invalid"), "true")
  await minutes.fill("15")
  const remote = await apiJson(origin, admin, path + "/draft", {
    method: "PUT", body: { expected_version: entry.version, title: "Another edit", content },
  })
  assert.equal(remote.status, 200)
  await button(page, preview).click()
  await page.locator(".entry-form-conflict").waitFor()
  assert.equal(await title.inputValue(), unsaved)
  assert.equal(await minutes.inputValue(), "15")
  assert.equal(posted.length, 0)
})
