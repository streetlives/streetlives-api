/**
 * Runs the migration-context part of codex-auto-approve.yml's "Build protected run prompt"
 * step for real, against a throwaway git repository, so the files the reviewer is given for a
 * sequelize/ PR are checked rather than read off the YAML.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');

const WORKFLOW = '.github/workflows/codex-auto-approve.yml';
const STEP = 'Build protected run prompt and bounded PR context';
const START = '# Migration context';
const END = 'cat > .codex-run/context.md';

const workflow = yaml.safeLoad(fs.readFileSync(path.resolve(__dirname, '../..', WORKFLOW), 'utf8'));

const snippet = () => {
  const step = workflow.jobs.codex_auto_approve.steps.find(s => s.name === STEP);
  if (!step) throw new Error(`No step named "${STEP}"`);
  const from = step.run.indexOf(START);
  const to = step.run.indexOf(END);
  if (from < 0 || to < from) throw new Error('Migration context markers not found in the step');
  return step.run.slice(from, to);
};

const git = (cwd, ...args) => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    }),
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (dir, file, content) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};

const TRIGGERS = [
  'table\ttrigger\tfunction\tdefinition',
  'holiday_schedules\tholiday_schedules_update_trigger\tf\tCREATE TRIGGER ...',
  'locations\tlocations_slug_trigger\tg\tCREATE TRIGGER ...',
  '',
].join('\n');

// develop has migrations a and b; the snapshot was taken after a only. The PR adds c (an
// UPDATE on a trigger table, in mixed case), a seeder naming locations, and a config change.
const makeRepo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-migration-context-'));
  git(dir, 'init', '-q');
  write(dir, 'sequelize/migrations/20250101-a.js', 'module.exports = {};\n');
  write(dir, 'sequelize/migrations/20250102-b.js', 'module.exports = {};\n');
  write(dir, 'sequelize/migrations/README.md', 'not a migration\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'develop');
  git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');

  write(
    dir, 'sequelize/migrations/20250103-c.js',
    "module.exports = { up: q => q.sequelize.query('UPDATE Holiday_Schedules SET x = 1') };\n",
  );
  write(dir, 'sequelize/seeders/20250104-seed.js', '// inserts into locations\n');
  write(dir, 'sequelize/config/database.js', 'module.exports = {};\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pr');
  return { dir, head: git(dir, 'rev-parse', 'HEAD') };
};

const repo = makeRepo();

afterAll(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

/**
 * @param {string[]} changed lines of `git diff --name-status`
 * @param {{prompt?: boolean, schema?: string[], applied?: string}} protectedFiles what develop
 *   provides: the migration prompt, which snapshot files, and the snapshot's applied migrations
 */
const ALL_SCHEMA_FILES = [
  'triggers.tsv', 'applied-migrations.txt', 'schema.sql', 'snapshot-info.txt',
];
const run = (changed, options = {}) => {
  const { prompt = true, schema = ALL_SCHEMA_FILES, applied = '20250101-a.js\n' } = options;
  ['.codex-run', '.codex-protected'].forEach((d) => {
    fs.rmSync(path.join(repo.dir, d), { recursive: true, force: true });
  });
  write(repo.dir, '.codex-run/changed-files.txt', changed.length ? `${changed.join('\n')}\n` : '');
  fs.mkdirSync(path.join(repo.dir, '.codex-protected/schema'), { recursive: true });
  if (prompt) write(repo.dir, '.codex-protected/migration-review.md', 'migration prompt\n');
  const contents = {
    'triggers.tsv': TRIGGERS,
    'applied-migrations.txt': applied,
    'schema.sql': '-- schema\n',
    'snapshot-info.txt': 'source: stage\n',
  };
  schema.forEach(f => write(repo.dir, `.codex-protected/schema/${f}`, contents[f]));

  const script = `set -euo pipefail\n${snippet()}\necho "HAS_MIGRATIONS=$HAS_MIGRATIONS"\n`;
  const result = spawnSync('bash', ['-c', script], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { HEAD_SHA: repo.head }),
  });
  const read = (f) => {
    const p = path.join(repo.dir, '.codex-run', f);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  };
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    hasMigrations: (result.stdout.match(/HAS_MIGRATIONS=(\w+)/) || [])[1],
    read,
  };
};

