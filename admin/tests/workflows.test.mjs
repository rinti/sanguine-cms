import assert from "node:assert/strict"
import { test } from "node:test"
import { setup, button, heading, signIn, checkBrowserState, apiJson, grantAction } from "./editor-fixture.mjs"

const link = (page, name) => page.getByRole("link", { name, exact: true })
const see = (page, text) => page.getByText(text, { exact: typeof text === "string" }).first().waitFor()
const expand = (page, text) => page.locator("summary", { hasText: text }).click()

async function fixture(t) {
  const app = await setup(t, { production: true })
  const { origin, spaceA, adminA, viewerA, issue } = app
  const admin = issue(spaceA, adminA).token
  const reviewer = issue(spaceA, viewerA).token
  async function request(path, method = "GET", body, token = admin, expected = [200, 201]) {
    const { status, data } = await apiJson(origin, token, path, { method, body })
    assert.ok(expected.includes(status), path + " " + status + " " + JSON.stringify(data))
    return data
  }
  const entry = await request("entries", "POST", {
    slug: "report", title: "Report", type_key: "page",
    content: { title: "Report", body: [
      { id: "intro", kind: "heading", value: { level: 2, text: "Private draft copy" } },
      { id: "end", kind: "heading", value: { level: 2, text: "Next steps" } },
    ] },
  })
  const path = "entries/" + entry.id
  const scope = { kind: "entry", id: entry.id }
  const grant = (action, add = true) => grantAction(origin, admin, scope, viewerA, action, add)
  async function policy() {
    await grant("review")
    await grant("view_draft")
    const result = await request("review-policies", "POST", {
      name: "News", stages: [{ principal_ids: [viewerA, adminA] }],
    })
    await request("review-policies/assignments", "PUT", { scope, policy_id: result.id })
  }
  async function open(page, route = path + "/edit", token = admin) {
    await page.goto("/admin/" + route)
    await signIn(page, token)
  }
  return { ...app, admin, reviewer, path, entry, request, grant, policy, open }
}

test("submit, inspect, discuss a Part, request changes, approve a new draft and schedule a release", async t => {
  const { page, origin, admin, reviewer, path, entry, request, policy, open } = await fixture(t)
  await policy()
  const desk = await page.context().browser().newPage({ baseURL: origin, viewport: { width: 1366, height: 850 } })
  desk.setDefaultTimeout(9000)
  await open(page)
  await see(page, /Review required · Stage 1 of 1/)
  assert.ok(await button(page, "Publish").isDisabled())
  await button(page, "Submit for review").click()
  await see(page, /Pending review/)
  await checkBrowserState(page, [admin])

  await open(desk, "reviews", reviewer)
  await heading(desk, "Assigned to you")
  await link(desk, "Inspect revision " + entry.draft_revision_id).click()
  await desk.getByRole("region", { name: "Revision inspection" }).getByText(/Private draft copy/).waitFor()
  await link(desk, "Edit draft").click()
  await see(desk, /Pending review/)
  await expand(desk, "Discussions")
  await desk.getByLabel("Anchor").selectOption("intro")
  const text = "<b>Revise opening</b>"
  await desk.getByLabel("New comment").fill(text)
  await button(desk, "Open thread").click()
  await see(desk, text)
  assert.equal(await desk.locator(".comment-body b").count(), 0)
  await see(desk, "Part intro")
  await desk.getByLabel("Reply text").fill("Please shorten")
  await button(desk, "Reply").click()
  await see(desk, "Please shorten")
  await button(desk, "Resolve").click()
  await button(desk, "Reopen").click()
  await button(desk, "Resolve").waitFor()
  await checkBrowserState(desk, [reviewer])
  await link(desk, "Reviews").click()
  await button(desk, "Request changes").waitFor()
  assert.ok(await button(desk, "Request changes").isDisabled())
  await desk.getByLabel("Reason for changes").fill("Shorten the intro")
  await button(desk, "Request changes").click()
  await see(desk, /No pending reviews/)
  await button(page, "Refresh entry").click()
  await see(page, "Shorten the intro")
  assert.equal(await button(page, "Submit for review").count(), 0)
  await expand(page, "Discussions")
  await page.getByLabel("New comment").fill("Revision note")
  await button(page, "Open thread").click()
  await see(page, "Revision note")
  await page.getByTitle("Move down (Alt+Down)", { exact: true }).first().click()
  await page.getByLabel("Entry title", { exact: true }).fill("Revised report")
  await button(page, "Save draft").click()
  await see(page, /Draft saved/)
  await see(page, "moved")
  await see(page, "outdated")
  await checkBrowserState(page)
  await button(page, "Submit for review").click()
  await see(page, /Pending review/)
  await button(desk, "Refresh inbox").click()
  const revision = (await request(path)).draft_revision_id
  assert.notEqual(revision, entry.draft_revision_id)
  await link(desk, "Inspect revision " + revision).waitFor()
  await button(desk, "Approve").click()
  await see(desk, /Review approved/)
  await button(page, "Refresh entry").click()
  await see(page, /Approved · Stage/)
  assert.ok(await button(page, "Publish").isEnabled())
  await expand(page, "Schedule")
  const local = "2035-06-11T12:15"
  const [zone, ms] = await page.evaluate(value =>
    [Intl.DateTimeFormat().resolvedOptions().timeZone, new Date(value).getTime()], local)
  await see(page, "Local time zone · " + zone)
  await page.getByLabel("Publish at (local)").fill(local)
  await page.getByLabel("Expire at (local)").fill("2035-06-10T12:15")
  await see(page, "Expiry must follow publication.")
  await page.getByLabel("Expire at (local)").fill("2035-06-12T12:15")
  await button(page, "Review schedule").click()
  await see(page, "Confirm these times in " + zone + " and UTC")
  await page.locator("time", { hasText: "UTC " + new Date(ms).toISOString() }).waitFor()
  assert.deepEqual(await request(path + "/schedules"), [])
  await checkBrowserState(page)
  await button(page, "Confirm schedule").click()
  await button(page, "Cancel publication").waitFor()
  const pair = await request(path + "/schedules")
  assert.equal(pair.length, 2)
  assert.equal(pair[0].run_at_ms, ms)
  assert.ok(pair.every(item => item.target_revision_id === revision && item.status === "pending"))
  await button(page, "Cancel publication").click()
  await see(page, "cancelled")
  await button(page, "Cancel expiry").click()
  await page.getByText("cancelled", { exact: true }).nth(1).waitFor()
  assert.equal((await request(path)).published_revision_id, null)
  await page.getByLabel("Entry title", { exact: true }).fill("New changes")
  await see(page, /Saving a new draft invalidates/)
  await button(page, "Save draft").click()
  await see(page, /Earlier approvals are stale/)
  assert.ok(await button(page, "Publish").isDisabled())
})

