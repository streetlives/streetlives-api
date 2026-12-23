// GitHub expressions look like JS template strings but are not - they are the
// literal text of the workflow files.
/* eslint-disable no-template-curly-in-string */

// STREET-29 (part 2): independent contract tests for the publish-only staging
// artifact workflow. Every assertion runs against the real files in the tree -
// .github/workflows/publish-staging-artifact.yml and the README section that
// documents the AWS-side trust - and the guard scripts the workflow itself
// runs are executed against stub git/aws binaries, so no test here touches
// GitHub or AWS.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const { evaluate } = require('../support/github-expression');

const ROOT = path.resolve(__dirname, '../..');
const WORKFLOW_PATH = path.join(ROOT, '.github/workflows/publish-staging-artifact.yml');

const load = file => yaml.safeLoad(fs.readFileSync(file, 'utf8'));
const workflow = load(WORKFLOW_PATH);
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

// YAML 1.1 reads a bare `on:` key as the boolean true.
const ON_KEY = true;
const triggers = workflow.on || workflow[ON_KEY];

const job = workflow.jobs.publish;
const { steps } = job;

const stepNamed = (name) => {
  const step = steps.find(candidate => candidate.name === name);
  if (!step) throw new Error(`No step named "${name}"`);
  return step;
};
const stepIndex = name => steps.findIndex(candidate => candidate.name === name);

// The environment may be declared as a plain string or as a mapping with a
// name; either way, what joins into the OIDC subject is the name alone.
const environmentName = (aJob) => {
  const { environment } = aJob;
  if (typeof environment === 'string') return environment;
  if (environment && typeof environment === 'object') return environment.name;
  return undefined;
};

// Comment lines are not commands: assertions about what a step *runs* must not
// be tripped by prose that explains what it never runs.
const uncommented = script => script
  .split('\n')
  .filter(line => !line.trim().startsWith('#'))
  .join('\n');

// Every string anywhere in the parsed workflow: env values, step names, run
// scripts (prose inside them included), input names and descriptions.
const stringsOf = (value, acc = []) => {
  if (typeof value === 'string') { acc.push(value); return acc; }
  if (value && typeof value === 'object') {
    Object.keys(value).forEach((key) => {
      acc.push(key);
      stringsOf(value[key], acc);
    });
  }
  return acc;
};

// All the commands the workflow runs, comments stripped.
const codeOf = theSteps => theSteps
  .map(step => uncommented(step.run || ''))
  .join('\n');

