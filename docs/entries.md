# Spaces, Entries and revisions

Follow the [build instructions](../README.md#build-from-a-clean-checkout)
from the repository root. Migration 2 adds `spaces`, `entries` and `revisions`,
migration 8 persists `type_key` on every revision row alongside
`schema_version`, migration 9 adds `entries.archived_at` plus the
Space-scoped immutable `entry_references` reverse-usage table and archive guard
trigger, migration 10 adds `entries.restricted` for public visibility control,
and migration 11 adds `entries.title` and `revisions.title` (backfilled from
existing `$.title` text values). Run `./sanguine migrate` on an older store
before opening it.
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
content to another parent or changing a path with published children is
blocked. Tree placement is independent of content history.

These are trusted domain operations. The reservation functions provide
storage for a future publication service. For schema-validated Entry writes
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
| `POST /v1/manage/entries` | `create` on `parent_id` (or Space root when omitted) | Creates a child Entry with `type_key`, `slug`, `title`, typed `content`, and optional `position`, `schema_version` (defaults to latest registered version for `type_key`), and `locale` (defaults to parent locale). Normalizes Composition Part IDs, validates rich text and Entry references (enforcing live `view_draft` on every target), inserts reverse-usage rows, and writes an `"entry.create"` audit/outbox event in one SQLite transaction. Returns `201`. |
| `GET /v1/manage/entries` | `view_draft` on requested `parent_id` and returned children | Lists children of `parent_id` (or the Space root when omitted), ordered by `position ASC, id ASC`. Filters by live `view_draft` permission and `include_archived` (`false` by default) before applying bounded `limit` (`1..100`, default `50`) and `offset` (`>= 0`, default `0`). Returns `parent_id` (null when the caller lacks `view_draft` on Space root), `items`, `limit`, `offset`, and `has_more` without total counts. |
| `GET /v1/manage/entries/{id}` | `view_draft` on `{id}` | Returns Entry metadata, `parent_id`, `breadcrumbs` (ancestors from root to direct parent filtered by live `view_draft`), `draft_revision_id`, `published_revision_id`, `published_path`, `version`, `type_key`, `schema_version`, `author_id`, `created_ms`, and the current draft revision `content` JSON object. |
| `PUT /v1/manage/entries/{id}/draft` | `edit_any`, or `edit_own` on Entries owned by the caller | Appends a new immutable draft revision guarded by `expected_version`, validating `content` (and optional `title`, `slug`, `schema_version`), updating `entry_references`, and writing an `"entry.save"` audit/outbox event in one SQLite transaction. Never modifies `published_revision_id` or `published_path`. |
| `POST /v1/manage/entries/{id}/move` | `move` on source and every affected descendant, plus `move` (and `create` for cross-parent moves) on `destination_parent_id` | Moves or reorders `{id}` to `destination_parent_id` at zero-based `position`, guarded by `expected_version`. Rejects cycles (`tree_cycle`), invalid/archived targets (`entry_archived`), sibling slug collisions (`duplicate_slug`), moving a branch containing any published Entry (`published_branch`), and out-of-range positions (`invalid_position`). Writes `"entry.move"` or `"entry.reorder"` atomically. |
| `POST /v1/manage/entries/{id}/archive` | `delete` on `{id}` | Soft-archives an empty, unpublished, unreferenced non-root Entry guarded by `expected_version`. Rejects Space root (`cannot_modify_root`), already-archived Entries (`entry_archived`), published Entries or branches (`published_branch`), Entries with active children (`entry_has_children`), and Entries with active reverse usage (`entry_referenced`). Writes `"entry.archive"` atomically. |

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

    saved = server.request("PUT", f"/v1/manage/entries/{entry['id']}/draft", json.dumps({
        "expected_version": entry["version"],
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
    print(saved.json()["slug"], "v" + str(saved.json()["version"]), saved.json()["title"])
PY
```

## Verification

Run the Entry domain tests, live HTTP integration tests, and MCP suite from the
repository root:

```sh
blood test src/domain/entries_tests.blood src/storage/migrations_tests.blood
blood build -o ./sanguine
python3 -B tests/test_entries_api.py -v
cd mcp && npm test
```

The tests use disposable stores and fixed timestamps. They reopen a file to
check history, race concurrent HTTP draft saves against the same version,
verify anti-enumeration `404` responses, nested Composition + rich-text +
Entry-reference draft round trips, move/cycle/slug/archive rejections,
archived visibility filtering, and failed validation rollback across all
tables. For migration checks on a fresh database, follow the
[local installation guide](local-check.md).
