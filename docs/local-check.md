# Check a local installation

Build with `blood build -o ./sanguine`. Run this smoke test in a subshell so the database override expires when the test ends.

```sh
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  export SANGUINE_DB_PATH="$scratch/check.sqlite3"
  ./sanguine config
  ./sanguine migrate
  ./sanguine migrate
  ./sanguine status
)
```

Check that the configuration points to the temporary database. The second migration should leave the installed version unchanged. The final status should report `state=current` with matching installed and latest versions.

Use `status` on an existing database to inspect it without applying migrations. A missing database produces an error. For a database newer than the binary, use a matching build before attempting any writes.

## End-to-end local acceptance suite

To verify the full Sanguine stack from a clean disposable temporary directory
with zero pre-existing state, build the Blood binary, MCP server and production
admin bundle once, then run `tests/acceptance.py`:

```sh
blood build -o ./sanguine
(cd mcp && npm ci --no-audit --no-fund && npm run build)
(cd admin && npm ci --no-audit --no-fund && npm run build)
python3 -B tests/acceptance.py
```

Set `PLAYWRIGHT_CHANNEL=chrome` to use installed Google Chrome (detected
automatically on macOS when `/Applications/Google Chrome.app` is present), set
`PLAYWRIGHT_CHANNEL=` (empty) to use Playwright's bundled Chromium, or set
`SANGUINE_BINARY=/path/to/sanguine` to test a different CLI build.

The runner creates a fresh temporary workspace, starts `./sanguine serve`,
serves `admin/dist/` with a same-origin `/v1/` API proxy and defensive response
headers, starts a mock external preview frontend and signed webhook receiver,
connects the compiled MCP stdio server (`mcp/dist/index.js`), and drives
Playwright across desktop (1366px) and phone (360px) viewports through:

1. Isolated `alpha` and `beta` Spaces, sign-in, browser access delegation,
   media upload, focal-point crop, and public release vs restricted media.
2. Entry authoring with nested Composition Parts, structured rich text (with
   XSS literal-text checks), reusable Entry references, and media blocks.
3. Saved and unsaved external preview handoff (`POST /v1/preview/exchange`)
   with single-use replay rejection and zero draft leakage.
4. Two-stage review policy enforcement, self-approval denial, Part-anchored
   discussion, request changes, revision update, and multi-stage approval.
5. Scheduled publication via `./sanguine jobs run-schedules`, signed webhook
   delivery via `./sanguine webhooks run`, public JSON delivery, reference
   expansion, search, locale fallback (`fr-CA -> fr -> en`), conditional `304`
   revalidation, and MCP stdio tools/resources.
6. Revision diff, restore as draft, concurrent edit lease takeover and
   recovery, withdrawal, cross-Space and draft-isolation checks, clean server
   restart recovery, and `./sanguine backup` / `verify` / `restore` with
   post-restore credential revocation and paused job/webhook resume.

On exit it stops all spawned processes, asserts zero leaked secrets or upload
temp files, and removes its temporary directory.