// ---------------------------------------------------------------------------
// Running the workflow's own scripts.
//
// Actions substitutes a ${{ }} expression as literal text before bash parses
// the line, so the tests substitute first and run the result under bash, with
// stub git/aws binaries that answer exactly the calls these steps make. An
// expression the tests have no value for fails loudly rather than silently
// being skipped.
const SHA = '1111111111111111111111111111111111111111';
const NEWER_SHA = '2222222222222222222222222222222222222222';
const RUN_ID = '424242';
const ATTEMPT = '1';
const LOCAL_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// On Windows the first bash on PATH is WSL's, which cannot run the stub
// scripts at all (it opens neither the script's Windows path nor the stub
// bin). The Git-for-Windows bash - a sibling of the git executable, the same
// bash the shared shell-step helper assumes - is the one that behaves like
// the runner's. Off Windows the PATH bash is the runner's own.
const findBash = () => {
  if (process.platform !== 'win32') return 'bash';
  const where = spawnSync('where', ['git'], { encoding: 'utf8' });
  const git = ((where.stdout || '').split(/\r?\n/)[0] || '').trim();
  const root = git && path.dirname(path.dirname(git));
  const candidates = root
    ? [path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe')]
    : [];
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error('The Git-for-Windows bash was not found next to git');
  return found;
};

const BASH = findBash();

const ACTIONS_EXPRESSION = /\$\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;

const actionsSub = (script, context) => script.replace(ACTIONS_EXPRESSION, (whole, ref) => {
  const value = context[ref];
  if (value === undefined) {
    // Built by concatenation: a template literal's own ${...} would swallow
    // the workflow's ${{ }} syntax whole.
    throw new Error(['No test value for the workflow expression ${{', ref, '}}'].join(' '));
  }
  return value;
});

// The stub git answers the two lookups the publish path makes: the commit
// being published and staging's remote tip.
const GIT_STUB = [
  '#!/bin/bash',
  'printf \'%s\\n\' "git $*" >> "$CALLS_LOG"',
  'case "$1 $2" in',
  `  "rev-parse HEAD") printf '%s\\n' "\${HEAD_SHA-${SHA}}" ;;`,
  `  "ls-remote origin") printf '%s\\t%s\\n' "\${TIP_SHA-${SHA}}" "refs/heads/staging-new" ;;`,
  '  *) echo "unexpected git call: $*" >&2; exit 9 ;;',
  'esac',
  '',
].join('\n');

// The stub aws answers the three calls the publish path makes: the identity
// guard (STS), the two uploads and the read-back (S3).
const AWS_STUB = [
  '#!/bin/bash',
  'printf \'%s\\n\' "aws $*" >> "$CALLS_LOG"',
  'case "$1 $2" in',
  '  "sts get-caller-identity") printf \'%s\\n\' "${STS_ACCOUNT-804253134887}" ;;',
  '  "s3api put-object") printf \'%s\\n\' "${S3_VERSION_ID-version-1234}" ;;',
  '  "s3api head-object") printf \'%s\\n\' "${HEAD_METADATA}" ;;',
  '  *) echo "unexpected aws call: $*" >&2; exit 9 ;;',
  'esac',
  '',
].join('\n');

// Git-for-Windows bash always puts its own /mingw64/bin and /usr/bin ahead of
// the inherited PATH, which would put the real git ahead of the stub. The
// wrapper re-puts the stub bin first, in whatever path form this bash reads
// (cygpath on Windows, the path as-is everywhere else).
const WRAPPER = [
  'stub="$(cygpath -u "$STUB_BIN" 2>/dev/null || printf \'%s\' "$STUB_BIN")"',
  'script="$(cygpath -u "$STEP_SCRIPT" 2>/dev/null || printf \'%s\' "$STEP_SCRIPT")"',
  'export PATH="$stub:$PATH"',
  '. "$script"',
].join('\n');

const workspace = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-artifacts-contract-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), GIT_STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'aws'), AWS_STUB, { mode: 0o755 });

  let runs = 0;
  const run = ({ step, context, env = {} }) => {
    runs += 1;
    const callsLog = path.join(dir, `calls-${runs}`);
    const outputs = path.join(dir, `outputs-${runs}`);
    const script = path.join(dir, `step-${runs}.sh`);
    fs.writeFileSync(callsLog, '');
    fs.writeFileSync(outputs, '');
    // A Windows checkout holds the workflow as CRLF, and bash reads a CR as
    // part of the command name ('set -euo pipefail\r': exit 127). The runner
    // itself checks out LF, so only the test normalizes.
    fs.writeFileSync(script, actionsSub(step.run, context).replace(/\r\n/g, '\n'));
    const result = spawnSync(BASH, ['-c', WRAPPER], {
      cwd: dir,
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        CALLS_LOG: callsLog,
        GITHUB_OUTPUT: outputs,
        STUB_BIN: bin,
        STEP_SCRIPT: script,
      }, env),
    });
    return Object.assign({}, result, {
      calls: fs.readFileSync(callsLog, 'utf8').split('\n').filter(Boolean),
      outputs: fs.readFileSync(outputs, 'utf8'),
    });
  };

  const write = (name, content) => fs.writeFileSync(path.join(dir, name), content);
  return { dir, run, write };
};

// The values Actions would substitute, taken from the workflow's own
// configuration where the expressions reference it.
const contextWith = extra => Object.assign({
  'env.ARTIFACT_BUCKET': job.env.ARTIFACT_BUCKET,
  'env.ARTIFACT_PREFIX': job.env.ARTIFACT_PREFIX,
  'env.TARGET_ACCOUNT': job.env.TARGET_ACCOUNT,
  'github.sha': SHA,
  'github.run_id': RUN_ID,
  'github.run_attempt': ATTEMPT,
}, extra);

// The protection tooling (STREET-29 part 1) adds a step that verifies, from
// inside the run, that this workflow still targets the protected environment.
// It is optional: these tests follow whichever state the tree is in.
const checkerStep = steps
  .find(step => /node\s+scripts\/\S*staging-artifacts\S*\.mjs/.test(step.run || ''));

