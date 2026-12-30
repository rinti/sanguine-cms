# Spaces, Entries and revisions

Follow the [build instructions](../README.md#build-from-a-clean-checkout)
from the repository root. Migration 2 adds `spaces`, `entries` and `revisions`,
migration 8 persists `type_key` on every revision row alongside
`schema_version`, migration 9 adds `entries.archived_at` plus the
Space-scoped immutable `entry_references` reverse-usage table and archive guard
trigger, migration 10 adds `entries.restricted` for public visibility control,
and migration 11 adds `entries.title` and `revisions.title` (backfilled from
existing `$.title` text values). Migration 12 adds the revision history index
and nullable `revisions.restored_from_revision_id`. Existing rows keep a null
source. A trigger requires any source to belong to the same Space and Entry.
Migration 13 creates an empty `entry_leases` table keyed by Space and Entry.
Stop older writers and run `./sanguine migrate` before restarting the service.
Existing Entries start unlocked and retain their versions.
Try the [Blood example](../src/examples/entries.blood) in a fresh in-memory
store. It ignores `SANGUINE_DB_PATH`.

```sh
blood run sanguine.example.main
```

```text
published /news/spring {"title":"Spring"}
draft summer {"title":"Summer"}
```

The internal `sanguine.entries` functions take a mutable
`sanguine.storage.Connection` first. Writes also need `std.sys.Clock` and include
an [audit event and outbox job](events.md). Create and save use the draft
author and accept a trailing request ID. Reorder, move and reserve take
optional trailing actor and request IDs. The actor defaults to `local`.
Pass authenticated IDs when acting on behalf of an editor.

Wrap a mutation and related writes in `db.transaction` and pass the same
connection to each call. Nested writes use SQLite savepoints. Propagate
errors with `?` to roll back the entire operation.

| Call after the connection argument | Result |
| --- | --- |
| `create_space(locale, type_key, draft)` | Creates a Space and returns its root Entry. Only the root has an empty slug and no parent. |
| `root(space_id)`, `read(key)` | Returns the root key or current editorial Entry. A key combines the Space ID and Entry ID. |
| `create(parent_key, locale, type_key, draft)` | Appends a child with version 1 and an initial revision. Sibling slugs are unique per locale. |
| `save(key, expected, draft)` | Appends a revision and advances the working slug, draft ID and version. |
| `edit_composition(registry, key, expected, op, author_id, created_ms)`, `edit_composition_with(...)`, `edit_composition_for(...)` | Applies one atomic structural Composition operation (`Insert`, `Move`, `Duplicate`, `Delete`) to the current draft revision, runs full schema, uniqueness, count, safety-limit, and Entry-reference validation, updates `entry_references`, and persists a new immutable revision using expected-version optimistic concurrency. |
| `create_typed_for(...)`, `save_typed_for(...)` | Actor-authorized typed draft writes that validate target existence, non-archived status, same-Space ownership, live `view_draft` permission, and `allowed_types` before atomically indexing reverse usage in `entry_references`. |
| `reverse_usage(actor, query)` | Permission-filtered paginated reverse-usage query (`Active`, `Historical`, or `All`) filtering referencing Entries by the caller's live `view_draft` scope before pagination without exposing hidden IDs, titles, or total counts. |
| `archive(key, expected, actor, request_id)`, `check_unreferenced(key)` | Soft-archives an unpublished, childless, non-root Entry with optimistic concurrency and an audit/outbox event, rejecting archival (`Error.Referenced`, code `"entry_referenced"`) while any other non-archived Entry actively references it in draft or published state. |
| `revision(key, revision_id)` | Returns that Entry’s exact historical snapshot, including its persisted `type_key`, slug, author ID, Unix timestamp in milliseconds, positive schema version and original JSON text. |
| `reorder(key, expected, position)`, `move_to(key, expected, parent_key, position)` | Places a subtree at its final zero-based sibling index. Shifted siblings also advance their versions. Descendants keep their links. |
| `reserve(key, expected, revision_id)` | Pins the current draft ID and reserves its public path using the parent’s published path. The root reserves `/`. |
| `publish_typed(registry, key, expected, revision_id, actor, request_id)` | Schema-aware publication of the current draft revision. Reserves a public path for routable schemas and leaves `published_path = NULL` for reusable schemas (`reusable: true`). |
| `withdraw(key, expected, revision_id, actor, request_id)` | Clears `published_id` and `published_path` without discarding drafts or history, rejecting published descendants. |
| `set_restricted(key, expected, restricted, actor, request_id)` | Toggles public visibility restriction (`entries.restricted`) with optimistic concurrency and an `"entry.visibility_changed"` audit/outbox event. |
| `resolve(registry, key, options)` | Visibility-aware (`Public` vs `AuthorizedPreview`), cycle-safe, bounded reference resolver with default no-expansion mode and identical safe omission of invisible targets. See [Reusable Entries and bounded reference resolution](reusable-entries.md). |
| `reusable_dependencies(registry, key, revision_id, ...)`, `published_dependents(key, ...)` | Bounded forward and reverse reusable-Entry dependency helpers for downstream cache invalidation and webhooks. |
| `reservation(space_id, locale, path)` | Returns only the reserved Entry key and published revision ID, or none. |

## Edits and reservations

Use the Entry version from the last read as `expected`. On `Conflict`,
reload before retrying. IDs are opaque and confer no authority. Type and
locale stay fixed. SQLite compares locale tags case-insensitively for ASCII
and compares slugs exactly. Use a single unescaped path segment for a
non-root slug. Dot segments, surrounding whitespace, ASCII controls,
slashes, backslashes, `%`, `?` and `#` are rejected.

Draft renames leave public reservations intact. Another draft can reuse the
old slug, but cannot take the reserved path. Moving a branch with published
content to another parent or changing a path with published descendants is
blocked. Tree placement is independent of content history.

The low-level `reserve`, `publish_typed` and `withdraw` functions are for trusted
callers. For editorial changes use [the publication service](#publish-and-withdraw)
to enforce permissions, ancestor visibility and live dependencies. For schema-validated Entry writes
(`create_space_typed`, `create_typed`, `save_typed`) see the
[versioned content schemas guide](schemas.md), for nested Composition
structural operations (`edit_composition`, `edit_composition_with`) see
[Ordered Compositions of typed Parts](composition.md), for typed Entry
references, reverse-usage tracking, and archive guards see
[Typed Entry references and reverse usage](references.md), and for reusable
Entries, public visibility restrictions, bounded reference resolution, and
cache-invalidation helpers see
[Reusable Entries and bounded reference resolution](reusable-entries.md). Keep
these operations behind permission and visibility checks when adding HTTP
handlers.

## Management HTTP API (`/v1/manage/entries`)

All Entry management endpoints require a `manage`-scoped bearer credential (see
[identity](identity.md) and [editorial permissions](policy.md)) and validate
typed payloads against the built-in schema registry (`index`, `article`, `page`,
`layout_page`, `rich_article`, `linked_article`, `callout`, and
`reusable_article`). See [openapi.json](openapi.json) for full request and
response schemas and [mcp.md](mcp.md) for the matching MCP tools and
`sanguine://entries` resource.

| Route | Permission | Behavior |
| --- | --- | --- |
| `POST /v1/manage/entries` | `create` on `parent_id` (or Space root when omitted) | Creates a child Entry with `type_key`, `slug`, `title`, typed `content`, and optional `position`, `schema_version` (defaults to latest registered version for `type_key`), and an [enabled locale](locales.md) in `locale` (defaults to parent locale). Normalizes Composition Part IDs, validates rich text and Entry references (enforcing live `view_draft` on every target), inserts reverse-usage rows, and writes an `"entry.create"` audit/outbox event in one SQLite transaction. Returns `201`. |
| `GET /v1/manage/entries` | `view_draft` on requested `parent_id` and returned children | Lists children of `parent_id` (or the Space root when omitted), ordered by `position ASC, id ASC`. Filters by live `view_draft` permission and `include_archived` (`false` by default) before applying bounded `limit` (`1..100`, default `50`) and `offset` (`>= 0`, default `0`). Returns `parent_id` (null when the caller lacks `view_draft` on Space root), `items`, `limit`, `offset`, and `has_more` without total counts. |
| `GET /v1/manage/entries/{id}` | `view_draft` on `{id}` | Returns Entry metadata, `parent_id`, `breadcrumbs` (ancestors from root to direct parent filtered by live `view_draft`), `draft_revision_id`, `published_revision_id`, `published_path`, `version`, `type_key`, `schema_version`, `author_id`, `created_ms`, and the current draft revision `content` JSON object. |
| `PUT /v1/manage/entries/{id}/draft` | `edit_any`, or `edit_own` on Entries owned by the caller | Appends a new immutable draft revision guarded by `expected_version`, validating `content` (and optional `title`, `slug`, `schema_version`), updating `entry_references`, and writing an `"entry.save"` audit/outbox event in one SQLite transaction. Never modifies `published_revision_id` or `published_path`. |
| `POST /v1/manage/entries/{id}/move` | `move` on source and every affected descendant, plus `move` (and `create` for cross-parent moves) on `destination_parent_id` | Moves or reorders `{id}` to `destination_parent_id` at zero-based `position`, guarded by `expected_version`. Rejects cycles (`tree_cycle`), invalid/archived targets (`entry_archived`), sibling slug collisions (`duplicate_slug`), moving a branch containing any published Entry (`published_branch`), and out-of-range positions (`invalid_position`). Writes `"entry.move"` or `"entry.reorder"` atomically. |
| `POST /v1/manage/entries/{id}/archive` | `delete` on `{id}` | Soft-archives an empty, unpublished, unreferenced non-root Entry guarded by `expected_version`. Rejects Space root (`cannot_modify_root`), already-archived Entries (`entry_archived`), published Entries or branches (`published_branch`), Entries with active children (`entry_has_children`), and Entries with active reverse usage (`entry_referenced`). Writes `"entry.archive"` atomically. |
| `POST /v1/manage/entries/{id}/publish` | `view_draft` and `publish` on `{id}` | Publish the exact current draft and return `200` with Entry detail. |
| `POST /v1/manage/entries/{id}/withdraw` | `view_draft` and `publish` on `{id}` | Withdraw the exact published revision and return `200` with current draft detail. |

### Edit leases

Use a distinct management credential per editor session. Two credentials for
the same principal compete for the lease. Tabs sharing one credential count
as the same session. All four requests require `view_draft`. Use the following
methods at `/v1/manage/entries/{id}/lease`.

| Request | Additional permission | Result |
| --- | --- | --- |
| `GET` | None | Read status without extending the lease. |
| `POST` with `{}` or no body | Edit | Acquire an unheld or expired lease for 120 seconds. |
| `POST` with `lease_generation` | Edit | Renew the matching session and generation for 120 seconds from now. The original acquisition time and generation stay fixed. |
| `DELETE` with `lease_generation` | Edit | Release only the matching active generation. Send the JSON body through the proxy intact. |
| `POST /override` with `{}` or no body | `admin` on the Entry | Break an active lease. An administrator with edit rights becomes the new holder with a fresh generation. A narrower administrator without edit rights clears it. The [audit event and outbox job](events.md) commit with the change. |

Edit means `edit_any` or `edit_own` with original ownership. Success returns
HTTP 200 and the current status. When `active` is true the response includes
`holder_name`, `acquired_at_ms` and `expires_at_ms` (Unix milliseconds).
Only the holding credential sees `held_by_me: true` and a non-null
`lease_generation`. Inactive status has both flags false and all other fields
null. Neither credential IDs nor principal IDs are returned. The server fixes
the duration. Query parameters, unknown fields, duplicate fields and missing
release generations return `400`. Archived Entries return `409 entry_archived`.

Send the returned opaque string in a JSON object such as
`{"lease_generation":"<generation>"}` for renewal or release. A heartbeat
every 60 seconds leaves time to retry. Acquiring an active lease, even your
own, or renewing another session's lease returns `409 lease_held` with a
top-level `lease` status. Read status to recover after a lost response.
An expired or mismatched generation cannot renew or release a replacement.
A stale release, a stale renewal without a competing session, or an override
with no active lease returns `409 stale_lease`. Keep unsaved input, acquire
again and compare the latest Entry version before retrying a save.

The database clock check uses the injected wall time. At expiry the row
stops blocking immediately, even across a restart. The next acquisition
replaces it. A lease never changes the Entry version. With no active lease,
the ordinary permission and `expected_version` checks still apply. During
a lease, only its session can save a draft, restore, move or archive. Each
write checks the lease in its SQLite transaction. Move checks descendants
too. A competing write returns `409 lease_held` without holder or descendant
details. The holder still needs live edit and the operation's own permissions.
Losing edit while retaining visibility gives `403`. Archiving releases the
lease atomically. Publication and withdrawal use their existing guards.

### Revision history and restore

Append these paths to `/v1/manage/entries/{id}/revisions`. All four routes
require current `view_draft` access to the Entry. A missing or unreadable
Entry, a missing revision, or an ID belonging to another Entry or Space
returns the same `404`. Reads use a single database snapshot.

| Request | Result |
| --- | --- |
| `GET` with optional `?limit=20&cursor={cursor}` | Returns `items`, `limit` (default 50, range 1–100) and `next_cursor`. Omit the cursor on the first request. Pass the returned value on the next request until it is null. |
| `GET /{rev_id}` | Returns the revision metadata plus `entry_id`, `type_key`, `slug`, `title` and visible `content` in the stored schema version. |
| `GET /diff?from={rev_a}&to={rev_b}` | Compares those exact snapshots after applying field permissions to both. The result contains `from`, `to` and four change arrays. |
| `POST /{rev_id}/restore` | Send only `{"expected_version":3}`, using the actual current Entry version. Requires `edit_any` or `edit_own` on an Entry owned by the caller. Returns updated Entry detail with HTTP 200. |

History sorts by `created_at` (Unix milliseconds) descending, then newest
insertion first. Cursors identify the last returned revision and exclude
that revision on the next page. A newer save does not shift the boundary.
Each item includes `revision_id`, `created_at`, `created_by`, `schema_version`,
`restored_from_revision_id` (null for ordinary saves), `is_draft` and
`is_published`. Both markers can be true. They reflect the current pointers
each time you read history.

**Reading a comparison**

- `added` and `removed` identify Parts by `part_id`, `kind`, `container` and
  zero-based `index`. Fetch the corresponding revision for their values.
- `moved` records each shared ID whose container or index changed, with
  `old_container`, `old_index`, `new_container` and `new_index`. A parent move
  leaves child positions relative to that parent unchanged.
- `modified` records `path`, `before`, `after` and, for Part fields, `part_id`.
  Paths use `/slug`, `/title`, `/content/author/name` or an ID-based root
  such as `/parts/cols/value/left`. Use the Part ID to find that parent
  anywhere in the Composition. A moved Part can also have edits.
  Missing fields use null. Records and Compositions use `{}` and `[]`
  to mark container presence, with their contents compared separately.
  Rich text and lists of Entry references compare as complete field values.
  Hidden fields produce no paths or values. Read-only fields remain visible.

**Restoring a revision**

Restore runs registered [schema upgrades](schemas.md) in memory to the latest
version, then merges only writable historical fields with the current draft.
The draft service validates the result and rechecks references. The new
revision uses the source slug and title and the caller as author. Its source
ID, usage rows, `entry.restore` audit event and outbox job commit together.
The Entry version advances once. Prior revisions, tree placement,
`published_revision_id` and `published_path` remain unchanged.

Malformed queries and guards return `400`. A reader without edit authority
receives `403`. A restore that would erase protected values by removing a
record or Part returns `403 field_forbidden`. A stale version, archived Entry
or duplicate slug returns `409`. Reload before deciding whether to retry.
Invalid stored content, unavailable transforms and invalid reference targets
return `422`. Failed restores leave the database unchanged.

### Publish and withdraw

Read the Entry and send exactly two fields in the JSON body. Use the positive
integer `version` as `expected_version`. Set `revision_id` to `draft_revision_id`
to publish or `published_revision_id` to withdraw. The response includes the
updated pointers, version, path and permission-filtered **working draft**.
Saving B while A is live leaves A at its existing path. Withdraw A using the
version returned by the save. B remains available for private editing.

Both routes call `sanguine.entries.change_publication(mut db, registry, actor,
entry_id, action, expected_version, revision_id, request_id)`. Use `.Publish` or
`.Withdraw` with an authenticated management actor. Each change rechecks the
Entry permissions inside the SQLite write transaction. Missing, cross-Space
and unreadable Entries all return the same `404`, including for callers with
only `publish`. A reader without `publish` gets `403`. Malformed guards get
`400`. A stale version or a revision that does not match the requested pointer
returns `409 version_conflict`, including foreign revision IDs. Reload before
retrying. Once all guards pass, a matching repeat publish at the **current** version returns the
same detail without advancing the version or recording another event.

- An assigned [review policy](workflows.md) requires all stages to approve
  this revision. Otherwise publication returns `409 review_incomplete`.
  The same guard covers `publish_typed` and `reserve`. A policy change
  leaves the live pointer intact and withdrawal remains available.
- Publication validates the stored schema version, Part IDs and typed targets.
  A required `entry_ref` field, including one in a nested Part, needs a visible
  published target. A self-reference becomes live with its source. Unavailable
  required targets return `422 invalid_entry_ref` with a `/content` pointer.
  Optional references and inline links can point to unpublished Entries.
  Public reads omit invisible targets.
- The Space root supplies `/` even before it is published. Every non-root
  ancestor must be published. Restrictions on the Entry or its ancestors
  and unavailable ancestors block publication (`409 unpublished_parent`).
  Routable Entries use the parent's **published** path and the selected
  revision's slug. Reusable Entries have no public path. A reservation collision
  returns `409 path_taken` within the Space and locale.
- A published descendant blocks withdrawal or a public path change
  (`409 published_branch`). A required reference from another Entry's
  published revision blocks withdrawal (`409 entry_referenced`). Draft-only,
  historical and optional references do not block withdrawal.
- A change advances `version` once and records `entry.publish` or
  `entry.withdraw` with the exact affected revision. The published pointer
  selects active usage from the immutable reference index. Publication fills
  missing usage rows for previously unindexed imports. Audit or outbox failure
  rolls back the entire change. Migration 15 assigns a new instance ID and
  time to every new pin so [scheduled expiry](workflows.md#schedule-publication-and-expiry)
  can distinguish two publications of the same revision.

For a public domain read, call `sanguine.entries.read_published(mut db, registry, key)`.
It returns a [ResolvedEntry](reusable-entries.md) from one snapshot with the
published revision's slug, title and redacted content. Draft-only, withdrawn,
archived, restricted, missing and cross-Space Entries fail with `Error.Missing`.
The same visibility checks apply to reference targets. The [delivery API](delivery.md)
uses this read for `GET` and `HEAD /v1/delivery/entries/{id}`.

### Anti-enumeration and error codes

- Missing Entry IDs, cross-Space Entry IDs, and unauthorized Entry IDs where
  the caller lacks visibility (`view_draft`) and the required action all return
  bit-for-bit identical `404` (`{"error":{"code":"not_found","path":""}}`).
- Callers who hold `view_draft` on an Entry (so existence is already visible to
  them) but lack a write permission (`create`, `edit_own`/`edit_any`, `move`,
  `delete`), or who present an `identity`-scoped token, receive `403`
  (`forbidden`). Attempting to write a hidden or read-only field (at top level,
  inside a nested `record`, or inside a Composition Part) returns `403` with
  `code: "field_forbidden"` and the exact RFC 6901 JSON Pointer `path` (for
  example `/content/author/verified`); permitted draft updates preserve
  existing server-side values of protected fields untouched. See
  [Versioned content schemas](schemas.md#per-field-visibility-writeability-and-delivery-policy).
- Validation errors return `422` with the schema or reference error code (such
  as `unknown_schema`, `required_field`, `invalid_entry_ref`,
  `disallowed_target_type`, `non_reusable_target`, `invalid_draft`) and an RFC
  6901 JSON Pointer `path` into the request body (for example
  `/content/sections/0/value/target`). Failed writes roll back the entire
  SQLite transaction so `entries`, `revisions`, `entry_references`,
  `audit_events`, and `outbox` remain unchanged.
- Optimistic concurrency mismatches and tree/state conflicts return `409`
  (`version_conflict`, `duplicate_slug`, `tree_cycle`, `published_branch`,
  `entry_archived`, `entry_has_children`, `entry_referenced`,
  `cannot_modify_root`).

### Try the HTTP API against a disposable store

Run from the repository root after `blood build -o ./sanguine`:

```sh
PYTHONPATH=tests python3 -B - <<'PY'
import json, os, subprocess
from local_http import BINARY, local_server

with local_server() as server:
    def cli(*args):
        env = dict(os.environ, SANGUINE_DB_PATH=str(server.db))
        return subprocess.check_output([BINARY, *args], env=env, text=True).strip()

    cli("migrate")
    space = cli("identity", "create-space", "--locale", "en")
    owner = cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Owner")
    cli("identity", "first-admin", "--space", space, "--principal", owner)
    token = json.loads(cli("identity", "issue", "--space", space, "--principal", owner,
                           "--scope", "manage", "--ttl", "300"))["token"]
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}

    root_id = server.request("GET", "/v1/manage/entries", headers={"Authorization": f"Bearer {token}"}).json()["parent_id"]
    created = server.request("POST", "/v1/manage/entries", json.dumps({
        "parent_id": root_id,
        "type_key": "article",
        "slug": "welcome",
        "title": "Welcome",
        "content": {
            "title": "Welcome",
            "reading_minutes": 4,
            "featured": False,
            "category": "news",
            "author": {"name": "Owner"},
        },
    }).encode(), headers)
    assert created.status == 201, created.body
    entry = created.json()

    lease = f"/v1/manage/entries/{entry['id']}/lease"
    acquired = server.request("POST", lease, b"{}", headers).json()
    assert acquired["held_by_me"] and acquired["expires_at_ms"] - acquired["acquired_at_ms"] == 120000
    generation = json.dumps({"lease_generation": acquired["lease_generation"]}).encode()
    assert server.request("POST", lease, generation, headers).json()["held_by_me"]

    live = server.request("POST", f"/v1/manage/entries/{entry['id']}/publish", json.dumps({
        "expected_version": entry["version"],
        "revision_id": entry["draft_revision_id"],
    }).encode(), headers)
    assert live.status == 200 and live.json()["published_path"] == "/welcome"

    saved = server.request("PUT", f"/v1/manage/entries/{entry['id']}/draft", json.dumps({
        "expected_version": live.json()["version"],
        "title": "Welcome Updated",
        "content": {
            "title": "Welcome Updated",
            "summary": "First revision",
            "reading_minutes": 5,
            "featured": True,
            "category": "guide",
            "author": {"name": "Owner"},
        },
    }).encode(), headers)
    assert saved.status == 200, saved.body
    draft = saved.json()
    assert draft["published_revision_id"] == entry["draft_revision_id"]
    revisions = f"/v1/manage/entries/{entry['id']}/revisions"
    history = server.request("GET", revisions + "?limit=2", headers=headers).json()
    current, original = history["items"]
    assert current["is_draft"] and original["is_published"]
    source = original["revision_id"]
    assert server.request("GET", f"{revisions}/{source}", headers=headers).json()["title"] == "Welcome"
    diff = server.request("GET", f"{revisions}/diff?from={source}&to={current['revision_id']}", headers=headers)
    assert any(change["path"] == "/content/title" for change in diff.json()["modified"])
    restored = server.request("POST", f"{revisions}/{source}/restore", json.dumps({
        "expected_version": draft["version"],
    }).encode(), headers)
    assert restored.status == 200 and restored.json()["published_revision_id"] == source
    draft = restored.json()
    assert draft["draft_revision_id"] != source
    result = server.request("POST", f"/v1/manage/entries/{entry['id']}/withdraw", json.dumps({
        "expected_version": draft["version"],
        "revision_id": draft["published_revision_id"],
    }).encode(), headers)
    assert result.status == 200 and result.json()["published_revision_id"] is None
    assert result.json()["draft_revision_id"] == draft["draft_revision_id"]
    assert not server.request("DELETE", lease, generation, headers).json()["active"]
    print(result.json()["slug"], result.json()["version"], result.json()["title"])
PY
```

## Verification

Run the Entry domain tests, live HTTP integration tests, and MCP suite from the
repository root:

```sh
blood test src/domain/entries_tests.blood src/domain/publication_tests.blood src/domain/revisions_tests.blood src/domain/leases_tests.blood src/storage/migrations_tests.blood
blood build -o ./sanguine
python3 -B tests/test_entries_api.py -v
python3 -B tests/test_publication.py
python3 -B tests/test_revisions.py
python3 -B tests/test_leases.py
cd mcp && npm test
```

The tests use disposable stores and fixed timestamps. They reopen a file to
check history, race concurrent HTTP draft saves against the same version,
verify anti-enumeration `404` responses, nested Composition + rich-text +
Entry-reference draft round trips, move/cycle/slug/archive rejections,
archived visibility filtering, and failed validation rollback across all
tables. For migration checks on a fresh database, follow the
[local installation guide](local-check.md).
