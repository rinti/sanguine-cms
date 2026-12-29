# Spaces, Entries and revisions

Follow the [build instructions](../README.md#build-from-a-clean-checkout)
from the repository root. Migration 2 adds `spaces`, `entries` and `revisions`,
and migration 8 persists `type_key` on every revision row alongside
`schema_version`. Run `./sanguine migrate` on an older store before opening it.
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
| `edit_composition(registry, key, expected, op, author_id, created_ms)`, `edit_composition_with(...)` | Applies one atomic structural Composition operation (`Insert`, `Move`, `Duplicate`, `Delete`) to the current draft revision, runs full schema, uniqueness, count, and safety-limit validation, and persists a new immutable revision using expected-version optimistic concurrency. |
| `revision(key, revision_id)` | Returns that Entry’s exact historical snapshot, including its persisted `type_key`, slug, author ID, Unix timestamp in milliseconds, positive schema version and original JSON text. |
| `reorder(key, expected, position)`, `move_to(key, expected, parent_key, position)` | Places a subtree at its final zero-based sibling index. Shifted siblings also advance their versions. Descendants keep their links. |
| `reserve(key, expected, revision_id)` | Pins the current draft ID and reserves its public path using the parent’s published path. The root reserves `/`. |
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
[versioned content schemas guide](schemas.md), and for nested Composition
structural operations (`edit_composition`, `edit_composition_with`) see
[Ordered Compositions of typed Parts](composition.md). Keep these operations
behind permission and visibility checks when adding HTTP handlers.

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