test("deny self-approval, revoked transitions and missing rail capabilities, recover from stale threads", async t => {
  const { page, entry, path, policy, request, open, grant, reviewer, issue, spaceA, authorA } = await fixture(t)
  await policy()
  const review = await request(path + "/reviews", "POST", { expected_version: entry.version, revision_id: entry.draft_revision_id })
  await open(page, "reviews")
  await see(page, /cannot approve their own/)
  assert.ok(await button(page, "Approve").isDisabled())
  await request("reviews/" + review.id + "/approve", "POST", { expected_version: 1, stage_index: 0 }, undefined, [403])
  await checkBrowserState(page)
  await button(page, "Cancel").click()
  await see(page, "Review cancelled.")
  await request(path + "/reviews", "POST", { expected_version: entry.version, revision_id: entry.draft_revision_id })
  await open(page, "reviews", reviewer)
  await button(page, "Approve").waitFor()
  await grant("review", false)
  await button(page, "Approve").click()
  await see(page, /Record unavailable|Permission denied/)
  const thread = await request(path + "/discussions", "POST", { revision_id: entry.draft_revision_id, body: "First" })
  await open(page)
  await expand(page, "Discussions")
  await see(page, "First")
  await request(path + "/discussions/" + thread.id + "/replies", "POST", { body: "Another reply" })
  await button(page, "Resolve").click()
  await see(page, /Conflict. Refresh/)
  await button(page, "Refresh discussions").click()
  await see(page, "Another reply")
  await button(page, "Resolve").click()
  await see(page, "Resolved")
  await open(page, path + "/edit", reviewer)
  await expand(page, "Discussions")
  await see(page, /Only the creator/)
  assert.equal(await button(page, "Reopen").count(), 0)
  await expand(page, "Schedule")
  await see(page, /Publish permission is required/)
  const limited = issue(spaceA, authorA).token
  for (const route of ["reviews", "audit"]) {
    await open(page, route, limited)
    await see(page, /Access denied/)
    assert.equal(await link(page, "Reviews").count() + await link(page, "Audit").count(), 0)
  }
})

