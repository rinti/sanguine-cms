# Spaces, Entries and revisions

Follow the [build instructions](../README.md#build-from-a-clean-checkout)
from the repository root. Migration 2 adds `spaces`, `entries` and `revisions`,
migration 8 persists `type_key` on every revision row alongside
`schema_version`, migration 9 adds `entries.archived_at` plus the
Space-scoped immutable `entry_references` reverse-usage table and archive guard
trigger, and migration 10 adds `entries.restricted` for public visibility
control. Run `./sanguine migrate` on an older store before opening it.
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

## Verification

Run the Entry integration tests from the repository root.

```sh
blood test src/domain/entries_tests.blood
```

The tests use disposable stores and fixed timestamps. They reopen a file to
check history, race two writers against the same version and verify that a
failed event rolls back its mutation. A separate reader checks that a draft
rename leaves the published path and revision unchanged. For migration
checks on a fresh database, follow the [local installation guide](local-check.md).
