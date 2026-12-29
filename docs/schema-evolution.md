# Schema evolution and draft upgrades

Sanguine upgrades Entry drafts across immutable content schema versions without
rewriting historical revisions or altering `published_id` / `published_path`.
Transforms are explicit pure Blood functions registered in
`sanguine.schema.TransformRegistry` (`src/domain/evolution.blood`), executed in
batches by `sanguine.entries.upgrade_space_drafts`
(`src/domain/entries_evolution.blood`), and exposed locally through
`./sanguine schema upgrade` (`src/domain/evolution_cli.blood`).

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.evolution.main
```

```text
steps=3 can_upgrade=true dry=1/1 apply=1/1 rerun_current=1 v1=1 v3=3 published_untouched=true part_ids_kept=true
```

## Adjacent-version transform registration

Register explicit single-step upgrades keyed by `(type_key, from_version -> from_version + 1)`:

```blood
let transforms = sanguine.schema.TransformRegistry.new()
transforms.register("layout_page", 1, 2, sanguine.schema.layout_page_v1_to_v2)?
transforms.register("layout_page", 2, 3, sanguine.schema.layout_page_v2_to_v3)?
```

Registration enforces strict DAG invariants:

| Condition | Error (`TransformRegisterError`) | Code |
| --- | --- | --- |
| Invalid `type_key` slug | `InvalidTypeKey` | `invalid_type_key` |
| `from_version < 1`, `to_version < 1`, or `from_version == i64::MAX` | `InvalidVersion` | `invalid_version` |
| `to_version <= from_version` (self-loop or downgrade) | `Cycle` | `transform_cycle` |
| `to_version != from_version + 1` (skipped version hop) | `NonAdjacentVersion` | `non_adjacent_version` |
| Duplicate `(type_key, from_version)` registration | `DuplicateTransform` | `duplicate_transform` |

Multi-step upgrades (`v1 -> v2 -> v3`) chain strictly through adjacent hops.
If any intermediate hop is unregistered, the upgrade fails with
`missing_transform` and leaves the Entry untouched. When intermediate schemas
are present in `Registry`, each intermediate hop output is validated before
continuing to the next hop.

### Part-ID preservation and helpers

Transform functions have signature
`fn(std.json.Value) -> Result<std.json.Value, ValidationError>` and operate
purely in memory. Surviving Composition Parts keep their opaque `id` verbatim:

- `json_object_get`, `json_object_rename_key`, `json_object_set`, `json_object_remove`
- `rename_nested_part_field(doc, root_composition_field, nested_fields, target_kind, old_key, new_key)`
  walks nested Composition containers (for example `body` -> `columns.left`/`right`
  -> `section.items` -> `gallery.photos`), renames the target field inside Parts
  matching `target_kind`, and preserves every Part `id` and `kind` unchanged.
- Destination normalization (`Schema.normalize_value`) preserves every existing
  valid Part `id` verbatim, rejects invalid or duplicate Part IDs, and assigns
  fresh opaque IDs only to brand-new Parts synthesized without an `id`.

Built-in evolved schemas and transforms included in `builtin_registry()` and
`builtin_transforms()`:

- `layout_page`: `v1 -> v2` renames nested `image.caption` to `image.alt_text`;
  `v2 -> v3` renames nested `image.url` to `image.source_url` and
  `section.title` to `section.heading`.
- `linked_article`: `v1 -> v2` renames `ref_card.target` to `ref_card.entry`
  across both top-level `sections` and nested `group.items`, rebuilding active
  `entry_references` field paths on apply.

## Local CLI invocation

`./sanguine schema upgrade` is a local maintenance command requiring database
file access. It defaults to **dry-run** and opens SQLite read-only unless
`--apply` is passed.

```sh
./sanguine schema upgrade --space <SPACE_ID> --type <TYPE_KEY> [--to <VERSION>] [--apply]
```

| Option | Required | Description |
| --- | --- | --- |
| `--space <SPACE>` | yes | Target Space ID. Entries in other Spaces are never scanned or modified. |
| `--type <TYPE_KEY>` | yes | Registered content type key (for example `layout_page` or `linked_article`). |
| `--to <VERSION>` | no | Destination schema version (`>= 1`). Defaults to the latest registered version for `--type`. |
| `--apply` | no | Persist upgraded drafts. Omit for a read-only dry-run that writes nothing to SQLite. |

### Per-Entry execution flow

Non-archived Entries matching `(space_id, type_key)` are scanned in
deterministic `id ASC` order. Archived Entries (`archived_at IS NOT NULL`) are
excluded. For each scanned Entry:

1. Load the current Entry head (`version`, `draft_id`) and draft revision inside
   a read snapshot. If the draft's `schema_version >= target_version`, count it
   as `already_current` and skip it.
2. Run the adjacent-hop transform chain in memory, preserving surviving Part IDs.
3. Validate the transformed document against the destination schema version
   (nested Parts, Part IDs, `rich_text` constraints, `entry_ref` shapes, and
   live Space-scoped non-archived Entry references).
4. In `--apply` mode, open one SQLite write transaction for that Entry guarded
   by `(expected_version, expected_draft_id, archived_at IS NULL)`:
   - Re-validate live Entry references inside the transaction.
   - Append a **new** immutable draft revision at `target_version` (historical
     revision rows are never modified and remain readable under their original
     schema versions).
   - Insert the new revision's `entry_references` rows so active reverse-usage
     reflects the upgraded paths while historical and published edges stay intact.
   - Advance `entries.draft_id` and increment `entries.version` without altering
     `published_id` or `published_path`.
   - Record an `entry.schema_upgrade` audit event and transactional outbox job.

### Deterministic JSON output and content privacy

Stdout emits one compact JSON summary object with deterministic counts and
sorted per-Entry conflict/failure records. Output never prints Entry titles,
slugs, field values, or private content bodies:

```json
{
  "mode": "dry_run",
  "space_id": "0123456789abcdef0123456789abcdef",
  "type_key": "layout_page",
  "target_version": 3,
  "scanned": 2,
  "upgraded": 1,
  "already_current": 0,
  "skipped_conflict": 1,
  "failed": 0,
  "skipped_conflicts": ["fedcba9876543210fedcba9876543210"],
  "failures": []
}
```

Failed Entries report only `entry_id`, `from_version`, `target_version`,
structured error `code`, RFC 6901 JSON Pointer `path`, static `message`, and
`issues`.

### Exit codes

| Exit code | Meaning |
| --- | --- |
| `0` | Success: all scanned Entries are `already_current` or `upgraded` (`failed == 0`, `skipped_conflict == 0`). |
| `1` | Failure: one or more Entries failed transform or validation (`failed > 0`, summary printed to stdout), or a SQLite/operational error occurred (diagnostic printed to stderr). |
| `2` | Usage or plan error: invalid CLI arguments or environment config, missing Space, or unregistered `--type` / `--to` schema version (diagnostic printed to stderr). |
| `3` | Retryable partial completion: `failed == 0` and `skipped_conflict > 0` because concurrent writers modified one or more Entries between read and apply (summary printed to stdout). |

### Crash-retry and concurrent-edit safety

Each Entry commits in its own expected-version-guarded SQLite transaction:

- **Concurrent edit (`skipped_conflict`):** if an editor or worker updates an
  Entry while the upgrade is transforming it in memory, the guarded transaction
  detects `current.version != expected_version` (or changed `draft_id`), aborts
  only that Entry without clobbering the concurrent edit, records the Entry ID
  in `skipped_conflicts`, and continues upgrading unrelated Entries.
- **Process crash or partial progress:** if the CLI stops partway through a
  Space, previously committed Entries are already at `target_version` and
  unprocessed Entries remain at their previous version. Re-running the exact
  same `--apply` command skips already-upgraded Entries as `already_current`,
  upgrades remaining or previously conflicted Entries from their latest draft
  head, and creates zero duplicate revisions.

## Disposable CLI walkthrough

Run from the repository root after `blood build -o ./sanguine`:

```sh
python3 - <<'PY'
import json, os, sqlite3, subprocess, tempfile, uuid

