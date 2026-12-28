# Sanguine development

Update the relevant guide in [docs](docs/README.md) with each implementation commit. Describe observable behavior, configuration, examples, errors, permissions and migration steps as applicable. For internal changes, document invariants or verification procedures. Keep instructions accurate for the current build. Link new guides from the index. Run examples against disposable data and check links before committing. Never include secrets or queue logs.

Keep the MCP server under `mcp/` synchronized with the HTTP API. Once `mcp/` is in place, every commit that adds or changes HTTP routes or `docs/openapi.json` must update the matching MCP tools, resources, tests and `docs/mcp.md`, and pass `npm test` in `mcp/`.

Write plain imperative commit messages that describe the change. Never include ticket IDs, issue numbers or prefixes such as `07 `, `06a `, `#12` or `ticket 08` in commit subjects or bodies.

This checkout uses `git config --local core.hooksPath .githooks`. The pre-commit hook requires staged documentation for changes to src/ or package.blood (and checks MCP coverage once `mcp/` exists). The commit-msg hook rejects ticket and issue references in commit messages. The post-commit hook pushes each attached branch to the same branch on origin. This setting is local and enabling it on a new clone opts into automatic pushes. Do not bypass the hooks or force-push. Check the push result before marking a ticket built. A failed push leaves the commit local. Resolve connectivity or authentication issues and verify synchronization.
