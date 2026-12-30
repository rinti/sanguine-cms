import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { deflateSync } from "node:zlib"
import { chromium } from "playwright"
import { preview } from "vite"

const binary = resolve(process.env.SANGUINE_BINARY ?? "../sanguine")
const host = "127.0.0.1"

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii")
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function makePng(width = 4, height = 4) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0
    for (let x = 0; x < width; x++) {
      const off = y * rowSize + 1 + x * 3
      raw[off] = 180
      raw[off + 1] = 40
      raw[off + 2] = 60
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-sec-admin-"))
  const probe = createSocket().listen(0, host)
  await once(probe, "listening")
  const listen = host + ":" + probe.address().port
  probe.close()
  await once(probe, "close")

  const env = {
    ...process.env,
    SANGUINE_DB_PATH: join(dir, "test.sqlite3"),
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

  const xssPrincipalName = "<img src=x onerror=\"window.__xss='principal'\">"
  const adminA = cli("identity", "provision", "--space", spaceA, "--kind", "user", "--name", xssPrincipalName)
  cli("identity", "first-admin", "--space", spaceA, "--principal", adminA)

  const adminB = cli("identity", "provision", "--space", spaceB, "--kind", "user", "--name", "SpaceB Admin")
  cli("identity", "first-admin", "--space", spaceB, "--principal", adminB)

  function issue(space, principal, ttl = 300, scope = "manage") {
    const data = JSON.parse(cli("identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", String(ttl)))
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
  vite = await preview({ preview: { port: 0 } })
  const origin = "http://" + host + ":" + vite.httpServer.address().port

  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  })
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1280, height: 800 },
  })
  await context.addInitScript(() => {
    const active = new Set()
    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = blob => {
      const url = origCreate(blob)
      active.add(url)
      return url
    }
    URL.revokeObjectURL = url => {
      active.delete(url)
      return origRevoke(url)
    }
    window.__activeBlobUrls = () => [...active]
  })

  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => diagnostics.push(request.url()))
  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => assert.deepEqual(errors, []))

  return { page, origin, cli, spaceA, spaceB, adminA, adminB, xssPrincipalName, issue }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })

async function signIn(page, token) {
  try {
    await field(page).fill(token)
  } catch {
    throw new Error("Cannot fill credential field")
  }
  await field(page).press("Enter")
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

test("admin security headers, strict same-origin proxy Origin handling, and text-safe XSS rendering", async t => {
  const { page, origin, spaceA, adminA, xssPrincipalName, issue } = await setup(t)
  const credA = issue(spaceA, adminA)

  // 1. Static admin responses carry defensive security headers.
  const adminRes = await fetch(origin + "/admin/")
  assert.equal(adminRes.status, 200)
  assert.equal(adminRes.headers.get("x-frame-options"), "DENY")
  assert.equal(adminRes.headers.get("x-content-type-options"), "nosniff")
  assert.equal(adminRes.headers.get("referrer-policy"), "no-referrer")

  // 2. Proxy strips Origin ONLY for its exact listener origin; foreign Origins are rejected with 403.
  const sameOriginRes = await fetch(origin + "/v1/health", {
    headers: { Origin: origin },
  })
  assert.equal(sameOriginRes.status, 200)

  for (const foreignOrigin of [
    "https://attacker.invalid",
    "null",
    "http://localhost:" + new URL(origin).port,
    "http://127.0.0.1:1",
  ]) {
    const res = await fetch(origin + "/v1/manage/me", {
      headers: { Origin: foreignOrigin, Authorization: "Bearer " + credA.token },
    })
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error.code, "origin_denied")
  }

  // 3. Seed XSS payloads in group name, folder name, asset filename, alt_text and attribution.
  const xssGroup = "<svg onload=\"window.__xss='group'\">"
  const xssFolder = "<img src=x onerror=\"window.__xss='folder'\">"
  const xssFilename = "<img src=x onerror=\"window.__xss='file'\">.png"
  const xssAlt = "<img src=x onerror=\"window.__xss='alt'\">"
  const xssAttr = "<script>window.__xss='attr'</script>"

  const dir = (await apiJson(origin, credA.token, "policy/directory", {
    method: "POST",
    body: { scope: { kind: "space", id: spaceA }, limit: 20, offset: 0 },
  })).data
  const grp = await apiJson(origin, credA.token, "policy/groups", {
    method: "POST",
    body: { scope: { kind: "space", id: spaceA }, version: dir.version, add: true, value: xssGroup },
  })
  assert.equal(grp.status, 200)

  const folderRes = await apiJson(origin, credA.token, "folders", {
    method: "POST",
    body: { name: xssFolder, parent_id: null },
  })
  assert.equal(folderRes.status, 201)
  const folder = folderRes.data

  const qs = new URLSearchParams({
    folder_id: folder.id,
    filename: xssFilename,
    alt_text: xssAlt,
    attribution: xssAttr,
  })
  const up = await fetch(origin + "/v1/manage/assets?" + qs, {
    method: "POST",
    headers: { Authorization: "Bearer " + credA.token, "Content-Type": "image/png" },
    body: makePng(4, 4),
  })
  assert.equal(up.status, 201)

  // Visit Dashboard, Access, and Media and assert zero XSS execution and literal text rendering.
  await page.goto("/admin/")
  await signIn(page, credA.token)
  await heading(page, "Dashboard")
  await page.getByText(xssPrincipalName, { exact: true }).waitFor()

  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Access" }).click()
  await heading(page, xssGroup)

  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await heading(page, "Media")
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByText(xssFolder, { exact: true }).waitFor()
  await page.getByRole("list", { name: "Media assets" }).getByRole("button").first().click()
  const inspector = page.getByRole("region", { name: "Asset details" })
  assert.equal(await inspector.getByLabel("Alt text").inputValue(), xssAlt)
  assert.equal(await inspector.getByLabel("Attribution").inputValue(), xssAttr)

  const xssCheck = await page.evaluate(() => ({
    executed: window.__xss ?? null,
    injectedImgs: document.querySelectorAll("img[src='x']").length,
    injectedSvgs: document.querySelectorAll("svg[onload]").length,
  }))
  assert.deepEqual(xssCheck, { executed: null, injectedImgs: 0, injectedSvgs: 0 })
})

