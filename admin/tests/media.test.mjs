import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer as createSocket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { deflateSync } from "node:zlib"
import { chromium } from "playwright"
import { createServer, preview } from "vite"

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

function makePng(width = 2, height = 2) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0
    for (let x = 0; x < width; x++) {
      const off = y * rowSize + 1 + x * 3
      raw[off] = 150
      raw[off + 1] = 22
      raw[off + 2] = 51
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

function makePdf(extraBytes = 0) {
  const pad = extraBytes > 0 ? `% ${"A".repeat(extraBytes)}\n` : ""
  return Buffer.from(
    "%PDF-1.4\n" +
    pad +
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n" +
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n" +
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\n" +
    "trailer<< /Root 1 0 R >>\n%%EOF\n",
    "utf8",
  )
}

async function setup(t, { production = false, maxUploadBytes } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sanguine-media-admin-"))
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
    ...(maxUploadBytes ? { SANGUINE_MAX_UPLOAD_BYTES: String(maxUploadBytes) } : {}),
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
  const space = cli("identity", "create-space", "--locale", "en")
  const manage = (command, ...args) => cli("identity", command, "--space", space, ...args)
  const adminUser = manage("provision", "--kind", "user", "--name", "Alice Admin")
  manage("first-admin", "--principal", adminUser)

  function issue(principal = adminUser, ttl = 300, scope = "manage", target = space) {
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
  const context = await browser.newContext({
    baseURL: origin,
    acceptDownloads: true,
    viewport: production ? { width: 360, height: 740 } : { width: 1366, height: 850 },
  })
  await context.addInitScript(() => {
    const created = []
    const revoked = []
    const active = new Set()
    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = blob => {
      const url = origCreate(blob)
      created.push(url)
      active.add(url)
      return url
    }
    URL.revokeObjectURL = url => {
      revoked.push(url)
      active.delete(url)
      return origRevoke(url)
    }
    window.__objectUrlTracker = {
      snapshot: () => ({
        created: [...created],
        revoked: [...revoked],
        active: [...active],
      }),
    }
  })

  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  page.on("console", event => diagnostics.push(event.text()))
  page.on("request", request => diagnostics.push(request.url()))
  const errors = []
  page.on("pageerror", err => errors.push(String(err)))
  t.after(() => assert.deepEqual(errors, []))

  return { page, space, adminUser, manage, issue, origin, listen, cli }
}

const field = page => page.getByLabel("Personal credential", { exact: true })
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor()
const button = (page, name) => page.getByRole("button", { name, exact: true })
const assetCard = (page, name) => page.getByRole("list", { name: "Media assets" }).getByRole("button", { name })
const folderButton = (page, name) => page.getByRole("navigation", { name: "Media folders" }).getByRole("button", { name, exact: true })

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
    const domUrls = Array.from(document.querySelectorAll("img[src], a[href], object[data], iframe[src]"))
      .map(el => el.getAttribute("src") || el.getAttribute("href") || el.getAttribute("data") || "")
    const leaked = forbidden.some(tok =>
      domUrls.some(url => url.includes(tok)) || location.href.includes(tok),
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

async function tracker(page) {
  return page.evaluate(() => window.__objectUrlTracker.snapshot())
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

async function apiUpload(origin, token, folderId, filename, mime, bytes) {
  const qs = new URLSearchParams({ folder_id: folderId, filename })
  const res = await fetch(origin + "/v1/manage/assets?" + qs, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": mime },
    body: bytes,
  })
  assert.equal(res.status, 201)
  return res.json()
}

test("desktop media folders, PNG upload, PDF drag-and-drop, previews, download, metadata persistence, conflict and archive", async t => {
  const { page, issue, origin } = await setup(t, { production: false })
  const admin = issue()
  const pngBytes = makePng(2, 2)
  const pdfBytes = makePdf()

  await page.goto("/admin/")
  await signIn(page, admin.token)
  await heading(page, "Dashboard")

  // Navigate to Media via authenticated nav rail.
  const mediaNav = page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" })
  await mediaNav.click()
  await heading(page, "Media")
  await page.getByText("No media folders yet").waitFor()

  // Create root folder and nested child folder with HTML-sensitive characters.
  await button(page, "Create first folder").click()
  await page.getByLabel("Folder name").fill("Editorial <shots>")
  await button(page, "Create folder").click()
  await page.getByText("Created folder “Editorial <shots>”.").waitFor()
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Editorial <shots>", { exact: true }).waitFor()

  await button(page, "New folder").click()
  await page.getByLabel("Location").selectOption("active")
  await page.getByLabel("Folder name").fill("Press <docs>")
  await button(page, "Create folder").click()
  await page.getByText("Created folder “Press <docs>”.").waitFor()

  // Verify breadcrumbs show full chain and text-safe rendering.
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" })
  await breadcrumb.getByRole("button", { name: "Editorial <shots>" }).waitFor()
  await breadcrumb.getByText("Press <docs>", { exact: true }).waitFor()
  assert.equal(await page.locator("shots, docs").count(), 0)

  // Keyboard focus visibility check on folder tree item.
  const pressBtn = folderButton(page, "Press <docs>")
  await pressBtn.focus()
  await page.keyboard.press("Tab")
  assert.ok(await page.evaluate(() => document.activeElement?.matches(":focus-visible")))

  // Upload PNG via file input.
  await page.locator("#media-upload-input").setInputFiles({
    name: "hero-banner.png",
    mimeType: "image/png",
    buffer: pngBytes,
  })
  await page.getByText("Uploaded “hero-banner.png”.").waitFor()

  // Wait for authorized thumbnail Blob URL to load cleanly.
  const thumb = page.locator(".media-asset-grid img").first()
  await thumb.waitFor()
  await page.waitForFunction(() => {
    const img = document.querySelector(".media-asset-grid img")
    return Boolean(img && img.src.startsWith("blob:") && img.complete && img.naturalWidth === 2 && img.naturalHeight === 2)
  })

  // Upload PDF via drag-and-drop onto dropzone.
  await page.evaluate(bytes => {
    const dt = new DataTransfer()
    const file = new File([new Uint8Array(bytes)], "press-kit.pdf", { type: "application/pdf" })
    dt.items.add(file)
    const dropzone = document.querySelector(".media-dropzone")
    dropzone.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }))
    dropzone.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }))
    dropzone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }))
  }, Array.from(pdfBytes))
  await page.getByText("Uploaded “press-kit.pdf”.").waitFor()

  // Open PDF in inspector and verify authorized Blob object URL preview.
  await assetCard(page, /press-kit\.pdf/).click()
  const pdfObj = page.locator("object.media-preview-doc")
  await pdfObj.waitFor()
  const pdfDataUrl = await pdfObj.getAttribute("data")
  assert.ok(pdfDataUrl?.startsWith("blob:"), "PDF preview must use Blob object URL")

  // Grab the PNG asset ID from API to verify private byte requests fail without Authorization.
  const listRes = await apiJson(origin, admin.token, "assets?limit=20&offset=0")
  assert.equal(listRes.status, 200)
  const pngAsset = listRes.data.items.find(item => item.filename === "hero-banner.png")
  assert.ok(pngAsset)

  const unauthContent = await fetch(origin + `/v1/manage/assets/${pngAsset.id}/content`)
  assert.equal(unauthContent.status, 401)
  const authContent = await fetch(origin + `/v1/manage/assets/${pngAsset.id}/content`, {
    headers: { Authorization: "Bearer " + admin.token },
  })
  assert.equal(authContent.status, 200)
  assert.equal(authContent.headers.get("x-content-type-options"), "nosniff")
  assert.equal(authContent.headers.get("cache-control"), "private, no-store")
  assert.deepEqual(Buffer.from(await authContent.arrayBuffer()), pngBytes)

  // Open PNG in inspector, check dirty state, discard, edit & save alt_text + attribution.
  await assetCard(page, /hero-banner\.png/).click()
  const inspector = page.getByRole("region", { name: "Asset details" })
  await inspector.getByText("2 × 2 px").waitFor()

  const altField = inspector.getByLabel("Alt text")
  const attrField = inspector.getByLabel("Attribution")
  await altField.fill("Temporary alt")
  await inspector.getByText("Unsaved changes").waitFor()
  await button(page, "Discard changes").click()
  assert.equal(await altField.inputValue(), "")
  assert.equal(await inspector.getByText("Unsaved changes").count(), 0)

  const safeAlt = "Hero <script>alert(1)</script> banner"
  const safeAttr = "Photo by <Alice & Bob>"
  await altField.fill(safeAlt)
  await attrField.fill(safeAttr)
  await inspector.getByText("Unsaved changes").waitFor()
  await button(page, "Save metadata").click()
  await inspector.getByText("Metadata saved.").waitFor()
  await inspector.getByText("v2", { exact: true }).waitFor()

  // Download via authorized fetch and confirm downloaded file bytes match.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Download").click(),
  ])
  assert.equal(download.suggestedFilename(), "hero-banner.png")
  const downloadedPath = await download.path()
  assert.ok(downloadedPath)
  assert.deepEqual(await readFile(downloadedPath), pngBytes)

  await checkBrowserState(page, [admin.token])

  // Verify alt_text and attribution persist across full page reload and re-sign-in.
  await page.reload()
  await heading(page, "Sign in")
  await signIn(page, admin.token)
  await heading(page, "Media")
  await assetCard(page, /hero-banner\.png/).click()
  await inspector.waitFor()
  assert.equal(await inspector.getByLabel("Alt text").inputValue(), safeAlt)
  assert.equal(await inspector.getByLabel("Attribution").inputValue(), safeAttr)
  assert.equal(await page.locator("script").filter({ hasText: "alert(1)" }).count(), 0)

  // Trigger stale-version conflict behind the browser.
  const concurrent = await apiJson(origin, admin.token, `assets/${pngAsset.id}`, {
    method: "PATCH",
    body: { version: 2, alt_text: "Server updated alt" },
  })
  assert.equal(concurrent.status, 200)
  assert.equal(concurrent.data.version, 3)

  await inspector.getByLabel("Alt text").fill("Stale browser edit")
  await button(page, "Save metadata").click()
  await inspector.getByText(/Version conflict/).waitFor()
  await button(page, "Reload latest version").click()
  await inspector.getByText("Loaded latest version.").waitFor()
  await inspector.getByText("v3", { exact: true }).waitFor()
  assert.equal(await inspector.getByLabel("Alt text").inputValue(), "Server updated alt")

  // Archive dialog: Escape closes and returns focus to Archive asset trigger.
  const archiveTrigger = button(page, "Archive asset")
  await archiveTrigger.click()
  const dialog = page.getByRole("dialog")
  await dialog.waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel")
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Archive asset")

  // Archive dialog: Cancel button closes and returns focus.
  await archiveTrigger.click()
  await dialog.waitFor()
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await dialog.waitFor({ state: "hidden" })
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Archive asset")

  // Archive dialog: Confirm removes asset from active grid.
  await archiveTrigger.click()
  await dialog.getByRole("button", { name: "Confirm archive", exact: true }).click()
  await page.getByText("Asset archived.").waitFor()
  assert.equal(await assetCard(page, /hero-banner\.png/).count(), 0)

  // Sign out revokes all remaining Blob object URLs.
  await button(page, "Sign out").click()
  await heading(page, "Sign in")
  const snap = await tracker(page)
  assert.ok(snap.created.length >= 2, "expected thumbnail/preview object URLs to be created")
  assert.deepEqual(snap.active, [], "all object URLs must be revoked on sign-out")
})

