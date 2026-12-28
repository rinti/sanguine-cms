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
