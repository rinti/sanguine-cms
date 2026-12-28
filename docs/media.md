# Private media library

Sanguine manages Space- and folder-scoped private images and documents in Blood
with bounded streaming uploads, byte-level magic sniffing, local blob storage
with opaque server-generated keys, optimistic concurrency, and authorized raw
downloads.

## Configuration

| Variable | Default | Accepted values |
| --- | --- | --- |
| `SANGUINE_MEDIA_DIR` | Sibling `sanguine-media` beside `SANGUINE_DB_PATH` | Local directory path. Blank paths, ASCII control characters, `:memory:`, `file:` URIs, root `/` and `..` traversal segments are rejected. |
| `SANGUINE_MAX_UPLOAD_BYTES` | `10485760` (10 MiB) | Integer from `1` to `104857600` (100 MiB), decimal digits only. |

Validate effective settings with `./sanguine config`. Blobs are stored under
`<SANGUINE_MEDIA_DIR>/blobs/<storage_key>` and in-flight uploads stream through
`<SANGUINE_MEDIA_DIR>/.tmp/<uuid>.part` on the same filesystem so finalization
uses `fsync` followed by an atomic rename. Caller filenames are never used on
disk.

## Schema (Migrations 6 and 7)

Migration 6 (`media folders and private assets`) adds:

- `folders(space_id, id, name, created_by, created_ms, updated_ms)` linked by
  foreign key to Migration 4's `asset_folders(space_id, id, parent_id)`. This
  keeps full compatibility with `policy_nodes` and inherited `folder` policy
  grants.
- `assets(space_id, id, folder_id, storage_key, filename, mime_type, byte_size,
  sha256, width, height, alt_text, attribution, version, archived_at,
  created_by, created_ms, updated_ms)`.

Migration 7 (`asset focal points`) adds normalized focal point coordinates:

- `focal_x REAL` and `focal_y REAL` on `assets`, constrained to `[0.0, 1.0]`
  (or `NULL` for non-image assets) by `BEFORE INSERT` and `BEFORE UPDATE`
  triggers.
- Image assets (`image/png`, `image/jpeg`, `image/webp`) default to
  `focal_x = 0.5, focal_y = 0.5`; existing image rows are backfilled on
  upgrade. Non-image assets (`application/pdf`) keep `focal_x: null, focal_y: null`.

## Permissions and anti-enumeration

- Every media endpoint requires a valid `manage`-scoped bearer credential.
- Listing folders (`GET /v1/manage/folders`) and listing assets
  (`GET /v1/manage/assets`) filter authorized folders via the recursive policy
  graph **before** applying pagination (`limit` 1–100, `offset` >= 0).
- Creating a top-level folder (`parent_id` omitted or `null`) requires `media`
  (or `admin`) on the Space; unauthorized callers receive `403 forbidden`.
- Creating a child folder, uploading into a folder, reading, updating,
  archiving, or downloading an asset requires `media` on the target folder (and
  on **both** source and destination folders when moving an asset via `PATCH`).
- Missing, cross-Space, and unauthorized folder or asset IDs return an
  identical `404 not_found` response with zero blob bytes to prevent ID
  enumeration.

## Accepted formats and validation

`POST /v1/manage/assets` inspects actual file magic bytes and compares them
against the declared `Content-Type` header. Only safe passive formats are
accepted:

- `image/png`: validates the 8-byte signature and `IHDR` chunk; records exact
  pixel `width` and `height`.
- `image/jpeg`: validates `SOI` and scans bounded markers for `SOF`; records
  exact pixel `width` and `height`.
- `image/webp`: validates `RIFF`/`WEBP` and `VP8 `, `VP8L`, or `VP8X` headers;
  records exact pixel `width` and `height`.
- `application/pdf`: validates `%PDF-1.x` or `%PDF-2.x`; stores `width: null`
  and `height: null`.

