## Migration review (this PR changes `sequelize/`)

Much of this database's behavior lives in triggers and PL/pgSQL functions, not in `src/`. A
migration's visible SQL is rarely the whole story. The 2026-12-05 incident is the pattern to look
for: two data migrations ran `UPDATE holiday_schedules ...`, `holiday_schedules_update_trigger`
fired for every row, and `locations.last_validated_at` was stamped `NOW()` on 1,501 locations that
nobody had validated. Neither migration mentioned `locations`.

### Schema context

- `.codex-run/schema/schema.sql`: schema-only dump of the Stage database (develop's schema).
- `.codex-run/schema/triggers.tsv`: every user trigger, as table, trigger, function, definition.
- `.codex-run/schema/snapshot-info.txt`: when the snapshot was taken.
- `.codex-run/schema-pending-migrations.txt`: migrations merged to develop that the snapshot does
  not include yet. Read them and apply them mentally on top of the snapshot.
- `.codex-run/migration-trigger-hits.txt`: a mechanical pre-scan listing tables that have triggers
  and are named in the changed migration files. It is a starting point, not a complete list: it
  misses tables reached through models, string-built SQL, and trigger cascades.

These files come from develop, not from the PR. If `.codex-run/schema/` is empty, develop has no
complete snapshot (a partial one is withheld): reconstruct the relevant triggers from `sequelize/migrations/` (search them for
`CREATE TRIGGER` and `create or replace function`), and say in `summary` that you had to.

### Required procedure

For every migration (and seeder) the PR adds or changes:

1. **List every table it writes**: DDL (`ALTER`, `CREATE`, `DROP`), DML (`INSERT`, `UPDATE`,
   `DELETE`, `TRUNCATE`), whether written as raw SQL, through `queryInterface`, or through models
   imported from `src/models`.
2. **Find the triggers on each table** in `triggers.tsv`. For each, note the events (`INSERT`,
   `UPDATE`, `UPDATE OF <columns>`, `DELETE`), any `WHEN` condition, and `FOR EACH ROW` or
   `STATEMENT`. Decide whether this migration's statements fire it. `ALTER TABLE ... ADD COLUMN`
   alone fires no row triggers; a backfill `UPDATE` of the new column does.
3. **Read each fired trigger function in `schema.sql`** and list what it writes. Follow the cascade:
   if the function updates another table that has its own triggers, repeat step 2 for that table,
   until nothing new fires.
4. **State the side effects** on derived data, at minimum: `locations.last_validated_at`,
   `locations.slug` and `location_slug_redirects`, search vectors, and `metadata` audit rows. Give
   an estimate of how many rows are affected if the migration's `WHERE` clause makes it possible.
5. **Check the mitigation.** An unintended side effect is acceptable only if the migration prevents
   or repairs it in the same transaction, for example by recomputing `last_validated_at` with
   `get_last_validated_date_for_location` (see
   `20260604000001-migrate-covid19-event-to-closure.js` and
   `20261216120000-restore-last-validated-after-holiday-migrations.js`), and only if a test proves
   it.
6. **Check changes to triggers and functions themselves.** A migration that replaces a function
   such as `get_slug` or `update_last_validated_at_on_locations` changes behavior for every future
   write. Compare the old and new bodies, and state which future writes now behave differently. A
   change to `get_slug` or its inputs changes public URLs; say which locations' slugs change and
   whether their old slugs still redirect.
7. **Check operational safety**:
   - Will it finish within the production role's 30 s `statement_timeout`, or does it
     `SET LOCAL statement_timeout` inside its transaction?
   - Is it expand/contract safe while the old Lambda is still running?
   - Is there a working `down`, or does the PR say why it is irreversible?
   - Does it affect a table or column `custom-analytics` reads?
   - Does it edit reference data that the response cache serves, so a new `CACHE_KEY_PREFIX` is
     needed?
   - Is it covered by an integration test (`test/integration/`)? Remember that `test/setup.js`
     builds its schema from `sequelize.sync` plus a few migrations, so the test database may lack
     the triggers that production has; check whether the test sets them up.

### Decision rules for migrations

REQUEST_CHANGES when:

- a fired trigger changes `last_validated_at`, slugs, slug redirects or audit data, and the
  migration neither prevents nor repairs it;
- it changes a trigger or trigger function, and the PR and linked issue do not explicitly intend the
  behavioral change you found;
- it risks the 30 s timeout without raising it, is not expand/contract safe, or drops data without
  a stated reason;
- you could not complete steps 1 to 4 for it.

### Output

The output schema is unchanged: put the analysis in `summary` and every blocking finding in
`blocking_issues`. In `summary`, add a "Migration impact" part with one short section per migration
file, covering: tables written, triggers fired (with the cascade), side effects on derived data,
mitigation present or missing, operational checks, and test coverage. Name the snapshot date you
relied on, and any pending migrations you had to account for.