describe('the publish workflow shape', () => {
  it('can only be started by a manual dispatch, never by a push or a PR', () => {
    expect(Object.keys(triggers)).toEqual(['workflow_dispatch']);
    // The account confirmation is part of the identity guard, so it has to
    // stay a required input.
    expect(triggers.workflow_dispatch.inputs['confirm-account'].required).toBe(true);
  });

  it('has a single publish job attached to the protected environment', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['publish']);
    expect(environmentName(job)).toBe('STAGING_ARTIFACTS');
  });

  it('grants the runner exactly repository read and OIDC minting', () => {
    // id-token: write is what lets the runner mint the web identity token the
    // publisher role's trust verifies; anything more is attack surface and
    // anything less makes the role unassumable.
    expect(workflow.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(job.permissions).toBeUndefined();
  });

  it('serializes publishes instead of cancelling or interleaving them', () => {
    expect(workflow.concurrency.group).toBe('publish-staging-artifact');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
  });

  it('targets the staging artifact bucket under the component prefix', () => {
    expect(job.env.ARTIFACT_BUCKET).toBe('staging-streetlives-api-artifacts');
    expect(job.env.ARTIFACT_PREFIX).toBe('streetlives-api/');
    expect(job.env.TARGET_ACCOUNT).toBe('804253134887');
  });

  it('reports what was published even when the publish fails', () => {
    expect(stepNamed('Summary').if).toBe('always()');
  });
});

describe('the staging-new-only dispatch gates', () => {
  const refGuard = stepNamed('Check the dispatch is from staging-new');
  const tipGuard = stepNamed('Check the dispatch is for the tip of staging-new');

  it('fails a dispatch that is not from staging-new', () => {
    expect(refGuard.if).toBe("github.ref != 'refs/heads/staging-new'");
    // On staging-new the guard is skipped and the dispatch proceeds; from any
    // other ref the guard runs, and it exits 1.
    expect(evaluate(refGuard.if, { github: { ref: 'refs/heads/staging-new' } })).toBe(false);
    expect(evaluate(refGuard.if, { github: { ref: 'refs/heads/develop' } })).toBe(true);
    expect(refGuard.run).toContain('exit 1');
  });

  it('fails a dispatch whose commit is no longer the tip of staging-new', () => {
    const run = workspace();
    const context = contextWith({});

    const onTheTip = run.run({ step: tipGuard, context, env: { TIP_SHA: SHA } });
    expect(onTheTip.status).toBe(0);

    const stale = run.run({ step: tipGuard, context, env: { TIP_SHA: NEWER_SHA } });
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('::error::staging-new has moved on');
  });

  it('checks both before any AWS credentials exist, and builds before them too', () => {
    const credentials = stepIndex('Configure AWS credentials (publish-only role)');
    expect(stepIndex('Check the dispatch is from staging-new')).toBeLessThan(credentials);
    expect(stepIndex('Check the dispatch is for the tip of staging-new')).toBeLessThan(credentials);
    expect(stepIndex('Build and validate the package')).toBeLessThan(credentials);
  });
});

describe('the publisher role assumption', () => {
  it('assumes the staging account publish-only role over OIDC', () => {
    const credentials = stepNamed('Configure AWS credentials (publish-only role)');

    expect(credentials.uses).toBe('aws-actions/configure-aws-credentials@v4');
    expect(credentials.with['role-to-assume'])
      .toBe('arn:aws:iam::804253134887:role/streetlives-api-github-artifact-publisher');
    expect(credentials.with['aws-region']).toBe('us-east-1');
    expect(credentials.with.audience).toBe('sts.amazonaws.com');
  });
});