test("rejected active/mismatched file types (415), oversized upload (413), 403 upload error, and aborted upload recovery", async t => {
  const { page, issue } = await setup(t, { production: false, maxUploadBytes: 4096 })
  const admin = issue()
  const pngBytes = makePng(2, 2)

  await page.goto("/admin/media")
  await signIn(page, admin.token)
  await heading(page, "Media")

  await button(page, "Create first folder").click()
  await page.getByLabel("Folder name").fill("Uploads")
  await button(page, "Create folder").click()
  await page.getByText("This folder is empty").waitFor()

  // 1. Active SVG rejected with 415.
  await page.locator("#media-upload-input").setInputFiles({
    name: "active.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  })
  await page.getByText(/Unsupported or mismatched file type \(415\)/).waitFor()
  await page.getByRole("button", { name: "Dismiss upload status for active.svg" }).click()

  // 2. Mismatched PNG (HTML bytes declared as image/png) rejected with 415.
  await page.locator("#media-upload-input").setInputFiles({
    name: "spoofed.png",
    mimeType: "image/png",
    buffer: Buffer.from("<!doctype html><script>alert(1)</script>"),
  })
  await page.getByText(/Unsupported or mismatched file type \(415\)/).waitFor()
  await page.getByRole("button", { name: "Dismiss upload status for spoofed.png" }).click()

  // 3. Oversized valid PDF (> 4096 bytes) rejected with 413.
  await page.locator("#media-upload-input").setInputFiles({
    name: "too-big.pdf",
    mimeType: "application/pdf",
    buffer: makePdf(5000),
  })
  await page.getByText(/maximum upload size limit \(413\)/).waitFor()
  await page.getByRole("button", { name: "Dismiss upload status for too-big.pdf" }).click()

  // 4. Explicit 403 error reporting on upload.
  await page.route("**/v1/manage/assets?*", route => {
    if (route.request().method() === "POST") {
      return route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "forbidden", path: "" } }),
      })
    }
    return route.continue()
  }, { times: 1 })
  await page.locator("#media-upload-input").setInputFiles({
    name: "denied.png",
    mimeType: "image/png",
    buffer: pngBytes,
  })
  await page.getByText(/Permission denied \(403\)/).waitFor()
  await page.getByRole("button", { name: "Dismiss upload status for denied.png" }).click()

  // 5. Aborted upload recovery: hold POST in flight, click Cancel upload, then verify subsequent real upload succeeds.
  const started = Promise.withResolvers()
  const hold = Promise.withResolvers()
  await page.route("**/v1/manage/assets?*", async route => {
    if (route.request().method() !== "POST") return route.continue()
    started.resolve()
    await hold.promise
    try {
      await route.abort()
    } catch {
      // Request already aborted by browser XHR.abort().
    }
  }, { times: 1 })

  await page.locator("#media-upload-input").setInputFiles({
    name: "canceled.png",
    mimeType: "image/png",
    buffer: pngBytes,
  })
  await Promise.race([started.promise, delay(5000).then(() => assert.fail("upload never started"))])
  await page.locator("progress").waitFor()
  await page.getByRole("button", { name: "Cancel upload of canceled.png" }).click()
  await page.getByText("Upload canceled.").waitFor()
  hold.resolve()
  await page.unrouteAll({ behavior: "wait" })

  // Folder is still empty; now upload a real PNG and confirm full recovery.
  await page.getByText("This folder is empty").waitFor()
  await page.locator("#media-upload-input").setInputFiles({
    name: "recovered.png",
    mimeType: "image/png",
    buffer: pngBytes,
  })
  await page.getByText("Uploaded “recovered.png”.").waitFor()
  await assetCard(page, /recovered\.png/).waitFor()
  await checkBrowserState(page, [admin.token])
})

