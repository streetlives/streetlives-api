/**
 * Runs scripts/schema-snapshot.sh for real, with stub pg_dump and psql binaries ahead of the
 * PATH. The snapshot is context the PR reviewer trusts, so what the script writes - and what it
 * refuses to write - is checked here rather than read off the script.
 */
// The stub scripts below are bash, not JS: ${...} in them is shell expansion.
/* eslint-disable no-template-curly-in-string */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '../../scripts/schema-snapshot.sh');
const FILES = ['schema.sql', 'triggers.tsv', 'applied-migrations.txt', 'snapshot-info.txt'];
const PASSWORD = 'correct-horse-battery-staple';

const DUMP = [
  '--',
  '-- PostgreSQL database dump',
  '--',
  '\\restrict RANDOMKEY$RANDOM',
  '-- Dumped from database version 16.13',
  '-- Dumped by pg_dump version 17.$RANDOM',
  'CREATE TABLE public.locations (id uuid NOT NULL);',
  'CREATE TRIGGER t AFTER UPDATE ON public.holiday_schedules FOR EACH ROW EXECUTE FUNCTION f();',
  '\\unrestrict RANDOMKEY$RANDOM',
  '',
].join('\n');

// Each stub logs its arguments and the PG* variables it saw, then answers from the environment.
const PG_DUMP = [
  '#!/bin/bash',
  'printf \'pg_dump %s | PGPASSWORD=%s\\n\' "$*" "$PGPASSWORD" >> "$CALLS_LOG"',
  '[ -n "${PGDUMP_STATUS:-}" ] && { echo "partial output"; exit "$PGDUMP_STATUS"; }',
  'if [ -n "${PGDUMP_FILE:-}" ]; then cat "$PGDUMP_FILE"; else eval "cat <<EOF',
  `${DUMP}EOF"; fi`,
  '',
].join('\n');

const PSQL = [
  '#!/bin/bash',
  'printf \'psql %s\\n\' "$*" >> "$CALLS_LOG"',
  'case "$*" in',
  '  *server_version*)',
  '    [ -n "${SHOW_STATUS:-}" ] && exit "$SHOW_STATUS"',
  '    printf \'%s\\n\' "${SHOW_OUTPUT-16.13}" ;;',
  '  *SequelizeMeta*)',
  '    [ -n "${META_STATUS:-}" ] && exit "$META_STATUS"',
  '    if [ -n "${META_OUTPUT+set}" ]; then printf \'%s\' "$META_OUTPUT";',
  '    else printf \'a.js\\nb.js\\n\'; fi ;;',
  '  *)',
  '    cat > /dev/null',
  '    [ -n "${TRIGGERS_STATUS:-}" ] && exit "$TRIGGERS_STATUS"',
  '    if [ -n "${TRIGGERS_OUTPUT+set}" ]; then printf \'%s\' "$TRIGGERS_OUTPUT"; else',
  '      printf \'table\\ttrigger\\tfunction\\tdefinition\\n\'',
  '      printf \'holiday_schedules\\tt\\tf\\tCREATE TRIGGER t\\n\'',
  '    fi ;;',
  'esac',
  '',
].join('\n');

const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO r;';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-snapshot-'));
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'pg_dump'), PG_DUMP, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'psql'), PSQL, { mode: 0o755 });

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let counter = 0;
const run = (env = {}) => {
  counter += 1;
  const out = path.join(tmp, `out-${counter}`);
  fs.mkdirSync(out);
  FILES.forEach(f => fs.writeFileSync(path.join(out, f), `previous ${f}\n`));
  const callsLog = path.join(tmp, `calls-${counter}`);
  fs.writeFileSync(callsLog, '');

  const result = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CALLS_LOG: callsLog,
      SCHEMA_SNAPSHOT_DIR: out,
      SNAPSHOT_SOURCE: 'stage',
      DATABASE_HOST: 'db.example.invalid',
      DATABASE_NAME: 'streetlives',
      DATABASE_USER: 'reader',
      DATABASE_PASSWORD: PASSWORD,
    }, env),
  });
  const read = f => fs.readFileSync(path.join(out, f), 'utf8');
  return Object.assign(result, {
    out,
    read,
    calls: fs.readFileSync(callsLog, 'utf8'),
    leftovers: fs.readdirSync(out).filter(f => !FILES.includes(f)),
  });
};

const expectUnchanged = (result) => {
  FILES.forEach(f => expect(result.read(f)).toBe(`previous ${f}\n`));
  expect(result.leftovers).toEqual([]);
  expect(result.stderr).toMatch(/the committed snapshot was not changed/);
};

const writeDump = (name, content) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, content);
  return file;
};