describe('the account guard, run for real against a stubbed AWS', () => {
  const guard = stepNamed('Guard the identity');
  const run = workspace();
  const context = confirm => contextWith({ 'github.event.inputs.confirm-account': confirm });

  it('cannot be skipped', () => {
    expect(guard.if).toBeUndefined();
  });

  it('publishes when the runner authenticated as the staging account', () => {
    const result = run.run({ step: guard, context: context('804253134887') });

    expect(result.status).toBe(0);
  });

  it('refuses to publish from any other account', () => {
    const result = run.run({
      step: guard,
      context: context('804253134887'),
      env: { STS_ACCOUNT: '999999999999' },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Refusing to publish');
    expect(result.stderr).toContain('999999999999');
  });

  it('refuses to publish unless the operator confirmed the target account', () => {
    const result = run.run({ step: guard, context: context('999999999999') });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not match the target account');
  });

  it('stands between the credentials and the upload', () => {
    expect(stepIndex('Configure AWS credentials (publish-only role)'))
      .toBeLessThan(stepIndex('Guard the identity'));
    expect(stepIndex('Guard the identity'))
      .toBeLessThan(stepIndex('Publish the package and manifest'));
  });
});

describe('the artifact key, from manifest to verified upload', () => {
  const manifest = stepNamed('Record the manifest');
  const publish = stepNamed('Publish the package and manifest');
  const verify = stepNamed('Verify the published object');

  it('is built from the commit, the run and the attempt, nothing else', () => {
    // The manifest step computes the key from the component prefix, the
    // commit being published, the run id and the attempt; the uploads then
    // take their keys from that computation, never a literal. No two
    // publishes can land on the same key, and no key can name a different
    // commit.
    expect(manifest.run).toContain('sha="$(git rev-parse HEAD)"');
    const keyTemplate = [
      'key="${{ env.ARTIFACT_PREFIX }}${sha}',
      '-${{ github.run_id }}-${{ github.run_attempt }}.zip"',
    ].join('');
    expect(manifest.run).toContain(keyTemplate);
    const keyArgs = publish.run.match(/--key "[^"]*"/g) || [];
    expect(keyArgs).toEqual(['--key "$key"', '--key "$manifest_key"']);
  });

  describe('manifest, upload and read-back, run for real against a stubbed AWS', () => {
    const run = workspace();
    let key;

    beforeAll(() => {
      run.write('dist.zip', 'the package');
      run.write('dist.zip.sha256', `${LOCAL_SHA256}  dist.zip\n`);
      const recorded = run.run({ step: manifest, context: contextWith({}) });
      expect(recorded.status).toBe(0);
      [, key] = recorded.outputs.match(/^key=(.+)$/m);
    });

    it('shapes the key immutably: prefix, commit, run, attempt', () => {
      expect(key).toBe(`streetlives-api/${SHA}-${RUN_ID}-${ATTEMPT}.zip`);
      expect(key).toMatch(/^streetlives-api\/[0-9a-f]{7,40}-\d+-\d+\.zip$/);
    });

    it('records the manifest the release step will pin', () => {
      const recorded = JSON.parse(fs.readFileSync(path.join(run.dir, 'manifest.json'), 'utf8'));

      expect(recorded.component).toBe('streetlives-api');
      expect(recorded.sourceCommit).toBe(SHA);
      expect(recorded.workflowRunId).toBe(Number(RUN_ID));
      expect(recorded.workflowRunAttempt).toBe(Number(ATTEMPT));
      expect(recorded.s3Bucket).toBe('staging-streetlives-api-artifacts');
      expect(recorded.s3Key).toBe(key);
      expect(recorded.zipSha256).toBe(LOCAL_SHA256);
    });

    it('uploads the package and the manifest under the computed keys', () => {
      const result = run.run({
        step: publish,
        context: contextWith({
          'steps.manifest.outputs.key': key,
          'steps.manifest.outputs.sha': SHA,
        }),
      });

      expect(result.status).toBe(0);
      const putObjects = result.calls.filter(call => call.includes('put-object'));
      expect(putObjects).toHaveLength(2);
      expect(putObjects[0]).toContain('--bucket staging-streetlives-api-artifacts');
      expect(putObjects[0]).toContain(`--key ${key}`);
      expect(putObjects[0]).toContain('--body dist.zip');
      expect(putObjects[0]).toContain(`sha256=${LOCAL_SHA256}`);
      expect(putObjects[0]).toContain(`source-commit=${SHA}`);
      expect(putObjects[1]).toContain(`--key ${key.replace(/\.zip$/, '.manifest.json')}`);
      expect(putObjects[1]).toContain('--body manifest.json');
      expect(putObjects[1]).toContain('--content-type application/json');
    });

    it('refuses to call the publish done when the read-back checksum differs', () => {
      const context = contextWith({
        'steps.manifest.outputs.key': key,
        'steps.manifest.outputs.sha': SHA,
      });

      const good = run.run({
        step: verify,
        context,
        env: { HEAD_METADATA: JSON.stringify({ sha256: LOCAL_SHA256 }) },
      });
      expect(good.status).toBe(0);

      const bad = run.run({
        step: verify,
        context,
        env: { HEAD_METADATA: JSON.stringify({ sha256: 'f'.repeat(64) }) },
      });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('Checksum mismatch');
    });
  });
});

describe('what the workflow must never do', () => {
  it('never deploys, invokes, migrates or deletes anything', () => {
    const code = codeOf(steps);

    expect(code).not.toMatch(/update-function-code|lambda invoke|create-function/);
    expect(code).not.toMatch(/run-task|register-task-definition/);
    expect(code).not.toMatch(/delete-object|s3 rm\b|copy-object/);
    expect(code).not.toMatch(/db:migrate/);
    expect(code).not.toMatch(/secretsmanager|describe-db-instances/);
  });

  it('publishes no mutable alias and no key named latest', () => {
    // A mutable alias (streetlives-api/latest.zip, a copy onto the newest
    // key) would let a release pin drift, and a key collision would
    // overwrite a published artifact. ubuntu-latest is the runner image
    // label and the one permitted appearance of the word.
    stringsOf(workflow)
      .filter(value => /latest/i.test(value))
      .forEach(value => expect(value).toBe('ubuntu-latest'));
  });

  it('configures nothing on GitHub and hands no token to any step', () => {
    steps.forEach((step) => {
      const code = uncommented(step.run || '');

      // The environment's reviewers and branch policy are configured by an
      // operator from a workstation; a workflow that could mutate them could
      // also unprotect itself.
      expect(code).not.toMatch(/\bgh\s+(api|auth|label|run|secret|workflow)\b/);
      expect(code).not.toMatch(/api\.github\.com/);
      expect(code).not.toMatch(/\/environments\//);
      expect(step.run || '').not.toMatch(/\$\{\{\s*secrets\./);
    });
    stringsOf(workflow).forEach(value => expect(value).not.toMatch(/GITHUB_TOKEN|GH_TOKEN/));
  });
});

describe('the OIDC subject the publisher role trusts', () => {
  const envName = environmentName(job);

  it('joins this repository and the protected environment into the trusted subject', () => {
    // The role's trust (streetlives-infra, lib/github-deploy-stack.ts) accepts
    // exactly repo:streetlives@16725430/streetlives-api@119272562:environment:STAGING_ARTIFACTS.
    // The workflow contributes the environment half of that subject; the
    // repository half is fixed by where this file lives (streetlives/streetlives-api),
    // and the numeric owner/repo ids - 16725430/119272562 - are enforced on
    // the AWS side, in the role's trust policy: nothing inside this repo can
    // see them, so the join is cross-checked against the README that
    // documents the subject.
    expect(envName).toBe('STAGING_ARTIFACTS');
    const subject = `repo:streetlives@16725430/streetlives-api@119272562:environment:${envName}`;
    expect(readme).toContain(subject);
    // The subject only takes the unclaimable @id form when the repository's
    // OIDC customization pins the immutable subject; the README documents how
    // to verify or restore that setting.
    expect(readme).toMatch(/use_immutable_subject: true/);
    expect(readme).toMatch(/actions\/oidc\/customization\/sub/);
  });
});

describe('the pre-publish environment checker', () => {
  const maybe = checkerStep ? it : it.skip;

  maybe('is wired in before any AWS credentials exist', () => {
    expect(steps.indexOf(checkerStep))
      .toBeLessThan(stepIndex('Configure AWS credentials (publish-only role)'));
  });

  maybe('is non-fatal when gh is unavailable on the runner', () => {
    // The runner's job token cannot read repository settings, so the checker
    // must not turn a missing gh into a failed (or blocked) publish. It is run
    // exactly as the workflow runs it, on a PATH without gh.
    const command = checkerStep.run
      .split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('node '));
    const argv = command.replace(/^node\s+/, '').split(/\s+/);
    const result = spawnSync(process.execPath, argv, {
      cwd: ROOT,
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        PATH: fs.mkdtempSync(path.join(os.tmpdir(), 'no-gh-')),
      }),
    });

    expect(result.status).toBe(0);
  });
});