test("filter scoped audit pages by Entry, actor, action and UTC range, then switch Space", async t => {
  const { page, adminA, spaceB, adminB, issue, entry, path, request, open, grant, reviewer } = await fixture(t)
  await grant("audit")
  for (let i = 0; i < 12; i++) {
    await request(path + "/discussions", "POST", { revision_id: entry.draft_revision_id, body: "Editorial note " + i })
  }
  await open(page, "audit", reviewer)
  await link(page, "Audit").waitFor()
  await page.getByLabel("Entry ID").fill(entry.id)
  await page.getByLabel("Actor ID").fill(adminA)
  await page.getByLabel("Action", { exact: true }).fill("discussion.open")
  await page.getByLabel("From (UTC)").fill("2020-01-01T00:00")
  await page.getByLabel("To (UTC)").fill("2035-01-01T00:00")
  const query = page.waitForRequest(r => r.url().includes("audit?entry_id="))
  await button(page, "Apply filters").click()
  const params = new URL((await query).url()).searchParams
  assert.equal(params.get("actor_id"), adminA)
  assert.equal(params.get("action"), "discussion.open")
  assert.equal(params.get("entry_id"), entry.id)
  assert.equal(params.get("from_ms"), String(Date.UTC(2020, 0, 1)))
  assert.equal(params.get("to_ms"), String(Date.UTC(2035, 0, 1)))
  await button(page, "Load more").click()
  await page.locator("article").nth(11).waitFor()
  assert.equal(await page.locator("article").count(), 12)
  assert.doesNotMatch(await page.locator("main").innerText(), /Editorial note|Private draft copy/)
  await checkBrowserState(page, [reviewer])
  await page.getByLabel("Action", { exact: true }).fill("entry.archive")
  await button(page, "Apply filters").click()
  await see(page, /No visible events/)
  await button(page, "Switch Space").click()
  await signIn(page, issue(spaceB, adminB).token)
  await link(page, "Audit").click()
  await page.locator("article").first().waitFor()
  assert.equal(await page.getByLabel("Entry ID").inputValue(), "")
  assert.ok(!(await page.locator("body").innerText()).includes(entry.id))
})

test("schedule history shows executed and skipped worker outcomes and older replies remain accessible", async t => {
  const { page, open, entry, spaceA, cli, path, request, policy } = await fixture(t)
  const release = async expected_version => {
    await request(path + "/schedules", "POST", { expected_version, publish_at_ms: Date.now() })
    assert.equal(cli("jobs", "run-schedules", "--space", spaceA), "1")
  }
  await release(entry.version)
  const live = await request(path)
  assert.equal(live.published_revision_id, entry.draft_revision_id)
  const draft = await request(path + "/draft", "PUT", {
    expected_version: live.version, title: "Next edition", content: entry.content,
  })
  await policy()
  await release(draft.version)
  const thread = await request(path + "/discussions", "POST", {
    revision_id: draft.draft_revision_id, body: "First comment",
  })
  for (let i = 1; i <= 10; i++) {
    await request(path + "/discussions/" + thread.id + "/replies", "POST", { body: "Reply " + i })
  }
  await open(page)
  const summary = page.locator("summary", { hasText: "Schedule" })
  await summary.focus()
  await page.keyboard.press("Enter")
  await see(page, "executed")
  await see(page, "skipped")
  await see(page, "review_incomplete")
  await expand(page, "Discussions")
  await button(page, "Older comments").click()
  await see(page, "First comment")
  assert.equal(await page.locator(".comment-body").count(), 11)
  await checkBrowserState(page)
})

test("reject a skipped local hour, confirm the repeated hour in UTC and clear private panels on switch", async t => {
  const { page, open, origin, request, path, spaceB, adminB, issue, entry } = await fixture(t)
  const local = await page.context().browser().newPage({
    baseURL: origin, timezoneId: "Europe/Stockholm", viewport: { width: 360, height: 740 },
  })
  local.setDefaultTimeout(9000)
  await open(local)
  await expand(local, "Schedule")
  await see(local, "Local time zone · Europe/Stockholm")
  await local.getByLabel("Publish at (local)").fill("2035-03-25T02:30")
  await see(local, /Choose valid future local times/)
  assert.ok(await button(local, "Review schedule").isDisabled())
  await local.getByLabel("Publish at (local)").fill("2035-10-28T02:30")
  await button(local, "Review schedule").click()
  await see(local, /UTC 2035-10-28T00:30:00.000Z/)
  await button(local, "Confirm schedule").click()
  await button(local, "Cancel publication").waitFor()
  assert.equal((await request(path + "/schedules"))[0].run_at_ms, Date.UTC(2035, 9, 28, 0, 30))
  await expand(local, "Discussions")
  await local.getByLabel("New comment").fill("Space A feedback")
  await local.getByLabel("Expire at (local)").fill("2035-11-15T12:15")
  await button(local, "Switch Space").click()
  await signIn(local, issue(spaceB, adminB).token)
  await link(local, "Reviews").click()
  await see(local, /No pending reviews/)
  assert.equal(await local.locator(".workflow-panel").count(), 0)
  assert.ok(!local.url().includes(entry.id))
  await checkBrowserState(local)
})