describe('scripts/schema-snapshot.sh', () => {
  describe('a successful run', () => {
    const result = run();

    it('writes all four files and cleans up', () => {
      expect(result.status).toBe(0);
      expect(result.leftovers).toEqual([]);
      expect(result.read('applied-migrations.txt')).toBe('a.js\nb.js\n');
      expect(result.read('triggers.tsv'))
        .toBe('table\ttrigger\tfunction\tdefinition\nholiday_schedules\tt\tf\tCREATE TRIGGER t\n');
      const info = result.read('snapshot-info.txt').split('\n');
      expect(info[0]).toBe('source: stage');
      expect(info[1]).toMatch(/^taken_at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect(info.slice(2)).toEqual([
        'server_version: 16.13', 'latest_applied_migration: b.js', '',
      ]);
    });

    it('asks pg_dump for the public schema without owners or privileges', () => {
      const dumpCall = 'pg_dump --schema-only --no-owner --no-privileges --schema=public |';
      expect(result.calls).toContain(dumpCall);
    });

    it('passes the password only through the environment', () => {
      expect(result.calls).toMatch(`PGPASSWORD=${PASSWORD}`);
      const commandLines = result.calls.split('\n').map(l => l.split(' | ')[0]);
      commandLines.forEach(line => expect(line).not.toContain(PASSWORD));
      FILES.forEach(f => expect(result.read(f)).not.toContain(PASSWORD));
    });

    it('ignores ~/.psqlrc and stops psql on the first error', () => {
      result.calls.split('\n').filter(l => l.startsWith('psql')).forEach((line) => {
        expect(line).toMatch(/-X -v ON_ERROR_STOP=1/);
      });
    });
  });

  describe('deterministic output', () => {
    it('drops the \\restrict keys and version headers', () => {
      const schema = run().read('schema.sql');
      expect(schema).not.toMatch(/^\\(un)?restrict /m);
      expect(schema).not.toMatch(/^-- Dumped (from|by) /m);
      expect(schema).toMatch(/^CREATE TABLE public\.locations/m);
    });

    it('writes identical files for an unchanged schema, except snapshot-info.txt', () => {
      const first = run();
      const second = run();
      ['schema.sql', 'triggers.tsv', 'applied-migrations.txt'].forEach((f) => {
        expect(second.read(f)).toBe(first.read(f));
      });
    });
  });

  describe('failures leave the committed snapshot untouched', () => {
    it.each([
      ['pg_dump fails', { PGDUMP_STATUS: '1' }, /pg_dump failed/],
      ['listing triggers fails', { TRIGGERS_STATUS: '3' }, /listing triggers failed/],
      ['listing migrations fails', { META_STATUS: '3' }, /listing applied migrations failed/],
      ['reading the server version fails', { SHOW_STATUS: '2' }, /reading the server version/],
      ['the server version is empty', { SHOW_OUTPUT: '' }, /the server version is empty/],
      ['no migrations are applied', { META_OUTPUT: '' }, /lists no applied migrations/],
      ['triggers.tsv has no header', { TRIGGERS_OUTPUT: '' }, /triggers\.tsv has no header row/],
    ])('when %s', (label, env, message) => {
      const result = run(env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(message);
      expectUnchanged(result);
    });

    it('when the dump has no tables', () => {
      const result = run({ PGDUMP_FILE: writeDump('empty.sql', '-- nothing\n') });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/schema\.sql has no CREATE TABLE/);
      expectUnchanged(result);
    });

    it.each([
      ['an owner', 'ALTER TABLE public.locations OWNER TO streetlives;'],
      ['a grant', 'GRANT SELECT ON TABLE public.locations TO devuser;'],
      ['a revoke', 'REVOKE ALL ON SCHEMA public FROM PUBLIC;'],
      ['default privileges', DEFAULT_PRIVILEGES],
    ])('when the dump contains %s', (label, line) => {
      const dump = writeDump(`dump-${label}.sql`, `CREATE TABLE public.t ();\n${line}\n`);
      const result = run({ PGDUMP_FILE: dump });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/ownership or privilege statements/);
      expectUnchanged(result);
    });

    it('when the output contains the database password', () => {
      const dump = writeDump('leak.sql', `CREATE TABLE public.t ();\n-- ${PASSWORD}\n`);
      const result = run({ PGDUMP_FILE: dump });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/schema\.sql contains the database password/);
      expectUnchanged(result);
    });

    it('when a connection setting is missing', () => {
      const result = run({ DATABASE_HOST: '' });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/set DATABASE_HOST/);
      FILES.forEach(f => expect(result.read(f)).toBe(`previous ${f}\n`));
      expect(result.calls).toBe('');
    });
  });
});
