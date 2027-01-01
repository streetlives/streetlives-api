# Database schema snapshot

Schema-only snapshot of the **Stage** database (develop's schema), read by the Codex PR reviewer
(`.github/workflows/codex-auto-approve.yml`) whenever a PR changes anything under `sequelize/`.

It exists because much of this database's behavior lives in triggers and PL/pgSQL functions
(`last_validated_at`, slugs and slug redirects, search vectors) that no single migration shows. A
migration that only runs `UPDATE holiday_schedules ...` looks harmless until you see that
`holiday_schedules_update_trigger` stamps `locations.last_validated_at = NOW()` on every location it
touches (the 2026-12-05 incident). The schema cannot be rebuilt from `sequelize/migrations/`, because
the base schema predates the first migration, so it has to be dumped from a real database.

| File | Contents |
|---|---|
| `schema.sql` | `pg_dump --schema-only --no-owner --no-privileges --schema=public` |
| `triggers.tsv` | one row per user trigger: table, trigger, function, full `CREATE TRIGGER` |
| `applied-migrations.txt` | `SequelizeMeta` rows: which migrations the snapshot includes |
| `snapshot-info.txt` | source label, date, server version, latest applied migration |

The first three files are deterministic: refreshing an unchanged schema leaves them unchanged.
`snapshot-info.txt` records when the snapshot was taken, so it changes on every refresh.

## Refreshing

After a migration reaches Stage (that is, after its PR merges to `develop` and the deploy workflow
migrates Stage), refresh and commit:

```bash
SNAPSHOT_SOURCE=stage DATABASE_HOST=... DATABASE_NAME=... DATABASE_USER=... DATABASE_PASSWORD=... \
  npm run db:schema-snapshot
```

A refresh is all-or-nothing: the script writes to a temporary directory, checks the result (tables
present; no owner, grant or privilege statements; a trigger header; at least one applied migration;
a server version; no copy of the password), and replaces the four files only if everything passed.
On any failure the committed snapshot is left as it was.

Point it at Stage, not at a local database restored from an older dump. The reviewer compares
`applied-migrations.txt` against `sequelize/migrations/` on develop, and tells the model which merged
migrations the snapshot is missing. A stale snapshot is still useful, but the model is told to apply
those migrations mentally on top of it.

Never hand-edit these files.