Mismatched `Content-Type` vs file bytes, SVG, HTML, scripts, executables, and
corrupt image headers are rejected with `415 unsupported_media_type`. Uploads
exceeding `SANGUINE_MAX_UPLOAD_BYTES` (fixed `Content-Length` or chunked) are
rejected with `413 body_too_large`. Any failed, rejected, timed-out, or
interrupted upload closes and deletes its temporary file and leaves zero orphan
files or database rows.

Display filenames are sanitized by stripping path components, traversal markers,
control characters, and unsafe header characters.

## HTTP routes

See [openapi.json](openapi.json) for full request and response schemas:

- `GET /v1/manage/folders` — list authorized folders (`parent_id`, `limit`, `offset`).
- `POST /v1/manage/folders` — create a folder (`{"name", "parent_id"}`) with parent check, cycle prevention, and sibling name uniqueness (`409` on duplicate).
- `POST /v1/manage/assets?folder_id=...&filename=...&alt_text=...&attribution=...` — stream raw binary bytes with declared `Content-Type`; returns `201 Created` with asset metadata.
- `GET /v1/manage/assets` — list authorized assets (`folder_id`, `q`, `include_archived`, `limit`, `offset`). Archived assets are hidden by default.
- `GET /v1/manage/assets/{id}` — read single asset metadata.
- `PATCH /v1/manage/assets/{id}` — update `alt_text`, `attribution`, `filename`, `folder_id`, and/or normalized image focal point (`focal_x`, `focal_y` in `[0.0, 1.0]`) guarded by expected `version` (`409 conflict` on stale version or archived asset; `400 bad_request` on `NaN`, `Infinity`, out-of-range coordinates, or focal-point edits on non-image assets).
- `POST /v1/manage/assets/{id}/archive` — archive an active asset guarded by expected `version` (`409 conflict` on stale version or already archived).
- `GET /v1/manage/assets/{id}/content` — authorized raw download returning `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment; filename="..."`, and `Cache-Control: private, no-store`.
- `GET /v1/manage/assets/{id}/variants` — list available transform presets, oriented source dimensions, focal point, resolved output `width`/`height`, `mime_type`, `byte_size` (`null` until materialized, exact integer once cached), `cached`, `source_version`, and variant URL paths. Returns `400` for non-image assets and `422` if the source exceeds decode limits.
- `GET /v1/manage/assets/{id}/variants/{preset}` — generate on demand or serve a cached metadata-stripped derivative returning `Content-Type`, `X-Content-Type-Options: nosniff`, and `Cache-Control: private, no-store`. Returns `404` for unauthorized/missing assets or unknown presets, `400` for non-image assets, and `422` if the source exceeds decode limits or fails native decoding.

## Bounded image variants

Image derivatives are generated on demand through a narrow C FFI wrapper
(`src/media/image_native.c`) linked against maintained native codecs
(`libpng`, `libjpeg` / `libjpeg-turbo`, `libwebp`, and `libwebpdemux`). No
custom image decoders are used.

### Named presets

| Preset | Fit mode | Max dimensions | Output format | MIME type | Quality | Behavior |
| --- | --- | --- | --- | --- | --- | --- |
| `thumb` | `crop` | `160x160` | `webp` | `image/webp` | `80` | Direct focal-point crop box up to `160x160` without upscaling. |
| `card` | `cover` | `640x360` | `jpeg` | `image/jpeg` | `82` | Largest `16:9` focal-point crop scaled to fit within `640x360` without upscaling. |
| `hero` | `contain` | `1280x720` | `png` | `image/png` | `90` | Aspect-preserving fit inside `1280x720` without cropping or upscaling. |

All presets are bounded to at most `4096x4096` pixels and quality `1..100`.

### Decode limits, orientation, and metadata stripping

- **Pre-allocation decode limits**: before allocating any full RGBA pixel
  buffer, native headers are checked against max source width `8192`, max
  source height `8192`, and max total pixels `32,000,000` (32 megapixels).
  Images exceeding either limit are rejected with `422 unprocessable_entity`.