test("session expiry and 401 revocation scrub Space-scoped URL query parameters and revoke Blob URLs", async t => {
  const { page, origin, cli, spaceA, spaceB, adminA, adminB, issue } = await setup(t)
  const credA = issue(spaceA, adminA, 300)
  const credB = issue(spaceB, adminB, 300)

  const folderA = (await apiJson(origin, credA.token, "folders", {
    method: "POST",
    body: { name: "SpaceA Private", parent_id: null },
  })).data
  const qs = new URLSearchParams({ folder_id: folderA.id, filename: "secret.png" })
  const up = await fetch(origin + "/v1/manage/assets?" + qs, {
    method: "POST",
    headers: { Authorization: "Bearer " + credA.token, "Content-Type": "image/png" },
    body: makePng(4, 4),
  })
  assert.equal(up.status, 201)

  // Case 1: 401 revocation while on /admin/media?folder=<folderA.id> must scrub ?folder= from URL and revoke Blob URLs.
  await page.goto("/admin/")
  await signIn(page, credA.token)
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await page.getByRole("navigation", { name: "Media folders" }).getByRole("button", { name: "SpaceA Private", exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 1)
  assert.equal(new URL(page.url()).searchParams.get("folder"), folderA.id)

  cli("identity", "revoke", "--space", spaceA, "--credential", credA.credential_id)
  await button(page, "Refresh").click()
  await heading(page, "Sign in")

  assert.equal(new URL(page.url()).search, "", "Space A folder query param must be cleared on 401 revocation")
  assert.ok(!page.url().includes(folderA.id), "Space A folder ID must not remain in browser URL")
  assert.deepEqual(await page.evaluate(() => window.__activeBlobUrls()), [])

  // Signing in to Space B immediately after must not inherit Space A's folder query parameter.
  await signIn(page, credB.token)
  await heading(page, "Media")
  await page.getByText("No media folders yet").waitFor()
  assert.ok(!page.url().includes(folderA.id))
  await button(page, "Sign out").click()
  await heading(page, "Sign in")

  // Case 2: Session timer expiry while on /admin/media?folder=<folderA.id> must also scrub ?folder= and revoke Blob URLs.
  const shortA = issue(spaceA, adminA, 2)
  await page.goto("/admin/")
  await signIn(page, shortA.token)
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await page.getByRole("navigation", { name: "Media folders" }).getByRole("button", { name: "SpaceA Private", exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 1)
  assert.equal(new URL(page.url()).searchParams.get("folder"), folderA.id)

  await page.getByText(/session expired/).waitFor({ timeout: 6000 })
  await heading(page, "Sign in")
  assert.equal(new URL(page.url()).search, "", "Space A folder query param must be cleared on session expiry")
  assert.ok(!page.url().includes(folderA.id))
  assert.deepEqual(await page.evaluate(() => window.__activeBlobUrls()), [])
})

test("admin renders newer entry/discussion/usage/preview fields text-safely, blocks unsafe preview handoffs, and tears down preview state on 401", async t => {
  const { page, origin, cli, spaceA, adminA, issue } = await setup(t)
  const credA = issue(spaceA, adminA, 300)

  // Seed XSS payloads in Entry title, rich-text body, discussion comment, and AssetUsage title.
  const xssTitle = "<img src=x onerror=\"window.__xss='entry_title'\">"
  const xssBody = "<svg onload=\"window.__xss='rich_text'\">"
  const xssComment = "<img src=x onerror=\"window.__xss='discussion'\">"

  const folder = (await apiJson(origin, credA.token, "folders", {
    method: "POST",
    body: { name: "UsageFolder", parent_id: null },
  })).data
  const up = await fetch(origin + "/v1/manage/assets?" + new URLSearchParams({ folder_id: folder.id, filename: "used.png", alt_text: "Safe alt" }), {
    method: "POST",
    headers: { Authorization: "Bearer " + credA.token, "Content-Type": "image/png" },
    body: makePng(8, 8),
  })
  assert.equal(up.status, 201)
  const asset = await up.json()

  const created = await apiJson(origin, credA.token, "entries", {
    method: "POST",
    body: {
      type_key: "rich_article",
      slug: "xss-entry",
      title: xssTitle,
      content: {
        title: xssTitle,
        body: {
          version: 1,
          blocks: [
            { type: "paragraph", children: [{ type: "text", text: xssBody }] },
            { type: "image", asset_id: asset.id },
          ],
        },
      },
    },
  })
  assert.equal(created.status, 201)
  const entry = created.data

  const disc = await apiJson(origin, credA.token, `entries/${entry.id}/discussions`, {
    method: "POST",
    body: { revision_id: entry.draft_revision_id, body: xssComment },
  })
  assert.equal(disc.status, 201)

  await page.goto(`/admin/entries/${entry.id}/edit`)
  await signIn(page, credA.token)
  await page.getByLabel("Entry title", { exact: true }).waitFor()
  assert.equal(await page.getByLabel("Entry title", { exact: true }).inputValue(), xssTitle)

  // Verify Preview component rejects every unsafe handoff_url (data:, userinfo, query, fragment, bidi, percent-encoded CRLF, same-origin).
  const badUrls = [
    "data:text/html,<script>alert(1)</script>",
    "https://user:pass@preview.example.com/handoff",
    "https://@preview.example.com/handoff",
    "https://preview.example.com/handoff?secret=1",
    "https://preview.example.com/handoff#frag",
    "https://preview.example.com/handoff\u202e",
    "https://preview.example.com/handoff%0d%0a",
    origin + "/admin/fake-preview",
  ]
  for (const badUrl of badUrls) {
    await page.unroute("**/preview-destinations")
    await page.route("**/preview-destinations", route =>
      route.fulfill({ json: [{ audience: "<img src=x onerror=\"window.__xss='aud'\">", handoff_url: badUrl }] }),
    )
    const previewBtn = button(page, "Preview")
    if ((await previewBtn.getAttribute("aria-expanded")) !== "true") {
      await previewBtn.click()
    }
    await button(page, "Preview saved draft").click()
    await page.getByText(/destination is invalid/).waitFor()
    await previewBtn.click()
  }

  // Visit Media inspector -> Where used tab to verify AssetUsage renders xssTitle safely as text.
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await heading(page, "Media")
  await page.getByRole("list", { name: "Media assets" }).getByRole("button").first().click()
  const inspector = page.getByRole("region", { name: "Asset details" })
  await inspector.getByText(xssTitle, { exact: true }).waitFor()

  // Confirm zero XSS execution across Entry editor, Preview destinations, and AssetUsage.
  const xssCheck = await page.evaluate(() => ({
    executed: window.__xss ?? null,
    injectedImgs: document.querySelectorAll("img[src='x']").length,
    injectedSvgs: document.querySelectorAll("svg[onload]").length,
  }))
  assert.deepEqual(xssCheck, { executed: null, injectedImgs: 0, injectedSvgs: 0 })

  // Follow the Usage link back to entry edit (preserving in-memory session and loading image blob URL),
  // make an unsaved edit, then revoke credential and verify 401 scrubs URL & revokes all Blob URLs.
  await inspector.getByRole("link", { name: xssTitle, exact: true }).click()
  await page.getByLabel("Entry title", { exact: true }).waitFor()
  await page.getByLabel("Entry title", { exact: true }).fill("Edited before 401")
  cli("identity", "revoke", "--space", spaceA, "--credential", credA.credential_id)
  await button(page, "Save draft").click()
  await heading(page, "Sign in")
  assert.ok(!page.url().includes(entry.id), "Entry ID must be scrubbed from browser URL on 401 revocation")
  assert.deepEqual(await page.evaluate(() => window.__activeBlobUrls()), [])
})
