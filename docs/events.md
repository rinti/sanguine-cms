# Audit events and durable jobs

Rebuild the [CLI](../README.md#build-from-a-clean-checkout), stop older writers
and run `./sanguine migrate` before restarting. Migration 5 creates an empty
ledger and outbox. Existing content, accounts and grants are unchanged.
History starts with the first mutation after the upgrade.

## What gets recorded

Each successful content, identity or policy change inserts one row into `audit_events` in its
SQLite transaction. An insert trigger creates one `outbox` job. Both tables
use the same primary key, `(space_id, event_id)`. Foreign keys require both
rows at commit. Failure of either write rolls back the mutation. SQLite
rejects updates, deletes and replacements of audit records. Keep the
database private and back up both tables together. There is no automatic
pruning or audit HTTP route.

| Actions | Target and context |
| --- | --- |
| `schedule.create`, `schedule.cancelled`, `schedule.executed`, `schedule.skipped`, `schedule.failed` | Schedule ID, Entry scope, target revision and actor. Join `entry_schedules` by Space and target ID for timing and outcome. The creation event ID is the schedule ID. |
| `entry.publish`, `entry.withdraw` | Entry and exact revision. For [scheduled changes](workflows.md#run-due-schedules), the schedule ID correlates the transition and outcome as their request ID. |
| `review_policy.create`, `review_policy.update`, `review_policy.assign`, `review_policy.unassign` | Policy ID, acting administrator and target scope. |
| `review.submit`, `review.approve`, `review.request_changes`, `review.cancel` | Review request ID, Entry scope, actor, exact revision and zero-based stage at the time of the action. Optional decision text is stored in `review_reason`. Outbox consumers can join by Space and event ID. See [review workflows](workflows.md). |
| `entry.lease_override` | Acting administrator and affected Entry, scoped to that Entry. No revision or lease generation. Routine acquisition, renewal, expiry and release produce no events. See [edit leases](entries.md#edit-leases). |
| `entry.restore` | Entry and newly appended draft revision. Its immutable `restored_from_revision_id` identifies the source. See [revision history and restore](entries.md#revision-history-and-restore). |
| `space.create`, `entry.create`, `entry.save`, `entry.schema_upgrade`, `entry.reserve` | Root or affected Entry and its exact draft revision. Schema upgrades append a new draft revision without mutating history or published pointers. A reservation records a storage change and does not authorize public delivery. |
| `entry.move`, `entry.reorder` | Moved Entry, working revision and both parent IDs. Sibling shifts are part of the same event. Unchanged placement emits nothing. |
| `principal.provision`, `principal.disable`, `credential.issue`, `credential.rotate`, `credential.revoke` | Affected principal. Rotation is one change. |
| `group.create`, `group.delete`, `membership.add`, `membership.remove` | Group and policy scope, plus the member principal for membership changes. |
| `grant.add`, `grant.remove` | Principal or group, policy scope and permission. First administrator provisioning adds an admin grant. |

The ledger records the actor ID, server-generated request ID and UTC Unix
time in milliseconds. HTTP policy writes use the authenticated principal
and the response's `X-Request-ID`. Local administration uses actor `local`.
Trusted calls without a request ID get a generated correlation ID. Revisions
are null for identity and policy changes. Events omit credential IDs, tokens,
digests, names, slugs, paths, request bodies and revision content. Reads,
rejected requests and job state changes create no audit entries.

For new domain operations call `tx.record(space, event)?` inside the owning
`db.transaction`. Pass trusted IDs and controlled action names. Only review decisions accept a bounded reason. Use the
existing event when composing a command from a writer that already records
it. Raw SQL changes outside the domain writers bypass this instrumentation.

## Run a worker

The local CLI requires database file access. Restrict it to trusted operators.
The JSON server does not poll jobs. A handler claims only its own action in
one Space, performs its work and reports the result. There is no automatic
external delivery. The CLI reserves `schedule.create` jobs for
`jobs run-schedules`. Generic claim and finish reject them. Use a short nonsecret worker name of 1 to 128 bytes.

Try this with Python 3 and a disposable Space. The example verifies the
claimed root revision and acknowledges that single job.

```sh
python3 - <<'PY'
import json, os, subprocess, tempfile

with tempfile.TemporaryDirectory() as directory:
    env = dict(os.environ, SANGUINE_DB_PATH=os.path.join(directory, "events.sqlite3"))

    def cli(*args):
        return subprocess.check_output(["./sanguine", *args], env=env, text=True).strip()

    cli("migrate")
    space = cli("identity", "create-space", "--locale", "en")
    claim = ("jobs", "claim", "--space", space, "--action", "space.create", "--worker", "example")
    job = json.loads(cli(*claim))
    assert job["target_kind"] == "entry" and job["revision_id"]
    receipt = job["receipt"]
    assert cli("jobs", "finish", "--space", space, "--worker", receipt["worker"],
               "--event", receipt["event_id"], "--attempt", str(receipt["attempt"]),
               "--outcome", "success") == "settled"
    assert cli(*claim) == "null"
    assert cli("jobs", "failed", "--space", space) == "[]"
PY
```

- `jobs claim` returns JSON with the receipt, action, target kind and ID,
  optional revision ID and `until_ms`, or `null` if nothing matches. The
  writer lock serializes selection and claim. Work runs after commit.
- Each claim consumes one of three attempts. A lease lasts 30 seconds.
  An abandoned job is eligible again at the deadline. Reporting
  `--outcome failure` schedules a retry five seconds after reporting.
  Use synchronized system clocks. All deadlines survive restarts.
- `jobs finish` accepts `success` or `failure` and prints `settled`.
  It checks the Space, event, worker, attempt and unexpired lease.
  A stale or repeated completion exits 1 and leaves the job unchanged.
  Database errors also exit 1. Usage errors exit 2.
- `jobs failed --space "$space"` opens the store read-only and lists up
  to 100 terminal failures, newest first. Use `--offset 100` for the
  next page. Each item reports event ID, action, attempts, failure time
  and `handler_failed` or `lease_expired`. A final expired lease appears
  even before another claim. Terminal jobs stay available for inspection.

Delivery is **at least once** within the retry budget. A crash after a side
effect can repeat work. Deduplicate using the receipt's Space and event ID
together. The attempt changes on every retry, even for the same worker. In Blood, use
`sanguine.jobs.claim` outside a transaction. For local effects call
`sanguine.jobs.finish` in their transaction and propagate `LostLease` to
roll back stale work. Use `sanguine.jobs.failures` for read-only inspection.

## Verification

Run the following against temporary databases. The HTTP tests bind to
loopback. The Blood tests use a test clock for expiry and retry boundaries.

```sh
blood test src/jobs/outbox_tests.blood src/domain/entries_tests.blood src/storage/migrations_tests.blood
python3 -B tests/test_events.py -v
```