describe('codex-auto-approve migration context', () => {
  describe('deciding whether a PR changes sequelize/', () => {
    it.each([
      ['an added migration', ['A\tsequelize/migrations/20250103-c.js']],
      ['a modified migration', ['M\tsequelize/migrations/20250101-a.js']],
      ['a deleted migration', ['D\tsequelize/migrations/20250102-b.js']],
      ['a rename into sequelize/', ['R100\tsrc/old.js\tsequelize/seeders/20250104-seed.js']],
      ['a rename out of sequelize/', ['R100\tsequelize/seeders/20250104-seed.js\tsrc/new.js']],
    ])('includes the context for %s', (label, changed) => {
      const result = run(changed);
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('true');
      expect(result.read('migration-review.md')).toBe('migration prompt\n');
      expect(result.read('schema/triggers.tsv')).toBe(TRIGGERS);
    });

    it('adds nothing for a PR outside sequelize/', () => {
      const result = run(['M\tsrc/app.js', 'M\tdocs/sequelize/notes.md']);
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('false');
      expect(result.read('migration-review.md')).toBeNull();
      expect(result.read('schema')).toBeNull();
    });

    it('adds nothing for an empty diff', () => {
      const result = run([]);
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('false');
    });
  });

  describe('when develop does not have the files yet', () => {
    it('skips the migration context without the prompt', () => {
      const result = run(['A\tsequelize/migrations/20250103-c.js'], { prompt: false });
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('false');
      expect(result.read('schema')).toBeNull();
    });

    it('still runs, with empty lists, without a snapshot', () => {
      const result = run(['A\tsequelize/migrations/20250103-c.js'], { schema: [] });
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('true');
      expect(result.read('schema-pending-migrations.txt')).toBe('');
      expect(result.read('migration-trigger-hits.txt')).toBe('');
      expect(fs.readdirSync(path.join(repo.dir, '.codex-run/schema'))).toEqual([]);
    });
  });

  describe('when develop has only part of the snapshot', () => {
    it.each([
      ['triggers.tsv only', ['triggers.tsv']],
      ['everything but triggers.tsv', ALL_SCHEMA_FILES.filter(f => f !== 'triggers.tsv')],
      ['everything but snapshot-info.txt', ALL_SCHEMA_FILES.filter(f => f !== 'snapshot-info.txt')],
    ])('withholds all of it (%s)', (label, schema) => {
      const result = run(['A\tsequelize/migrations/20250103-c.js'], { schema });
      expect(result.status).toBe(0);
      expect(result.hasMigrations).toBe('true');
      expect(result.stdout).toMatch(/::warning::The schema snapshot on develop is missing/);
      expect(fs.readdirSync(path.join(repo.dir, '.codex-run/schema'))).toEqual([]);
      expect(result.read('schema-pending-migrations.txt')).toBe('');
      expect(result.read('migration-trigger-hits.txt')).toBe('');
      expect(result.read('migration-review.md')).toBe('migration prompt\n');
    });

    it('withholds a snapshot with an empty file', () => {
      run(['A\tsequelize/migrations/20250103-c.js'], { applied: '' });
      expect(fs.readdirSync(path.join(repo.dir, '.codex-run/schema'))).toEqual([]);
    });

    it('passes a complete snapshot through', () => {
      const result = run(['A\tsequelize/migrations/20250103-c.js']);
      expect(result.stdout).not.toMatch(/::warning::/);
      expect(fs.readdirSync(path.join(repo.dir, '.codex-run/schema')).sort())
        .toEqual(['applied-migrations.txt', 'schema.sql', 'snapshot-info.txt', 'triggers.tsv']);
    });
  });

  describe('pending migrations', () => {
    it('lists the .js migrations on develop the snapshot has not applied', () => {
      const result = run(['A\tsequelize/migrations/20250103-c.js']);
      // b is on develop but not in applied-migrations.txt; c is only on the PR; README is not .js.
      expect(result.read('schema-pending-migrations.txt')).toBe('20250102-b.js\n');
    });

    it('is empty when the snapshot is current', () => {
      const result = run(['A\tsequelize/migrations/20250103-c.js'], {
        applied: '20250102-b.js\n20250101-a.js\n',
      });
      expect(result.read('schema-pending-migrations.txt')).toBe('');
    });
  });

  describe('trigger hits', () => {
    it('names trigger tables per changed migration and seeder, case-insensitively', () => {
      const result = run([
        'A\tsequelize/migrations/20250103-c.js',
        'A\tsequelize/seeders/20250104-seed.js',
        'M\tsequelize/config/database.js',
      ]);
      expect(result.status).toBe(0);
      expect(result.read('migration-trigger-hits.txt')).toBe([
        'sequelize/migrations/20250103-c.js: holiday_schedules',
        'sequelize/seeders/20250104-seed.js: locations',
        '',
      ].join('\n'));
    });

    it('says so when a migration names no trigger table', () => {
      const result = run(['M\tsequelize/migrations/20250101-a.js']);
      expect(result.read('migration-trigger-hits.txt'))
        .toBe('sequelize/migrations/20250101-a.js: no trigger tables named directly\n');
    });

    it('skips deleted files, which have no content at the head', () => {
      const result = run(['D\tsequelize/migrations/20250102-b.js']);
      expect(result.status).toBe(0);
      expect(result.read('migration-trigger-hits.txt')).toBe('');
    });

    it('skips a file renamed out of sequelize/', () => {
      const result = run(['R100\tsequelize/seeders/20250104-seed.js\tsrc/new.js']);
      expect(result.read('migration-trigger-hits.txt')).toBe('');
    });

    it('uses the destination of a rename', () => {
      const result = run(['R100\tsrc/old.js\tsequelize/seeders/20250104-seed.js']);
      expect(result.read('migration-trigger-hits.txt'))
        .toBe('sequelize/seeders/20250104-seed.js: locations\n');
    });
  });
});
