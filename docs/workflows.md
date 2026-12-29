# Review and schedule publication

A review policy requires one approval at each ordered stage for the **exact
draft revision**. The last approval leaves the Entry unpublished or keeps
its previous publication live. A publisher can [publish immediately](entries.md#publish-and-withdraw)
or [schedule a release](#schedule-publication-and-expiry). With no applicable assignment,
ordinary publication works directly.

Stop older writers, rebuild the [CLI](../README.md) and run
`./sanguine migrate` before restarting. Migration 14 adds the review tables,
stage and reason columns on audit events, and a trigger for draft changes
and archival. It creates no policies or grants and leaves live pointers intact.

Use a `manage` bearer credential for the Entry's Space. All routes below
start with `/v1/manage`. Send write bodies as JSON. See the
[OpenAPI contract](openapi.json) and [MCP tools](mcp.md#review-a-draft).

## Configure a policy

1. As a Space administrator, use the [access directory](policy.md#management-api)
   to find principal and group IDs. Grant reviewers `review` on their Entries.
   Grant `view_draft` separately if they need to inspect draft content.
2. Send `POST /review-policies` with a nonblank `name` up to 128 UTF-8 bytes
   and a `stages` array of 1–32 objects. Each stage accepts `principal_ids`,
   `group_ids` or both, with 1–100 IDs in total. Use enabled principals and
   Space or Entry groups from the same Space. Duplicate IDs within a set,
   missing references, empty stages and unknown fields return 400.
   The 201 response includes the policy `id` and `version` starting at 1.
3. Send `PUT /review-policies/assignments` with `policy_id` and a `scope`
   containing `kind` (`space` or `entry`) and `id`. This requires `admin`
   at that scope. Save the returned assignment `id`. A second assignment
   at the same anchor returns 409. An Entry assignment covers its subtree.
   The closest Entry anchor wins, including the Entry itself. A Space
   assignment is the fallback even when the root Entry has its own policy.

Space administrators can read `GET /review-policies` for current `policies`
and `assignments`. To replace a policy send `PUT /review-policies/{id}`
with the full name and stages plus its current `expected_version`. All its
assignments follow the new version. To remove an assignment send
`DELETE /review-policies/assignments` with its original scope, `policy_id`
and `assignment_id` set to the returned assignment ID. The next closest
assignment takes effect immediately. Removing the last applicable policy
restores direct publication.

## Submit and decide

Read `GET /entries/{id}/reviews` with `view_draft` for the effective gate on
the current `revision_id`. Send no parameters or body. `HEAD` omits the body.
The response gives the zero-based `stage_index`, `stage_count` and status
`not_required` (zero stages), `unsubmitted` (including after cancellation),
`pending`, `changes_requested` or `approved`. The index defaults to zero
before submission. Only editors can see the current `change_reason`, which
is null otherwise. No reviewer directory is returned. For a required,
unapproved draft, `stale_approval` indicates an invalidated earlier revision
received at least one approval. Refresh after edits and decisions. Publication
rechecks the policy in its write transaction. These reads use the existing
tables and need no further migration.

- With `view_draft` and edit access, send `POST /entries/{id}/reviews`
  with the Entry's `version` as `expected_version` and its
  `draft_revision_id` as `revision_id`. The 201 response starts a new
  request at `version` 1 and zero-based `stage_index` 0. Review actions
  leave the Entry version alone.
- Read `GET /reviews?limit=50&offset=0`. The pending array includes only
  requests where the caller holds scoped `review` and is a named principal
  or current group member at this stage. Both checks precede pagination.
  Order is oldest submission first, then request ID. The default limit is
  50, range 1–100. Offset starts at zero. Use `entry_id` and `revision_id`
  to [read the exact revision](entries.md#revision-history-and-restore).
- Send `POST /reviews/{review_id}/approve`, `/request-changes` or `/cancel`
  with the **request** version as `expected_version`, its current
  `stage_index` and optionally a `reason` up to 1000 UTF-8 bytes. All three
  require live stage membership and `review`. Even an administrator cannot
  approve a revision they authored or submitted. An eligible reviewer can
  act at multiple stages. The response includes the updated request.
- Approval advances one stage or sets `status` to `approved`. A change
  request sets `changes_requested` and requires a new draft before
  resubmission under this assignment and policy version. Cancellation
  sets `cancelled` and allows fresh submission of the same draft.
  Every new request starts at stage zero.

A new draft (including restore or schema upgrade), archival, a change of
effective assignment or a policy version update invalidates the previous
review in the same transaction. Moving an ancestor counts. Moving back or
reattaching the same policy cannot revive approval. Reordering siblings or
moving within the same assignment preserves it. Revoking membership or
permission stops future decisions immediately. Earlier decisions remain
in history. If no eligible reviewer remains, correct access or update the policy.

## Handle conflicts

Missing or inactive credentials return 401. Insufficient authority or
self-approval returns 403. Inaccessible Entries and requests outside the
caller's review permission return 404. A 409 `version_conflict` can mean a
stale guard, an occupied anchor, no policy to submit to, or a request that
already exists or closed. Reload before retrying. A 409 `review_incomplete`
means the exact revision still needs approval under the current assignment.
Withdrawal is independent of review.

Review decisions and [audit and outbox records](events.md) commit together.
Reasons are retained as private editorial text. Keep credentials, personal
data and draft bodies out of them.

## Discuss a revision

Use discussions for feedback that can stay open through approval and
publication. Comments never enter revisions, previews or published content.
Writing a comment requires no edit lease and leaves the Entry version,
draft, approvals and publication unchanged.

Stop older writers and workers, rebuild the CLI and run `./sanguine migrate`
before restarting. Migration 16 adds empty thread and comment tables scoped
to each Space. Existing content and grants need no changes.

Every request requires a `manage` credential and current `view_draft` access
on the Entry. Everyone with that access can read the original anchor and
comments. Keep restricted field values and secrets out of feedback. Render
the text literally, even if it contains markup.

1. Send `POST /v1/manage/entries/{id}/discussions` with a `revision_id` from
   the Entry's [history](entries.md#revision-history-and-restore) and a
   nonblank `body` of up to 4000 UTF-8 bytes. Tabs, carriage returns and
   newlines are allowed. Other C0 control characters are rejected. The
   response is a 201 thread with status `open`, version 1 and one comment.
2. To focus feedback, include `part_id`, `field_path` or both when opening.
   The Part and path must exist and be visible on that revision. Use an
   exact revision diff path up to 1024 bytes. Entry examples include
   `/title`, `/slug` and `/content/title`. For a Part field, pair a path
   such as `/parts/h/value/text` with `part_id` set to `h`. Numeric array
   positions cannot identify a Part.
3. Read `GET /v1/manage/entries/{id}/discussions?status=open&limit=20&offset=0`.
   Omit `status` for all threads or use `resolved` for closed threads.
   The array is sorted by creation time and ID descending. The default
   limit is 20, with a range of 1–100. Each thread includes its ten most
   recent comments in conversation order. If `has_more_comments` is true,
   add `comment_offset=10` to skip the newest ten comments per thread.
   Increase by ten for each older page. Both offsets start at zero.
   Refresh after writes because new threads or replies can shift offsets.
4. Send `POST /v1/manage/entries/{id}/discussions/{thread_id}/replies`
   with just `body` to reply to an open thread. The 201 response includes
   the updated thread with its version incremented.
5. The thread creator or anyone with scoped `review` or `admin` permission
   can send `POST /v1/manage/entries/{id}/discussions/{thread_id}/resolve`
   or use the same path ending in `/reopen`. Send the latest **thread**
   version as `expected_version`. Both return 200 with the new state and
   incremented version.

Each read computes `anchor_state` against the reader's visible draft.

| State | Meaning |
| --- | --- |
| `current` | A whole-revision thread points to the current draft, or the visible field or Part remains at its original location. Editing the text alone keeps a field anchor current. |
| `moved` | The Part has the same ID and kind but a different index or container. Nested containers use the parent Part's stable ID. |
| `outdated` | A whole-revision thread points to an earlier draft, the Part disappeared or changed kind, or the field is missing or unreadable. |

Use a fresh ID for a replacement Part. A different ID at the same position
does not inherit feedback. Reusing the same ID and kind identifies the same
Part, including when restoring an older draft.

Missing or inactive credentials return 401. Missing, foreign or inaccessible
Entries and mismatched threads or revisions return 404. Insufficient
moderation rights return 403. Invalid anchors, comments, unknown or repeated
fields, nulls and bad pagination return 400. A stored revision with an
unsupported schema returns 422. A stale version, duplicate transition or
reply to a resolved thread returns 409 `version_conflict`. Refresh and
check intervening replies before trying again. Each successful write
records an [audit event and outbox job](events.md#what-gets-recorded)
in the same transaction. Both omit the comment text.

### Try a discussion locally

With the compiled CLI and Python 3.10+, run this from the repository root.
The fixture starts a loopback server and creates a temporary Space.

```sh
PYTHONPATH=tests python3 -B - <<'PY'
from test_discussions import Discussions, path

demo = Discussions()
try:
    demo.setUp()
    story = demo.create()
    url = path(story)
    thread = demo.call("POST", url, {
        "revision_id": story["draft_revision_id"], "part_id": "h",
        "field_path": "/parts/h/value/text", "body": "Can we shorten this heading?",
    }, status=201)
    target = f"{url}/{thread['id']}"
    reply = demo.call("POST", target + "/replies", {"body": "Done."}, status=201)
    demo.call("POST", target + "/resolve", {"expected_version": reply["version"]})
    print(demo.call("GET", url + "?status=open&limit=20&offset=0"))
finally:
    demo.doCleanups()
PY
```

Expect `[]`. Run `python3 -B tests/test_discussions.py` for permission,
concurrency, anchor and rollback checks.

## Schedule publication and expiry

Stop old writers and workers, rebuild and run `./sanguine migrate` before
restarting. Migration 15 adds schedule history and gives every live Entry a
publication instance ID. It uses the latest matching publish or reservation
audit time for existing pins, or zero when no such history exists. It creates
no schedules and leaves the current draft and publication in place.

Use a management credential with `view_draft` on the Entry. Creation and
cancellation also require scoped `publish`. Missing credentials return 401.
A hidden or foreign Entry returns 404. A reader without `publish` gets 403
on writes.

1. Send `POST /v1/manage/entries/{id}/schedules` with the Entry's current
   `version` as `expected_version` and at least one of `publish_at_ms`
   and `expire_at_ms`. Use integer UTC Unix milliseconds from 0 to
   9223372036854. Convert local times before sending. Times over one second
   in the past, expiry at or before publication, unknown or repeated fields
   and nulls return 400. Both rows commit together. The 201 response is
   an array of the new schedules. Scheduling leaves the Entry version
   and public visibility unchanged.
2. Publication targets the current draft. An expiry targets the pending
   publication, including one created in the same request, or the current
   live instance if no publication is pending. A stale version, duplicate
   pending action, expiry without a target, or new publication at or before
   an existing expiry returns 409 `version_conflict`. Archived Entries
   return 409 `entry_archived` on creation.
3. Read `GET /v1/manage/entries/{id}/schedules?limit=50&offset=0` for the
   history ordered by `run_at_ms`, then `id`. Limit defaults to 50 and
   accepts 1–100. Offset starts at zero. Each row includes the action,
   target revision, publication instance, creator, timestamps, status
   and nullable reason.
4. Send `DELETE /v1/manage/entries/{id}/schedules/{schedule_id}` without
   a body to cancel one pending row. The 200 response contains the current
   row. Cancellation clears any claim and records one event. Repeating it
   or targeting another terminal state leaves that state unchanged. A
   schedule outside the specified Entry returns 404. Cancel each half of a
   pair separately. An expiry never transfers to a replacement publication.

### Run due schedules

Run `./sanguine jobs run-schedules --space "$space" --limit 50` periodically
for each Space against the same database as the API. The server does no
polling. Use a synchronized system clock. Limit defaults to 50, range 1–100.
The printed number counts attempts and final abandoned leases handled,
including skips and retries. Zero means no eligible work was found.
A worker can run late. It never advances the public pointer before the
scheduled millisecond. If the entire window elapsed, it skips publication.

Each run checks the creator's current principal and grants, including
inherited permissions. Rotating the original credential does not cancel
a schedule. Publication checks the exact draft, active review policy,
ancestors, references and path in the writer transaction. Approval can
arrive after scheduling and must be complete when the worker runs.
Expiry uses the same checks as immediate withdrawal. A newer draft survives.
Withdrawing and republishing even the same revision creates a new
instance that an older expiry cannot withdraw.

- `pending` includes claimed work and jobs awaiting retry. `executed`
  records a committed change. `cancelled` records a cancellation.
- `skipped` records the reason, including `superseded_draft`,
  `permission_revoked`, `review_incomplete`, `already_published`,
  `already_withdrawn`, `republished_instance`, `window_elapsed` or a
  publication constraint such as `published_branch`. Resolve the cause and
  create a new schedule if needed.
- Storage errors roll back the change. The [job runner](events.md#run-a-worker)
  retries after five seconds, with a 30-second lease and three attempts
  including crashes. Exhaustion records `failed` with `handler_failed` or
  `lease_expired`. Inspect `jobs failed` and the Entry history. An expired
  final lease is recorded in history on the next schedule run.

### Try a release locally

From the repository root with the compiled CLI and Python 3.10+, use the
disposable loopback fixture to publish a draft and cancel its future expiry.

```sh
PYTHONPATH=tests python3 -B - <<'PY'
from test_schedules import Schedules, now_ms, path

demo = Schedules()
try:
    demo.setUp()
    story = demo.create("morning")
    now = now_ms()
    publish, expire = demo.call("POST", path(story), {
        "expected_version": story["version"],
        "publish_at_ms": now,
        "expire_at_ms": now + 60_000,
    }, status=201)
    assert demo.detail(story)["published_revision_id"] is None
    assert demo.worker(limit=1) == 1
    assert demo.detail(story)["published_revision_id"] == publish["target_revision_id"]
    demo.call("DELETE", f"{path(story)}/{expire['id']}")
    print([item["status"] for item in demo.history(story)])
finally:
    demo.doCleanups()
PY
```

Expect `['executed', 'cancelled']`. Run `python3 -B tests/test_schedules.py`
for HTTP and competing CLI workers. The Blood tests inject a clock and
check public reads one millisecond before and exactly at each deadline.

## Try two stages locally

Run from the repository root with the compiled CLI and Python 3.10+.
The HTTP test fixture creates a temporary database, grants two reviewers
access and starts a loopback service. This example verifies that the first
approval leaves publication blocked.

```sh
PYTHONPATH=tests python3 -B - <<'PY'
from test_reviews import Reviews, POLICIES, ASSIGN, QUEUE

demo = Reviews()
try:
    demo.setUp()
    story = demo.create("news")
    policy = demo.call("POST", POLICIES, {
        "name": "News desk",
        "stages": [{"principal_ids": [demo.editor]}, {"principal_ids": [demo.viewer]}],
    }, status=201)
    demo.call("PUT", ASSIGN, {"scope": demo.scope, "policy_id": policy["id"]})
    review = demo.submit(story)
    for reviewer in ("editor", "viewer"):
        demo.blocked(story)
        assert demo.call("GET", QUEUE, who=reviewer) == [review]
        review = demo.call("POST", f"{QUEUE}/{review['id']}/approve", {
            "expected_version": review["version"], "stage_index": review["stage_index"],
        }, who=reviewer)
    assert review["status"] == "approved"
    print(demo.head(story, "publish")["published_path"])
finally:
    demo.doCleanups()
PY
```

Expect `/news`. Run `blood test` and `python3 -B tests/test_reviews.py` from the
repository root. Run `npm test` in `mcp/` for the MCP checks.
