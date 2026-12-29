# Review before publication

A review policy requires one approval at each ordered stage for the **exact
draft revision**. The last approval leaves the Entry unpublished or keeps
its previous publication live. A publisher must still call
[publish](entries.md#publish-and-withdraw). With no applicable assignment,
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