- **EXIF orientation**: EXIF orientation tags (`1..8`) from JPEG `APP1`, PNG
  `eXIf`, and WebP `EXIF` metadata are applied automatically **before**
  focal-point cropping and dimension resolution.
- **Metadata stripping**: derivatives are re-encoded cleanly from pixel buffers
  with zero EXIF, XMP, IPTC, GPS, ICC profile, or text comment chunks.

### Disk caching and singleflight deduplication

- Derivatives are cached immutably under
  `<SANGUINE_MEDIA_DIR>/variants/<space_id>/<asset_id>/v<version>-<focal_hash>/<preset>.<ext>`.
- Writes stream to `<SANGUINE_MEDIA_DIR>/.tmp/<uuid>.part`, call `fsync`, and
  publish via atomic `rename` so concurrent readers never observe partial files.
- Updating `focal_x`, `focal_y`, or incrementing the asset `version` produces a
  new cache key naturally without mutating prior files.
- An in-process `std.sync.SingleFlight` coordinator (shared across the HTTP
  server's bounded worker pool) coalesces concurrent cache-miss requests for
  the same `(space_id, asset_id, version, focal_hash, preset)` so decode and
  encode execute once per miss.
- Every variant metadata and byte request re-checks the caller's current
  `media` permission on the source asset's folder before reading or generating
  any bytes. Missing, cross-Space, and unauthorized asset IDs return an
  identical `404 not_found` with zero image bytes.

Every folder creation, asset upload, metadata update, move, and archive records
an immutable `audit_events` row (`folder.create`, `asset.create`,
`asset.update`, `asset.move`, `asset.archive`) and corresponding `outbox` job
in the same SQLite transaction.

## Local verification example

```sh
(
  set -eu
  dir=$(mktemp -d)
  trap 'kill "$pid" 2>/dev/null || true; rm -rf "$dir"' EXIT
  export SANGUINE_DB_PATH="$dir/demo.sqlite3"
  export SANGUINE_MEDIA_DIR="$dir/media"
  export SANGUINE_LISTEN="127.0.0.1:18088"
  ./sanguine migrate
  space=$(./sanguine identity create-space --locale en)
  owner=$(./sanguine identity provision --space "$space" --kind user --name Owner)
  ./sanguine identity first-admin --space "$space" --principal "$owner"
  token=$(./sanguine identity issue --space "$space" --principal "$owner" --scope manage --ttl 300 \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
  ./sanguine serve >/dev/null 2>"$dir/server.log" &
  pid=$!
  sleep 0.3

  folder_id=$(curl -fsS -X POST "http://$SANGUINE_LISTEN/v1/manage/folders" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -d '{"name":"Docs"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

  printf '%%PDF-1.7\n1 0 obj<<>>endobj\n%%%%EOF\n' > "$dir/sample.pdf"
  asset_id=$(curl -fsS -X POST "http://$SANGUINE_LISTEN/v1/manage/assets?folder_id=$folder_id&filename=sample.pdf" \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/pdf" \
    --data-binary "@$dir/sample.pdf" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

  curl -fsSI "http://$SANGUINE_LISTEN/v1/manage/assets/$asset_id/content" \
    -H "Authorization: Bearer $token"
)
```

Run the automated test suites:

```sh
blood test
blood check
blood lint
blood build -o ./sanguine
python3 -B tests/test_media.py
python3 -B tests/test_variants.py
(cd mcp && npm test)
```

## Limitations

- Blobs and cached variants are stored on the local filesystem without
  encryption at rest; run Sanguine behind a trusted TLS terminator and restrict
  OS permissions on `SANGUINE_MEDIA_DIR`.
- Cached variant files under `<SANGUINE_MEDIA_DIR>/variants/` are immutable by
  version and focal hash; offline garbage collection of superseded variant
  files is left to operator maintenance or a future background sweep job.
- Building on macOS links `libpng`, `libjpeg`, `libwebp`, and `libwebpdemux`
  from Homebrew (`/opt/homebrew`); Linux builds link the corresponding
  system libraries (`libpng-dev`, `libjpeg-dev`, `libwebp-dev`).