with tempfile.TemporaryDirectory() as d:
    db_path = os.path.join(d, "evolution.sqlite3")
    env = dict(os.environ, SANGUINE_DB_PATH=db_path)

    def cli(*args):
        return subprocess.check_output(["./sanguine", *args], env=env, text=True).strip()

    cli("migrate")
    space = cli("identity", "create-space", "--locale", "en")
    with sqlite3.connect(db_path) as conn:
        root_id = conn.execute("SELECT root_id FROM spaces WHERE id = ?", (space,)).fetchone()[0]
        entry_id, rev_id = uuid.uuid4().hex, uuid.uuid4().hex
        v1 = json.dumps({
            "title": "Demo",
            "body": [{
                "id": "sec_1", "kind": "section",
                "value": {
                    "title": "Gallery",
                    "items": [{
                        "id": "gal_1", "kind": "gallery",
                        "value": {"photos": [{
                            "id": "img_1", "kind": "image",
                            "value": {"caption": "Peak", "url": "https://cdn.example.org/p.jpg"},
                        }]},
                    }],
                },
            }],
        })
        conn.execute(
            "INSERT INTO entries (space_id,id,parent_id,position,slug,locale,type_key,version,draft_id) VALUES (?,?,?,0,'demo','en','layout_page',1,?)",
            (space, entry_id, root_id, rev_id),
        )
        conn.execute(
            "INSERT INTO revisions (space_id,entry_id,id,type_key,slug,author_id,created_ms,schema_version,content) VALUES (?,?,?,'layout_page','demo','seed',1000,1,?)",
            (space, entry_id, rev_id, v1),
        )
        conn.commit()

    dry = json.loads(cli("schema", "upgrade", "--space", space, "--type", "layout_page"))
    applied = json.loads(cli("schema", "upgrade", "--space", space, "--type", "layout_page", "--apply"))
    rerun = json.loads(cli("schema", "upgrade", "--space", space, "--type", "layout_page", "--apply"))
    assert dry["mode"] == "dry_run" and dry["upgraded"] == 1
    assert applied["mode"] == "apply" and applied["upgraded"] == 1
    assert rerun["already_current"] == 1 and rerun["upgraded"] == 0
    print("ok:", applied["target_version"], rerun["already_current"])
PY
```

## Verification

```sh
blood test src/domain/evolution_tests.blood src/main_tests.blood
blood run sanguine.example.evolution.main
blood check
blood lint
blood build -o ./sanguine
python3 -B tests/test_schema_evolution.py -v
```
