# Typed Entry references and reverse usage

Sanguine supports typed references between Entries within the same Space across
top-level record fields, nested `record` fields, nested `composition` Parts, and
internal `rich_text` `entry_link` inline nodes. Every typed revision write
validates targets and updates a Space-scoped, append-only SQLite reverse-usage
index inside the exact same transaction.

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.references.main
```

```text
active_before=3 blocked=entry_referenced
active_after=0 historical_after=5 archived=true
```

## Reference schemas

### `entry_ref` field kind

Declare typed Entry references with `FieldKind.EntryRef(EntryRefConstraints)` in
`sanguine.schema` (`src/domain/schema.blood`):

| Constraint | Type | Rules |
| --- | --- | --- |
| `allowed_types` | `Vec<str>` | Optional allowlist of Entry `type_key` slugs (default `[]`, permitting any Entry type). Every element must be a valid key slug (`[a-z0-9_-]{1,64}`) with no duplicates. |
| `multiple` | `bool` | `false` (default) for a single target Entry ID string; `true` for a bounded JSON array of target Entry ID strings. |
| `min_items` | `Option<i64>` | Valid only when `multiple` is `true` (`0..=max_items`). Rejected at registration when `multiple` is `false`. |
| `max_items` | `Option<i64>` | Required when `multiple` is `true` (`1..=MAX_ENTRY_REF_ITEMS`, where `MAX_ENTRY_REF_ITEMS = 100`). Rejected at registration when `multiple` is `false`. |
| `reusable_only` | `bool` | `false` (default); when `true`, restricts targets to schemas registered with `reusable: true` (emitted in canonical JSON only when `true`). See [Reusable Entries and bounded reference resolution](reusable-entries.md). |

Wire values in revision JSON:

- Single (`multiple: false`): `"<target_entry_id>"`
- Bounded list (`multiple: true`): `["<target_id_1>", "<target_id_2>"]`

Canonical schema JSON (`Schema.to_json()` / `Registry.to_json()`) emits
`constraints` keys in strict ASCII lexicographical order (`allowed_types`,
optional `max_items`, optional `min_items`, `multiple`):

```json
{
  "constraints": {
    "allowed_types": ["article", "linked_article"],
    "max_items": 5,
    "min_items": 0,
    "multiple": true
  },
  "help": "Optional bounded list of related Entry references.",
  "key": "related",
  "kind": "entry_ref",
  "label": "Related Entries",
  "required": false
}
```

### Internal `rich_text` `entry_link` inline node

Enable internal Entry links inside a `rich_text` field by setting
`entry_links: true` (and optional `allowed_types`) on `RichTextConstraints` (or
using `RichTextConstraints.with_entry_links(allowed_types)`):

```json
{
  "type": "entry_link",
  "target_id": "<target_entry_id>",
  "children": [
    { "type": "text", "text": "Read the guide", "marks": ["strong"] }
  ]
}
```

Rules:

- `allowed_types` on `RichTextConstraints` requires `entry_links: true` at
  registration (`invalid_bounds` otherwise).
- `entry_link` is an inline node permitted inside `paragraph` and `heading`
  children; placing it at block level or inside a list fails with
  `invalid_child_type`.
- Nesting any `link` or `entry_link` inside another `link` or `entry_link` fails
  with `nested_link`.
- `children` must contain at least one non-empty `text` node
  (`empty_link_children` otherwise), and all child text counts toward
  `max_chars`.
- Plain-text projection (`rich_text_to_plain_text`, `Schema.extract_plain_text`)
  includes the visible text children of `entry_link` nodes verbatim without
  emitting `target_id` or HTML.

`sanguine.schema.linked_article_v1()` provides a sample schema combining single
`entry_ref`, bounded-list `entry_ref`, `rich_text` with `entry_links`, and
nested `composition` Parts (`ref_card` and `group`) carrying both `entry_ref`
and `rich_text` fields.

## Draft write validation and anti-enumeration

All typed Entry write operations in `sanguine.entries` (`create_typed_for`,
`create_typed_for_with`, `save_typed_for`, `save_typed_for_with`,
`edit_composition_for`, `edit_composition_for_with`, as well as local
`create_space_typed*`, `create_typed*`, `save_typed*`, `edit_composition*`)
extract references via `Registry.extract_references` and validate every target
inside the SQLite write transaction:

1. Target must have a valid Entry ID string (non-empty printable ASCII, up to
   `MAX_ENTRY_ID_LEN = 128` bytes).
2. Target must exist in the **same Space** as the source Entry.
3. Target must **not be archived** (`archived_at IS NULL`).
4. For actor-authorized writes (`*_for*`), the actor must hold `manage` scope in
   the Space and live `view_draft` permission on the target Entry.
5. Only after steps 1–4 succeed are `allowed_types` (`disallowed_target_type`)
   and `reusable_only` (`non_reusable_target`) checked.

Missing, cross-Space, archived, syntactically invalid, and unauthorized targets
(even when an unauthorized target also has a disallowed `type_key`) all return
the **exact same structured `ValidationError`** so callers cannot enumerate
hidden Entry IDs or infer their types:

```json
{
  "code": "invalid_entry_ref",
  "path": "/featured",
  "message": "referenced entry is unavailable or not accessible",
  "issues": [
    {
      "code": "invalid_entry_ref",
      "path": "/featured",
      "message": "referenced entry is unavailable or not accessible"
    }
  ]
}
```

When the caller is authorized to view a non-archived same-Space target whose
`type_key` is excluded by `allowed_types`, write validation reports
`code: "disallowed_target_type"` at the exact RFC 6901 JSON Pointer `path`
(for example `/featured`, `/related/1`, `/sections/0/value/target`, or
`/body/blocks/0/children/1/target_id`).

## Migration 9, atomic indexing, and historical retention

Migration 9 (`entry archival and reverse references`) appends:

- `entries.archived_at` (`INTEGER`, nullable non-negative Unix timestamp in ms,
  enforced by insert/update triggers).
- `entry_references(space_id, source_entry_id, source_revision_id, target_entry_id, field_path, usage_kind)`
  (`WITHOUT ROWID`, primary key `(space_id, source_entry_id, source_revision_id, field_path)`),
  referencing `revisions(space_id, entry_id, id)` and `entries(space_id, id)`.
  `usage_kind` is `'entry_ref'` for `entry_ref` fields and `'entry_link'` for
  `rich_text` `entry_link` nodes.
- Reverse-lookup index `entry_references_target(space_id, target_entry_id, source_entry_id, source_revision_id, field_path)`.
- Append-only immutability triggers (`prevent_entry_references_replacement`,
  `immutable_entry_references`, `retain_entry_references`) matching `revisions`.
- Defense-in-depth trigger `check_archive_active_refs` blocking archival while
  active references exist.

Run `./sanguine migrate` on any version 8 or earlier database before opening it.

### Atomic transaction and active vs historical edges

Every typed revision write appends the revision row, inserts all extracted
`entry_references` rows for that `source_revision_id`, advances the Entry's
`draft_id`/`version`, and writes the audit/outbox event inside one SQLite
transaction. Any validation failure, stale version conflict, duplicate slug, or
audit failure rolls back every table together.

Because `entry_references` rows are keyed by `source_revision_id` and retained
immutably:

- **Active usage**: an edge whose source Entry is non-archived
  (`archived_at IS NULL`) and whose `source_revision_id` equals the source
  Entry's current `draft_id` (`in_draft: true`) or `published_id`
  (`in_published: true`).
- **Historical usage**: an edge whose `source_revision_id` is neither the
  source Entry's current `draft_id` nor `published_id`, or whose source Entry
  has been archived (`source_archived: true`).

Replacing a link in a new draft immediately clears active draft usage for the
replaced target while keeping the prior revision's edge intact in historical
usage. If the prior revision is still the source Entry's `published_id`, the
edge remains **active** (`in_draft: false, in_published: true`) until a newer
revision without the link is published.

## Permission-filtered reverse-usage query

`sanguine.entries.reverse_usage(mut db, actor, query: UsageQuery) -> UsagePage`
answers "who references target X":

- Requires `actor.scope == "manage"` (`Error.Forbidden` otherwise) and bounded
  pagination `1 <= limit <= 100`, `offset >= 0` (`Error.InvalidQuery` otherwise).
- Requires the target Entry to exist in `actor.space_id` and `actor` to hold
  live `view_draft` permission on the target. Nonexistent, cross-Space, and
  unauthorized targets all fail identically with `Error.Missing`.
- Filters referencing source Entries against the actor's live `view_draft`
  policy tree (`WITH RECURSIVE allowed(id) ...`) **before** `ORDER BY`, `LIMIT`,
  and `OFFSET`.
- Supports `UsageScope.Active` (default), `UsageScope.Historical`, and
  `UsageScope.All`.
- Returns `UsagePage { items, limit, offset, has_more }` using `LIMIT + 1` look-ahead
  with **no total count**. Hidden source Entry IDs, slugs, titles, revisions,
  and counts are never exposed.

## Archive and deletion guards

Entries preserve immutable revision history and are soft-archived via
`sanguine.entries.archive(mut db, key, expected, actor, request_id)` (hard
`DELETE FROM entries` is also prevented by `revisions` and `entry_references`
foreign keys and retention triggers):

- Rejects archiving the Space root (`Error.Root`), a published Entry
  (`Error.PublishedBranch`), an Entry with non-archived children
  (`Error.HasChildren`), an already-archived Entry (`Error.Archived`), or a
  stale version (`Error.Conflict`).
- Calls `sanguine.entries.check_unreferenced(mut db, key)` (and is additionally
  guarded by the SQLite `check_archive_active_refs` trigger), failing with
  `Error.Referenced` (`Error.Referenced.code() == "entry_referenced"`) while any
  other non-archived Entry in the Space references `key` in its current
  `draft_id` or `published_id`.
- Does not disclose referencing Entry IDs, titles, or counts on conflict.
- Self-references (`source_entry_id == target_entry_id`) do not deadlock
  archiving an otherwise unreferenced Entry.
- Archiving an unpublished referencing source Entry transitions its edges to
  historical (`source_archived: true`) and unblocks archiving its target.

## Verification

Run the reference, migration, and full workspace test suites from the
repository root:

```sh
blood test src/domain/references_tests.blood
blood test src/storage/migrations_tests.blood
blood run sanguine.example.references.main
blood check
blood lint
blood build -o ./sanguine
```
