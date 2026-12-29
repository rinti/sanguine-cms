# Ordered Compositions of typed Parts

A `composition` field represents an ordered sequence of typed Parts stored as a
JSON array inside an Entry revision. Composition schemas, validation, and
normalization live in `sanguine.schema` (`src/domain/schema.blood`) and run
automatically through the typed Entry write helpers in `sanguine.entries`
(`src/domain/entries.blood`).

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.composition.main
```

```text
schema {"fields":[{"constraints":{"format":"plain","max_length":160,"min_length":1},"help":"Page title shown to readers.","key":"title","kind":"text","label":"Title","required":true},{"constraints":{"max_items":20,"min_items":1,"parts":[{"fields":[{"constraints":{"max":4,"min":2},"default":2,"help":"Heading level from 2 to 4.","key":"level","kind":"integer","label":"Level","required":true},{"constraints":{"format":"plain","max_length":160,"min_length":1},"help":"Heading text.","key":"text","kind":"text","label":"Text","required":true}],"help":"Section heading.","kind":"heading","label":"Heading","max_count":3,"min_count":1},{"fields":[{"constraints":{"format":"plain","max_length":4000,"min_length":1},"help":"Paragraph body text.","key":"text","kind":"text","label":"Text","required":true}],"help":"Body copy paragraph.","kind":"paragraph","label":"Paragraph"},{"fields":[{"constraints":{"values":["info","warning"]},"default":"info","help":"Visual emphasis level.","key":"tone","kind":"enum","label":"Tone","required":true},{"constraints":{"format":"plain","max_length":500,"min_length":1},"help":"Callout message.","key":"text","kind":"text","label":"Text","required":true}],"help":"Highlighted editorial callout.","kind":"callout","label":"Callout","max_count":2}]},"help":"Ordered sequence of content Parts.","key":"body","kind":"composition","label":"Body","required":true}],"help":"Editorial page composed of ordered typed Parts.","label":"Page","type_key":"page","version":1}
rev1 {"title":"Welcome","body":[{"id":"part_1","kind":"heading","value":{"level":2,"text":"Overview"}},{"id":"para_intro","kind":"paragraph","value":{"text":"Ordered typed Parts."}},{"id":"part_2","kind":"heading","value":{"level":3,"text":"Next Steps"}}]}
rev2 {"title":"Welcome","body":[{"id":"part_2","kind":"heading","value":{"level":3,"text":"Next Steps"}},{"id":"part_1","kind":"heading","value":{"level":2,"text":"Updated Overview"}},{"id":"part_3","kind":"callout","value":{"tone":"info","text":"IDs stay stable across edits and reorders."}}]}
```

## Composition schema format

Declare a Composition field using `FieldKind.Composition(CompositionConstraints)`
with optional total bounds (`min_items`, `max_items`) and an ordered non-empty
list of allowed `PartKind` definitions (`parts`):

- `min_items` / `max_items`: optional non-negative 64-bit integer bounds on the
  total number of Parts in the array.
- `parts`: ordered list of `PartKind` definitions allowed in that field. Each
  `PartKind` specifies:
  - `kind`: normalized slug (`[a-z0-9_-]`, 1–64 bytes), unique within the
    Composition field.
  - `label`: required non-empty trimmed display label without ASCII control
    characters.
  - `help`: optional descriptive text without ASCII control characters.
  - `min_count` / `max_count`: optional non-negative 64-bit integer bounds on
    how many times this Part kind may appear in the Composition. Repeated Part
    kinds are allowed up to `max_count` (or unbounded up to `max_items` when
    omitted).
  - `fields`: ordered record field definitions validated for the Part's `value`
    object (bounded by `MAX_RECORD_DEPTH = 8`).

### Canonical schema JSON metadata

In `Schema.to_json()` and `Registry.to_json()`, a `composition` field emits
object keys in strict ASCII lexicographical order while preserving the declared
order of `parts` and each Part's `fields`:

```json
{
  "constraints": {
    "max_items": 20,
    "min_items": 1,
    "parts": [
      {
        "fields": [
          {
            "constraints": { "max": 4, "min": 2 },
            "default": 2,
            "help": "Heading level from 2 to 4.",
            "key": "level",
            "kind": "integer",
            "label": "Level",
            "required": true
          },
          {
            "constraints": { "format": "plain", "max_length": 160, "min_length": 1 },
            "help": "Heading text.",
            "key": "text",
            "kind": "text",
            "label": "Text",
            "required": true
          }
        ],
        "help": "Section heading.",
        "kind": "heading",
        "label": "Heading",
        "max_count": 3,
        "min_count": 1
      }
    ]
  },
  "help": "Ordered sequence of content Parts.",
  "key": "body",
  "kind": "composition",
  "label": "Body",
  "required": true
}
```

### Registration checks

`Registry.register` and `Schema.validate_definition` reject invalid Composition
definitions before they can be used:

- Empty `parts` list (`empty_composition`).
- Invalid Part `kind` key (`invalid_part_kind`), duplicate Part `kind` within
  one Composition (`duplicate_part_kind`), or invalid `label`/`help`.
- Duplicate or invalid field definitions inside a Part's `fields`, or nesting
  depth exceeding `MAX_RECORD_DEPTH` (`max_depth_exceeded`).
- Impossible total or per-kind bounds (`invalid_bounds`): negative `min_items`,
  `max_items`, `min_count`, or `max_count`; `min_items > max_items`;
  `min_count > max_count`; sum of per-kind `min_count` exceeding `max_items`;
  or (when every Part kind has a finite `max_count`) sum of per-kind `max_count`
  below `min_items`.
- Invalid Composition `default` values, including unknown Part kinds, malformed
  or duplicate Part IDs, extra keys, or count violations (`invalid_default`).

## Part wire format and ID lifecycle

Every persisted Composition value is a JSON array of Part objects shaped
exactly as:

```json
{"id":"<opaque-id>","kind":"<part-kind>","value":{...}}
```

Top-level keys on a Part object are restricted strictly to `id`, `kind`, and
`value`. Extra keys are rejected (`unknown_property`) and duplicate keys are
rejected (`duplicate_property`).

### Part ID rules

- **Allowed format**: tight printable ASCII `[A-Za-z0-9_-]{1,64}`
  (`sanguine.schema.valid_part_id`, `MAX_PART_ID_LEN = 64`). Empty strings,
  leading/trailing/internal whitespace, non-ASCII characters, punctuation other
  than `_` and `-`, and strings longer than 64 bytes are rejected with
  `invalid_part_id`.
- **Revision-wide uniqueness**: duplicate Part IDs anywhere within the same
  Entry revision (inside one Composition array or across multiple Composition
  fields on the same Entry) are rejected with `duplicate_part_id`.
- **New Parts omitting `id`**:
  - `Schema.normalize_json` / `Registry.normalize_json` (and
    `sanguine.entries.create_space_typed`, `create_typed`, `save_typed`) draw
    collision-resistant opaque UUIDv4 IDs from OS randomness (`std.sys.Random`).
  - `Schema.normalize_json_with` / `Registry.normalize_json_with` (and
    `sanguine.entries.create_space_typed_with`, `create_typed_with`,
    `save_typed_with`) accept a deterministic `PartIdGenerator`
    (`PartIdGenerator.sequential("part_")`) for reproducible tests and
    fixtures.
  - All valid caller-supplied IDs in the revision are collected before any new
    IDs are generated, so generated IDs never collide with caller-supplied IDs
    appearing later in the same payload.
- **Edits, reorders, removals, and immutability**:
  - Caller-supplied valid IDs are preserved verbatim across edits and reorders.
  - Each `save_typed` / `save_typed_with` call appends a new immutable revision
    in SQLite (`revisions` is protected against `UPDATE`/`DELETE` by the
    `immutable_revision` trigger), leaving prior revision bytes unchanged.
  - `Schema.validate_persisted_json` / `Registry.validate_persisted_json`
    require every persisted Part to carry a valid, unique `id`.

## Input vs normalized output JSON fixtures

All fixtures below use `sanguine.schema.page_v1()` with
`PartIdGenerator.sequential("part_")` (verified verbatim in
[`src/domain/composition_tests.blood`](../src/domain/composition_tests.blood)).

### Revision 1: initial save (mixed omitted and caller-supplied IDs)

Input JSON (unsorted object keys, whitespace, omitted IDs on parts `0` and `2`,
caller-supplied ID `"para_intro-01"` on part `1`):

```json
{
  "body": [
    { "value": { "text": "Introduction", "level": 2 }, "kind": "heading" },
    { "id": "para_intro-01", "kind": "paragraph", "value": { "text": "Sanguine stores ordered typed Parts." } },
    { "kind": "heading", "value": { "level": 3, "text": "Details" } }
  ],
  "title": "Composition Guide"
}
```

Normalized persisted JSON:

```json
{"title":"Composition Guide","body":[{"id":"part_1","kind":"heading","value":{"level":2,"text":"Introduction"}},{"id":"para_intro-01","kind":"paragraph","value":{"text":"Sanguine stores ordered typed Parts."}},{"id":"part_2","kind":"heading","value":{"level":3,"text":"Details"}}]}
```

### Revision 2: edit, reorder, remove, and add without ID

Input JSON (reorders `part_2` ahead of `part_1`, edits `part_1`'s text, removes
`para_intro-01`, and appends a new `callout` without an `id`):

```json
{
  "title": "Composition Guide",
  "body": [
    { "id": "part_2", "kind": "heading", "value": { "level": 3, "text": "Details" } },
    { "id": "part_1", "kind": "heading", "value": { "level": 2, "text": "Updated Introduction" } },
    { "kind": "callout", "value": { "tone": "info", "text": "Part IDs survive edits and reorders." } }
  ]
}
```

Normalized persisted JSON (even when a fresh sequential generator restarts at
`part_1`, it skips existing `part_1` and `part_2` and assigns `part_3`):

```json
{"title":"Composition Guide","body":[{"id":"part_2","kind":"heading","value":{"level":3,"text":"Details"}},{"id":"part_1","kind":"heading","value":{"level":2,"text":"Updated Introduction"}},{"id":"part_3","kind":"callout","value":{"tone":"info","text":"Part IDs survive edits and reorders."}}]}
```

Revision 1 remains stored with its original bytes unchanged.

## Validation errors and JSON Pointer paths

Composition validation reports structured `ValidationIssue` entries carrying
stable machine codes and exact RFC 6901 JSON Pointer paths (escaping `~` as
`~0` and `/` as `~1`):

| Failure | Code | Example path |
| --- | --- | --- |
| Disallowed Part `kind` | `unknown_part_kind` | `/body/1/kind` |
| Extra top-level key on Part | `unknown_property` | `/body/1/extra` |
| Invalid Part payload field | field error code (e.g. `too_short`, `out_of_range`, `unknown_property`) | `/body/2/value/text` |
| Malformed Part `id` | `invalid_part_id` | `/body/1/id` |
| `null` Part `id`, `kind`, `value`, or element | `null_not_allowed` | `/body/1/id`, `/body/0` |
| Duplicate Part `id` anywhere in revision | `duplicate_part_id` | `/body/2/id` |
| Missing `id` on persisted revision check | `missing_required` | `/body/1/id` |
| Fewer Parts than `min_items` | `too_few_items` | `/body` |
| More Parts than `max_items` | `too_many_items` | `/body` |
| Fewer Parts of a kind than `min_count` | `part_kind_too_few` | `/body` |
| More Parts of a kind than `max_count` | `part_kind_too_many` | `/body` |
| Exhausted/failing Part ID generator | `id_generation_failed` | `""` |

Any rejected write fails inside the SQLite transaction before appending a
revision or writing audit/outbox rows, leaving the Entry version, prior
revisions, and all database tables unchanged.

## Verification

Run the Composition tests, example, and full build checks from the repository
root:

```sh
blood test src/domain/composition_tests.blood
blood run sanguine.example.composition.main
blood check
blood lint
blood build -o ./sanguine
```