test("inaccessible folders, no-permission state, pagination, Space switch wipe and object URL revocation at 360px", async t => {
  const { page, space, manage, issue, origin, cli } = await setup(t, { production: true })
  const admin = issue()
  const noAccessUser = manage("provision", "--kind", "user", "--name", "NoAccess")
  const scopedUser = manage("provision", "--kind", "user", "--name", "Scoped")
  const otherSpace = cli("identity", "create-space", "--locale", "en")
  const otherAdmin = cli("identity", "provision", "--space", otherSpace, "--kind", "user", "--name", "OtherAdmin")
  cli("identity", "first-admin", "--space", otherSpace, "--principal", otherAdmin)

  // Seed folders and 13 PNG assets in Space A via API.
  const secretFolder = (await apiJson(origin, admin.token, "folders", {
    method: "POST", body: { name: "Secret Vault", parent_id: null },
  })).data
  const sharedFolder = (await apiJson(origin, admin.token, "folders", {
    method: "POST", body: { name: "Shared Desk", parent_id: null },
  })).data
  const galleryFolder = (await apiJson(origin, admin.token, "folders", {
    method: "POST", body: { name: "Gallery", parent_id: null },
  })).data

  // Grant Scoped user `media` ONLY on Shared Desk.
  const dirRes = await apiJson(origin, admin.token, "policy/directory", {
    method: "POST", body: { scope: { kind: "folder", id: sharedFolder.id }, limit: 50, offset: 0 },
  })
  const grantRes = await apiJson(origin, admin.token, "policy/grants", {
    method: "POST",
    body: {
      scope: { kind: "folder", id: sharedFolder.id },
      version: dirRes.data.version,
      add: true,
      value: { subject: "principal", id: scopedUser, action: "media" },
    },
  })
  assert.equal(grantRes.status, 200)

  const pngBytes = makePng(2, 2)
  for (let i = 1; i <= 13; i++) {
    await apiUpload(origin, admin.token, galleryFolder.id, `photo-${String(i).padStart(2, "0")}.png`, "image/png", pngBytes)
  }

  // 1. Identity-scoped credential hides Media nav and denies /admin/media.
  const idToken = issue(undefined, 120, "identity")
  await page.goto("/admin/media")
  await signIn(page, idToken.token)
  await heading(page, "Manage credential required")
  assert.equal(await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).count(), 0)
  await checkBrowserState(page, [idToken.token])
  await button(page, "Sign out").click()

  // 2. Manage-scoped user with no accessible folders sees actionable permission message.
  const noAccessCred = issue(noAccessUser)
  await page.goto("/admin/media")
  await signIn(page, noAccessCred.token)
  await heading(page, "No accessible media folders")
  await page.getByRole("link", { name: "Check my access" }).waitFor()
  await checkBrowserState(page, [noAccessCred.token])
  await button(page, "Sign out").click()

  // 3. Scoped user sees only Shared Desk, can create subfolder, and gets permission-denied for Secret Vault.
  const scopedCred = issue(scopedUser)
  await page.goto("/admin/media")
  await signIn(page, scopedCred.token)
  await heading(page, "Media")
  await folderButton(page, "Shared Desk").waitFor()
  assert.equal(await page.locator("body").textContent().then(txt => txt.includes("Secret Vault")), false)

  await button(page, "New folder").click()
  await page.getByLabel("Folder name").fill("Desk Sub")
  await button(page, "Create folder").click()
  await page.getByText("Created folder “Desk Sub”.").waitFor()
  await checkBrowserState(page, [scopedCred.token])

  // Navigate directly to inaccessible folder ID -> shows denied state without upload zone.
  await page.goto(`/admin/media?folder=${encodeURIComponent(secretFolder.id)}`)
  // Reloading clears in-memory session; sign in again while preserving target query URL!
  await signIn(page, scopedCred.token)
  await heading(page, "Folder unavailable or access denied")
  assert.equal(await page.locator(".media-dropzone").count(), 0)
  await button(page, "Open accessible folder").click()
  await page.getByText("This folder is empty").waitFor()
  await checkBrowserState(page, [scopedCred.token])
  await button(page, "Sign out").click()

  // 4. Admin pagination, list/grid toggle, object URL revocation on page change, folder switch, unmount & Space switch at 360px.
  await page.goto(`/admin/media?folder=${encodeURIComponent(galleryFolder.id)}`)
  await signIn(page, admin.token)
  await heading(page, "Media")
  await page.getByText("Showing 1–12+").waitFor()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 12)
  await checkBrowserState(page, [admin.token])

  // Toggle List and Grid views cleanly on 360px.
  await button(page, "List").click()
  assert.equal(await button(page, "List").getAttribute("aria-pressed"), "true")
  await checkBrowserState(page, [admin.token])
  await button(page, "Grid").click()

  const page1Snap = await tracker(page)
  const page1Active = new Set(page1Snap.active)
  assert.equal(page1Active.size, 12)

  // Page change revokes all page 1 object URLs.
  await button(page, "Next").click()
  await page.getByText("Showing 13–13").waitFor()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 1)
  const page2Snap = await tracker(page)
  for (const oldUrl of page1Active) {
    assert.ok(!page2Snap.active.includes(oldUrl), "page 1 object URL must be revoked on page change")
  }
  assert.equal(page2Snap.active.length, 1)

  // Folder switch revokes page 2 object URL.
  await folderButton(page, "Shared Desk").click()
  await page.getByText("This folder is empty").waitFor()
  assert.deepEqual((await tracker(page)).active, [], "object URLs must be revoked on folder switch")

  // Switch back to Gallery, then unmount by navigating to My identity -> revokes all object URLs.
  await folderButton(page, "Gallery").click()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 12)
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "My identity" }).click()
  await heading(page, "My identity")
  assert.deepEqual((await tracker(page)).active, [], "object URLs must be revoked on unmount")

  // Return to Media, load thumbnails, then Switch Space -> wipes state and revokes all object URLs.
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await folderButton(page, "Gallery").click()
  await page.waitForFunction(() => document.querySelectorAll(".media-asset-grid img[src^='blob:']").length === 12)

  await button(page, "Switch Space").click()
  await heading(page, "Sign in")
  assert.deepEqual((await tracker(page)).active, [], "object URLs must be revoked on Space switch")

  const otherCred = issue(otherAdmin, 300, "manage", otherSpace)
  await signIn(page, otherCred.token)
  await heading(page, "Dashboard")
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Media" }).click()
  await page.getByText("No media folders yet").waitFor()
  const bodyText = await page.locator("body").textContent()
  for (const leaked of [space, "Gallery", "Secret Vault", "Shared Desk", "photo-01.png"]) {
    assert.ok(!bodyText.includes(leaked), `Space A data leaked after Space switch: ${leaked}`)
  }
  await checkBrowserState(page, [admin.token, otherCred.token])
})
