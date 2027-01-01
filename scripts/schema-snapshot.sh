#!/usr/bin/env bash
# Writes a schema-only snapshot of the database named by DATABASE_* into sequelize/schema/.
#
# The Codex PR reviewer (.github/workflows/codex-auto-approve.yml) reads these files from the
# develop branch head whenever a PR touches sequelize/, so it can see the triggers and functions
# a migration will fire. The schema cannot be rebuilt from sequelize/migrations alone (the base
# schema predates the first migration), so it has to come from a real database.
#
# Point it at Stage (develop's schema) - not at a local DB restored from an old dump:
#   SNAPSHOT_SOURCE=stage DATABASE_HOST=... DATABASE_NAME=... DATABASE_USER=... \
#     DATABASE_PASSWORD=... npm run db:schema-snapshot
#
# Output. The first three are deterministic, so a refresh of an unchanged schema leaves them
# unchanged and a real change shows as a reviewable diff. snapshot-info.txt records when the
# snapshot was taken, so it changes on every refresh by design: the reviewer uses that date.
#   schema.sql             pg_dump --schema-only of the public schema
#   triggers.tsv           one row per user trigger: table, trigger, function, full definition
#   applied-migrations.txt  rows of "SequelizeMeta", i.e. which migrations the snapshot includes
#   snapshot-info.txt      source label, date, server version
#
# The reviewer trusts these files, so they are all-or-nothing: everything is written to a
# temporary directory and checked, and the four files replace the committed ones only if every
# step succeeded. On any failure the committed snapshot is left exactly as it was.
# SCHEMA_SNAPSHOT_DIR overrides the output directory (the tests use it).
set -euo pipefail

: "${DATABASE_HOST:?set DATABASE_HOST}"
: "${DATABASE_NAME:?set DATABASE_NAME}"
: "${DATABASE_USER:?set DATABASE_USER}"
: "${DATABASE_PASSWORD:?set DATABASE_PASSWORD}"
SNAPSHOT_SOURCE="${SNAPSHOT_SOURCE:-unspecified}"

OUT_DIR="${SCHEMA_SNAPSHOT_DIR:-$(cd "$(dirname "$0")/.." && pwd)/sequelize/schema}"
mkdir -p "$OUT_DIR"
TMP_DIR="$(mktemp -d "$OUT_DIR/.snapshot.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "schema-snapshot: $*; the committed snapshot was not changed" >&2
  exit 1
}

export PGHOST="$DATABASE_HOST" PGPORT="${DATABASE_PORT:-5432}" PGDATABASE="$DATABASE_NAME" \
  PGUSER="$DATABASE_USER" PGPASSWORD="$DATABASE_PASSWORD"

# --no-owner/--no-privileges keep role names out of the repo. pg_dump 17.6+ writes
# \restrict/\unrestrict lines with a random key on every run, and the version header changes with
# the client; drop both so an unchanged schema produces an unchanged file.
pg_dump --schema-only --no-owner --no-privileges --schema=public > "$TMP_DIR/raw.sql" \
  || fail "pg_dump failed"
sed -E '/^\\(un)?restrict /d; /^-- Dumped (from|by) /d' "$TMP_DIR/raw.sql" > "$TMP_DIR/schema.sql"
rm -f "$TMP_DIR/raw.sql"

psql -X -v ON_ERROR_STOP=1 -At -F $'\t' > "$TMP_DIR/triggers.tsv" <<'SQL' \
  || fail "listing triggers failed"
SELECT 'table', 'trigger', 'function', 'definition'
UNION ALL
SELECT * FROM (
  SELECT c.relname::text, t.tgname::text, p.proname::text, pg_get_triggerdef(t.oid)
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE NOT t.tgisinternal AND n.nspname = 'public'
  ORDER BY 1, 2
) triggers;
SQL

psql -X -v ON_ERROR_STOP=1 -At -c 'SELECT name FROM "SequelizeMeta" ORDER BY name' \
  > "$TMP_DIR/applied-migrations.txt" || fail "listing applied migrations failed"

SERVER_VERSION="$(psql -X -v ON_ERROR_STOP=1 -At -c 'SHOW server_version')" \
  || fail "reading the server version failed"

# Check the output before it can replace anything.
grep -q '^CREATE TABLE ' "$TMP_DIR/schema.sql" || fail "schema.sql has no CREATE TABLE"
if grep -nE '^(ALTER .* OWNER TO|GRANT |REVOKE |ALTER DEFAULT PRIVILEGES)' "$TMP_DIR/schema.sql" >&2
then
  fail "schema.sql contains ownership or privilege statements"
fi
[ "$(head -n 1 "$TMP_DIR/triggers.tsv")" = $'table\ttrigger\tfunction\tdefinition' ] \
  || fail "triggers.tsv has no header row"
[ -s "$TMP_DIR/applied-migrations.txt" ] || fail "SequelizeMeta lists no applied migrations"
[ -n "$SERVER_VERSION" ] || fail "the server version is empty"
# A short password would match ordinary schema text by chance, so only check real ones.
if [ "${#DATABASE_PASSWORD}" -ge 8 ]; then
  for f in schema.sql triggers.tsv applied-migrations.txt; do
    if grep -qF -- "$DATABASE_PASSWORD" "$TMP_DIR/$f"; then
      fail "$f contains the database password"
    fi
  done
fi

{
  echo "source: $SNAPSHOT_SOURCE"
  echo "taken_at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "server_version: $SERVER_VERSION"
  echo "latest_applied_migration: $(tail -n 1 "$TMP_DIR/applied-migrations.txt")"
} > "$TMP_DIR/snapshot-info.txt"

for f in schema.sql triggers.tsv applied-migrations.txt snapshot-info.txt; do
  mv -f "$TMP_DIR/$f" "$OUT_DIR/$f"
done

echo "Wrote $OUT_DIR ($(($(wc -l < "$OUT_DIR/triggers.tsv") - 1)) triggers," \
  "$(wc -l < "$OUT_DIR/applied-migrations.txt" | tr -d ' ') applied migrations)"
