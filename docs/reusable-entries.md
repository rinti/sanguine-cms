# Reusable Entries and bounded reference resolution

Sanguine supports independently revisioned reusable Entries (such as callouts,
disclaimers, or navigation promos) that skip public URL path reservation while
reusing full Space scoping, inherited Entry permissions, immutable revisions,
reverse-usage tracking, and publication lifecycle. Reusable Entries are
embedded across multiple Entries strictly by storing their stable target Entry
ID inside a typed reference Part or `entry_ref` field, and are resolved on
demand through a visibility-aware, cycle-safe, bounded Blood resolver.

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.reusable.main
```

```text
reusable=true reusable_path=false default_included=0 v1_unchanged=true v2_live=true
pure_refs=1 deps=1 dependents=1 identical_omission=true
```

## Modeling reusable Entry types

### `reusable: bool` on `Schema`

Mark a content type as reusable by setting `reusable: true` on
`sanguine.schema.Schema` (`src/domain/schema.blood`). Routable Entry types
default to `reusable: false` (`schema.routable() == !schema.reusable`):

- **Canonical schema JSON** emits `"reusable":true` or `"reusable":false` in
  strict ASCII key order (`fields`, `help`, `label`, `reusable`, `type_key`,
  `version`). `Schema.from_json` defaults omitted `"reusable"` to `false` for
  backward compatibility.
- **Version consistency**: `Registry.register` rejects registering another
  version of the same `type_key` with a conflicting `reusable` flag
  (`RegisterError.InconsistentReusable`, code `"inconsistent_reusable"`).
- **No reusable Space roots**: `sanguine.entries.create_space_typed*` rejects
  creating a Space root Entry with a reusable schema (`Error.InvalidDraft`).
- **Publication without public URL path**: `sanguine.entries.publish_typed`
  validates the target draft revision against `Registry`. When
  `schema.reusable == true`, it pins `published_id = draft_id` while leaving
  `published_path = NULL`—never reserving a public route, never colliding on
  `PathTaken`, and allowing reusable Entries to live beneath unpublished
  non-restricted container Entries (for example a `/reusables` folder).
  [Managed publication](entries.md#publish-and-withdraw) enforces published
  non-root ancestors for all types and protects required live references.
- **Full Entry lifecycle**: reusable Entries still reside in `entries`,
  participate in `policy_nodes` permission inheritance, keep append-only
  `revisions`, index edges in `entry_references`, block archival while actively
  referenced (`Error.Referenced`), and support `withdraw` and `set_restricted`.

### Reusable-Entry reference Part and `reusable_only`

Constrain an `entry_ref` field to reusable target types by setting
`reusable_only: true` on `EntryRefConstraints` (emitted in canonical schema JSON
only when `true`).

`sanguine.schema.reusable_ref_part(allowed_types, kind, label, help, min_count, max_count)`
constructs a typed Composition `PartKind` (default `kind: "reusable_ref"`)
whose sole required field is `target_id` (`entry_ref` with `multiple: false`
and `reusable_only: true`). Inside a referencing Entry's revision JSON, the Part
stores **only** the stable target Entry ID—never copied content or revision IDs:

```json
{
  "id": "p_callout",
  "kind": "reusable_ref",
  "value": {
    "target_id": "0194f3a8..."
  }
}
```

During typed draft writes (`create_typed*`, `save_typed*`, `edit_composition*`),
anti-enumeration checks run first: missing, cross-Space, archived, malformed,
and unauthorized (`!view_draft`) targets all fail identically with
`invalid_entry_ref`. Only after confirming target visibility and availability
are `allowed_types` (`disallowed_target_type`) and `reusable_only`
(`non_reusable_target`) enforced.

Sample schemas in `sanguine.schema`:

- `callout_v1()`: reusable (`reusable: true`) callout with `tone`, `heading`,
  `body`, and optional nested `related_callouts` Composition of `reusable_ref`
  Parts.
- `reusable_article_v1()`: routable (`reusable: false`) article with `title`,
  optional top-level `featured_callout` (`entry_ref`, `reusable_only: true`),
  and `body` Composition mixing `paragraph` and `reusable_ref` Parts.

## Migration 10 and public visibility

Migration 10 (`entry public visibility`) appends `entries.restricted`
(`INTEGER NOT NULL DEFAULT 0`, validated to `0` or `1` by insert/update
triggers). Run `./sanguine migrate` on any version 9 or earlier store before
opening it.

- `sanguine.entries.set_restricted(mut db, key, expected, restricted, actor, request_id)`
  toggles public visibility atomically with expected-version concurrency and
  records an `"entry.visibility_changed"` audit/outbox event.
- `sanguine.entries.withdraw(mut db, key, expected, revision_id, actor, request_id)`
  clears `published_id` and `published_path` without altering `draft_id` or
  historical revisions, recording an `"entry.withdraw"` audit/outbox event.
- `sanguine.entries.is_publicly_visible(mut db, key)` returns `true` iff `key`
  exists in its Space, has `published_id IS NOT NULL`, is non-archived and
  unrestricted (`restricted = 0`), and has no archived or restricted ancestor
  in the same Space.

## Reference resolver and visibility contexts

`sanguine.entries.resolve(mut db, registry, key, options: ResolveOptions) -> ResolvedDocument`
(`src/domain/reusable.blood`) runs inside a single consistent read-only SQLite
snapshot (`Connection.snapshot`) and returns `ResolvedDocument { root, included,
truncated_by_depth, truncated_by_budget, cycles_detected }`.

`ResolvedEntry` projects strictly `space_id`, `entry_id`, `revision_id`, `slug`, `title`,
`locale`, `type_key`, `reusable`, `published_path` (`None` for reusable types),
`schema_version`, and redacted `content`—never `author_id`, `draft_id`,
`version`, `archived_at`, or `restricted`.

### Visibility contexts and explicit revision bindings

| Option | Values | Rules |
| --- | --- | --- |
| `context` | `ResolveContext.Public` | Resolves **only** currently published, non-archived, non-restricted Entries (with no archived/restricted ancestors) in the same Space, strictly bound to `published_id`. Never substitutes a draft (`RevisionBinding.Draft` and `TargetBinding.Draft` fail with `Error.Forbidden`; `Pinned { revision_id }` failing to match current `published_id` fails with `Error.Missing`). |
| `context` | `ResolveContext.AuthorizedPreview { actor }` | Requires `actor.scope == "manage"` (`Error.Forbidden` otherwise) and `actor.space_id == key.space_id` (`Error.Missing` otherwise). Verifies live `view_draft` permission via `sanguine.policy.effective` on the root Entry and on **every** expanded hop; never crosses Spaces. |
| `require_published_ancestors` | `false` (default), `true` | For public resolution, require all non-root ancestors to be published and routable Entries to have a reserved path. `read_published` enables this for the root and all referenced targets. Slug and title always come from the selected revision. |
| `root_revision` | `Published` (default), `Draft`, `Pinned { revision_id }` | Explicit revision binding for the root Entry. |
| `target_binding` | `Published` (default), `Draft` | Explicit revision binding for expanded target hops (`Draft` permitted only under `AuthorizedPreview`). |
| `expand_depth` | `0` (default) ..= `8` | `0` returns stored visible target IDs only (`included: []`); `> 0` opts into breadth-first expansion up to `expand_depth` hops. |
| `max_nodes` | `0` ..= `200` (default `50`) | Maximum total unique expanded Entries in `included` per call. |
| `reusable_only` | `false` (default) / `true` | When `true`, expands only visible reusable targets into `included` while still redacting all invisible references in `content`. |

### Identical safe omission

Whether a target is missing, unpublished/withdrawn (when `Published` is
required), restricted (directly or via an ancestor), archived, in another Space,
or unauthorized (`!view_draft` in `AuthorizedPreview`), it is omitted
**identically** at both `expand_depth = 0` and `expand_depth > 0` with zero
target ID, metadata, or limit-flag disclosure:

- **Single `entry_ref` field**: property is omitted from its enclosing object.
- **List `entry_ref` field**: invisible target IDs are stripped from the array.
- **Composition Part with a required single `entry_ref` field** (including
  `reusable_ref` Parts): the entire Part object is omitted from the Composition
  array so no empty stub or Part ID leaks.
- **Internal `rich_text` `entry_link` node**: the `entry_link` wrapper and
  `target_id` are removed and its plain inline `children` text nodes are
  unwrapped in place.
- **`included` and traversal flags**: invisible targets never enter `included`
  and never set `truncated_by_depth`, `truncated_by_budget`, or
  `cycles_detected`.

### Hard traversal limits

| Constant | Value | Behavior |
| --- | --- | --- |
| `DEFAULT_MAX_EXPAND_DEPTH` | `3` | Recommended opt-in expansion depth |
| `HARD_MAX_EXPAND_DEPTH` | `8` | Requests with `expand_depth > 8` fail with `Error.InvalidQuery` |
| `DEFAULT_MAX_EXPANDED_NODES` | `50` | Default unique expanded target budget per call |
| `HARD_MAX_EXPANDED_NODES` | `200` | Requests with `max_nodes > 200` fail with `Error.InvalidQuery` |

- **Exact cycle detection**: directed reachability over the visited visible
  graph detects self-links (`A -> A`), direct cycles (`A -> B -> A`), and
  indirect multi-hop cycles (`A -> B -> C -> B`), setting
  `cycles_detected = true` and stopping recursion cleanly without misclassifying
  shared diamond targets (`A -> B -> D`, `A -> C -> D`) as cycles.
- **Shared target deduplication**: a reusable Entry embedded multiple times or
  along multiple branches is expanded once in `included` (sorted canonically by
  `entry_id`) and counted once against `max_nodes`.
- **Budget and depth cutoffs**: visible targets beyond `expand_depth` stay
  unexpanded (`truncated_by_depth = true`); visible targets past `max_nodes`
  stay unexpanded (`truncated_by_budget = true`).

## Cache invalidation dependency helpers

For downstream delivery `ETag` tagging and public webhook invalidation:

- `Registry.extract_reusable_ref_ids(type_key, version, raw) -> Vec<str>`: pure
  helper returning sorted, deduplicated target IDs from `reusable_only` fields
  and `reusable_ref` Parts in a revision JSON payload.
- `sanguine.entries.reusable_dependencies(mut db, registry, key, revision_id, max_depth, max_nodes) -> Vec<str>`:
  Space-scoped forward traversal returning sorted, deduplicated reusable Entry
  IDs (`schema.reusable == true`) referenced directly or transitively by
  `(key, revision_id)`, including currently unpublished or restricted reusable
  targets so publishing or unrestricting them invalidates parent caches.
- `sanguine.entries.published_dependents(mut db, key, max_depth, max_nodes) -> Vec<str>`:
  Space-scoped reverse traversal returning sorted, deduplicated IDs of
  currently publicly visible Entries whose active published revision references
  `key` directly or transitively (excluding draft-only, withdrawn, archived,
  and restricted Entries).

## Verification

Run the reusable-entries, migration, and full workspace checks from the
repository root:

```sh
blood test src/domain/reusable_tests.blood
blood test src/storage/migrations_tests.blood
blood run sanguine.example.reusable.main
blood check
blood lint
blood build -o ./sanguine
```
