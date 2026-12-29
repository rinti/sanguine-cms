# Sanguine guides

Start with the [build and configuration instructions](../README.md). Run commands from the repository root with the compiled CLI.

- [Loopback JSON API](transport.md) covers health, request limits, errors and real HTTP tests. See the [OpenAPI contract](openapi.json).
- [Editor and service credentials](identity.md) covers local provisioning, bearer authentication and revocation.
- [Editorial permissions](policy.md) covers the first administrator, inherited access, groups and delegation.
- [Browser admin](admin.md) covers local sign-in, Space switching, [Entry tree explorer](admin.md#navigate-the-entry-tree), [schema-driven draft forms](admin.md#create-and-edit-drafts-in-browser-forms), [edit locks and recovery](admin.md#edit-locks-and-recovery), [visual composer, rich text and Entry references](admin.md#arrange-nested-content-in-the-visual-composer), [publication and history](admin.md#publish-compare-and-restore-revisions), [media library](admin.md#browse-and-upload-media), [access management](admin.md#manage-access), static hosting and Playwright checks.
- [MCP server](mcp.md) covers stdio setup, client configuration, tools, resources, secret redaction and OpenAPI coverage checks.
- [Check a local installation](local-check.md) covers configuration and a disposable SQLite database.
- [Storage and migrations](../README.md#sqlite) describes the storage boundary. The database commands are documented in the root README.
- [Spaces, Entries and revisions](entries.md) covers the domain API, conflict handling, [edit leases](entries.md#edit-leases), [revision history and restore](entries.md#revision-history-and-restore), [publication and withdrawal](entries.md#publish-and-withdraw) and public path reservations.
- [Review and schedule publication](workflows.md) covers policies, reviewer decisions, [revision discussions](workflows.md#discuss-a-revision), approval invalidation, timed releases, expiry and worker recovery.
- [Versioned content schemas](schemas.md) covers the schema registry, field constraints, per-field visibility/writeability policies, `/v1/manage/schemas` discovery with `ETag`/`If-None-Match`, canonical JSON descriptions, write validation and migration 8.
- [Ordered Compositions of typed Parts](composition.md) covers the `composition` field schema format, nested groups and homogeneous lists, Part ID lifecycle, atomic structural editing operations, safety bounds, validation JSON Pointers, and input vs normalized output fixtures.
- [Structured rich text](rich-text.md) covers the versioned `rich_text` JSON document format, per-field feature constraints, hierarchy/depth/character validation, strict external link `href` checks, internal `entry_link` nodes, raw markup rejection, and deterministic plain-text projection.
- [Typed Entry references and reverse usage](references.md) covers the `entry_ref` field kind (single and bounded list), internal `rich_text` `entry_link` nodes, anti-enumeration write validation, migration 9, atomic reverse-usage indexing, historical edge retention, permission-filtered usage queries, and archive/deletion guards.
- [Reusable Entries and bounded reference resolution](reusable-entries.md) covers `Schema.reusable`, skipping public URL path reservation, `reusable_ref` Parts and `reusable_only`, migration 10 public visibility (`restricted`), `Public` vs `AuthorizedPreview` reference resolution, identical safe omission, cycle/depth/budget traversal limits, and cache-invalidation dependency helpers.
- [Schema evolution and draft upgrades](schema-evolution.md) covers adjacent-version transform registration, multi-step hop chaining, Part-ID preservation, `./sanguine schema upgrade` dry-run and `--apply`, exit codes, and crash-retry behavior.
- [Audit events and durable jobs](events.md) covers [scoped audit history](events.md#read-audit-history), atomic writes, worker leases, retries and local failure inspection.
- [Private media library](media.md) covers `SANGUINE_MEDIA_DIR`, bounded streaming uploads, magic-byte sniffing, folder permissions, authorized downloads, focal points and bounded on-demand image variants.
- [Security model and audit record](security.md) covers the threat model, verified security invariants across HTTP, identity, policy, SQLite, media, MCP and browser admin, remediated findings, verification commands and deployment limits.
