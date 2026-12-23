// GitHub expressions look like JS template strings but are not - they are the
// literal text of the workflow files.
/* eslint-disable no-template-curly-in-string */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { evaluate } = require('../support/github-expression');
const { runnerFor } = require('../support/shell-step');

const load = file => yaml.safeLoad(fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'));

const workflow = load('.github/workflows/publish-staging-migrator.yml');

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

const DISPATCH = 'workflow_dispatch';
const PULL_REQUEST = 'pull_request';

// The environment mapping form: STAGING_MIGRATOR on dispatch, none on PR.
const ENVIRONMENT_EXPRESSION =
  "${{ github.event_name == 'workflow_dispatch' && 'STAGING_MIGRATOR' || '' }}";

// The stale-publish guard: dispatches may only come from staging-new.
const STAGING_ONLY_GUARD =
  "github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/staging-new'";

// A step with no `if:` runs; one with `if:` runs when the condition holds.
// GitHub skips every step after a failed one unless the condition opts back in
// with always() / failure() / cancelled() - the same semantics as
// deploy-pipeline.test.js.
const optsIntoFailure = /always\(\)|failure\(\)|cancelled\(\)/;
const stepRuns = (step, context = {}) => {
  if (context.jobFailed && !optsIntoFailure.test(step.if || '')) return false;
  return step.if ? evaluate(step.if, context) : true;
};

// Every step that may touch AWS at all. Each is gated on the dispatch event,
// so a pull_request run cannot reach any of them.
const AWS_CAPABLE_STEPS = [
  'Guard the dispatch inputs',
  'Configure AWS credentials (publish-only role)',
  'Verify the assumed role',
  'Log in to ECR',
  'Tag with the registry-hosted SHA tag',
  'Push the image',
  'Capture the pushed image digest',
  'Write the provenance record',
];

// The job-level env every publish step reads; the runner's environment on a
// real runner carries these, so the tests have to supply them.
const JOB_ENV = {
  AWS_REGION: 'us-east-1',
  AWS_ACCOUNT_ID: '804253134887',
  ECR_REPOSITORY: 'staging-streetlives-migrator',
  ARTIFACT_BUCKET: 'staging-streetlives-api-artifacts',
  PROVENANCE_PREFIX: 'streetlives-api/migrator/provenance/',
  IMAGE_TAG: '1111111111111111111111111111111111111111',
};

describe('the staging migrator publish workflow', () => {
  it('is dispatched for publishing and dry-runs on pull requests', () => {
    expect(triggers).toBeDefined();
    expect(triggers.workflow_dispatch.inputs['confirm-account'].required).toBe(true);
    expect(triggers.pull_request).toBeDefined();
    // The dry-run only reacts to changes that could break the image build.
    expect(triggers.pull_request.paths).toContain('docker/migrator/**');
    expect(triggers.pull_request.paths).toContain('sequelize/migrations/**');
  });

  it('builds the image before any credentials exist', () => {
    const buildIndex = stepIndex('Build the migrator image');
    const credentialsIndex = stepIndex('Configure AWS credentials (publish-only role)');
    expect(credentialsIndex).toBeGreaterThan(buildIndex);
  });

  it('gates the environment so PR runs never queue for approval', () => {
    // The mapping form is required for the expression; an empty name on the
    // PR path means no environment at all: GitHub does not resolve an empty
    // name to the protected one.
    expect(job.environment.name).toBe(ENVIRONMENT_EXPRESSION);
  });

  it('runs the credentials, push and provenance steps only on dispatch', () => {
    const dispatchContext = { github: { event_name: DISPATCH } };
    const prContext = { github: { event_name: PULL_REQUEST } };

    AWS_CAPABLE_STEPS.forEach((name) => {
      const step = stepNamed(name);
      expect(step.if).toContain(DISPATCH);
      expect(stepRuns(step, dispatchContext)).toBe(true);
      expect(stepRuns(step, prContext)).toBe(false);
    });
  });

  it('refuses to publish a non-staging-new ref on dispatch', () => {
    const guard = stepNamed('Check the dispatch is from staging-new');
    expect(guard.if).toBe(STAGING_ONLY_GUARD);
  });

  it('guards the identity before any AWS call that can mutate', () => {
    const guardIndex = stepIndex('Verify the assumed role');
    const pushIndex = stepIndex('Push the image');
    const digestIndex = stepIndex('Capture the pushed image digest');
    const provenanceIndex = stepIndex('Write the provenance record');
    expect(pushIndex).toBeGreaterThan(guardIndex);
    expect(digestIndex).toBeGreaterThan(pushIndex);
    expect(provenanceIndex).toBeGreaterThan(digestIndex);
  });

  it('assumes the infra-owned publish-only migrator role', () => {
    const credentials = stepNamed('Configure AWS credentials (publish-only role)');
    expect(credentials.with['role-to-assume'])
      .toBe('arn:aws:iam::804253134887:role/streetlives-api-github-migrator-publisher');
    expect(credentials.with['aws-region']).toBe('us-east-1');
    expect(credentials.with.audience).toBe('sts.amazonaws.com');
  });

  it('grants the runner nothing beyond read and OIDC minting', () => {
    expect(workflow.permissions.contents).toBe('read');
    expect(workflow.permissions['id-token']).toBe('write');
  });

  it('serializes publishes for a ref', () => {
    expect(workflow.concurrency.group).toContain('publish-staging-migrator');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
  });

  it('targets the staging account, its ECR repo, and its artifact bucket', () => {
    expect(job.env.AWS_ACCOUNT_ID).toBe('804253134887');
    expect(job.env.ECR_REPOSITORY).toBe('staging-streetlives-migrator');
    expect(job.env.ARTIFACT_BUCKET).toBe('staging-streetlives-api-artifacts');
    expect(job.env.PROVENANCE_PREFIX).toBe('streetlives-api/migrator/provenance/');
    expect(job.env.AWS_REGION).toBe('us-east-1');
  });

  it('never deploys, invokes, migrates, or deletes anything', () => {
    const raw = fs.readFileSync(
      path.resolve(__dirname, '../..', '.github/workflows/publish-staging-migrator.yml'),
      'utf8',
    );
    expect(raw).not.toMatch(/run-task|register-task-definition|update-task-definition/);
    expect(raw).not.toMatch(/update-function-code|lambda invoke|create-function/);
    expect(raw).not.toMatch(/s3api delete-object|DeleteObject|s3 rm\b/);
    // The publisher never reads any database secret; only the migrator
    // container does, with its own task role.
    expect(raw).not.toMatch(/secretsmanager|describe-db-instances|modify-db-instance/);
    // The workflow itself must never run a migration.
    expect(raw).not.toMatch(/db:migrate/);
    // The migrator ECR repository is immutable, and the release gate pins
    // digests, never mutable tags - so a 'latest' tag can only ever be
    // pushed once, on the first run, and every later publish would fail
    // with a tag-immutability error. Run 50145926304 failed exactly this
    // way, so the workflow must never tag or push 'latest' as an image
    // reference. (Prose comments may mention 'latest' to explain this
    // rule; only docker commands are forbidden.)
    expect(raw).not.toMatch(/docker\s+(?:tag|push)\b[^\n]*:latest\b/);
  });

  it('never interpolates a dispatch input or secret into a script', () => {
    // Actions substitutes ${{ }} as literal text before bash parses the line,
    // so a value containing a backtick or $(...) would execute. Everything
    // dynamic flows through env: instead.
    steps.forEach((step) => {
      expect(step.run || '').not.toMatch(/\$\{\{\s*github\.event\.inputs\./);
      expect(step.run || '').not.toMatch(/\$\{\{\s*secrets\./);
    });
  });

  it('checks out with LFS so migration data files are real bytes', () => {
    const checkout = stepNamed('Checkout');
    expect(checkout.with.lfs).toBe(true);
  });

  describe('the dispatch input guard, run for real', () => {
    const guard = stepNamed('Guard the dispatch inputs');
    const runner = runnerFor(guard);

    it('accepts the correct account id', () => {
      const result = runner(Object.assign({}, JOB_ENV, { CONFIRM_ACCOUNT: '804253134887' }));

      expect(result.status).toBe(0);
    });

    it('refuses a mismatched account id', () => {
      const result = runner(Object.assign({}, JOB_ENV, { CONFIRM_ACCOUNT: '999999999999' }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('does not match the target account');
    });

    it('refuses an empty account id', () => {
      const result = runner(Object.assign({}, JOB_ENV, { CONFIRM_ACCOUNT: '' }));

      expect(result.status).toBe(1);
    });
  });

  describe('the role verification, run for real against a stubbed AWS', () => {
    const verify = stepNamed('Verify the assumed role');
    const runner = runnerFor(verify);

    it('accepts the migrator publisher role in the right account', () => {
      const result = runner(Object.assign({}, JOB_ENV, {}));

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Publishing as');
    });

    it('refuses the right role in the wrong account', () => {
      const result = runner(Object.assign({}, JOB_ENV, { STS_ACCOUNT: '999999999999' }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Refusing to publish');
    });

    it('refuses the wrong role in the right account', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        STS_ARN: 'arn:aws:sts::804253134887:assumed-role/some-other-role/GitHubActions',
      }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Refusing to publish');
      expect(result.stdout).toContain('expected streetlives-api-github-migrator-publisher');
    });
  });

  describe('the digest capture step, run for real against a stubbed AWS', () => {
    const digestStep = stepNamed('Capture the pushed image digest');
    const runner = runnerFor(digestStep);

    const DIGEST = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const OTHER_DIGEST = 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

    it('captures the digest ECR reports and cross-checks the push output', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        PUSHED_DIGEST: DIGEST,
        ECR_DIGEST: DIGEST,
      }));

      expect(result.status).toBe(0);
      expect(result.outputs).toContain(`digest=${DIGEST}`);
    });

    it('fails when ECR reports nothing (no silent publish without provenance)', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        PUSHED_DIGEST: DIGEST,
        ECR_DIGEST: 'None',
      }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::');
    });

    it('fails when the digest ECR holds is not the one this run pushed', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        PUSHED_DIGEST: DIGEST,
        ECR_DIGEST: OTHER_DIGEST,
      }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('is not the digest this run pushed');
    });
  });

  describe('the provenance record, run for real against a stubbed AWS', () => {
    const provenance = stepNamed('Write the provenance record');
    const runner = runnerFor(provenance);

    const DIGEST = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const COMMIT = '1111111111111111111111111111111111111111';

    it('records the digest and the source commit under the provenance prefix', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        IMAGE_DIGEST: DIGEST,
        SOURCE_COMMIT: COMMIT,
        BUILDER_RUN: '123456-1',
      }));

      expect(result.status).toBe(0);
      const record = JSON.parse(result.stdout.match(/\{[\s\S]*\}/)[0]);
      expect(record.source_commit).toBe(COMMIT);
      expect(record.image_digest).toBe(DIGEST);
      expect(record.image_repository)
        .toBe('804253134887.dkr.ecr.us-east-1.amazonaws.com/staging-streetlives-migrator');
      expect(record.built_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(record.builder_run).toBe('123456-1');
      // The record lands in S3 under the provenance prefix keyed by commit.
      const put = result.calls.find(call => call.includes('put-object'));
      expect(put).toContain('--bucket staging-streetlives-api-artifacts');
      expect(put).toContain(`--key streetlives-api/migrator/provenance/${COMMIT}.json`);
    });

    it('fails when no digest was captured (no silent publish without provenance)', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        IMAGE_DIGEST: '',
        SOURCE_COMMIT: COMMIT,
        BUILDER_RUN: '123456-1',
      }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::');
    });

    it('fails when the read-back digest does not match the pushed one', () => {
      const result = runner(Object.assign({}, JOB_ENV, {
        IMAGE_DIGEST: DIGEST,
        SOURCE_COMMIT: COMMIT,
        BUILDER_RUN: '123456-1',
        S3_READBACK_DIGEST: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      }));

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('does not match the pushed digest');
    });
  });

  it('still writes a summary even after a failed push', () => {
    const summary = stepNamed('Summary');
    expect(summary.if).toBe('always()');
    expect(stepRuns(summary, { jobFailed: true })).toBe(true);
  });
});

describe('the migrator container entrypoint', () => {
  const entrypoint = fs.readFileSync(
    path.resolve(__dirname, '../..', 'docker/migrator/entrypoint.sh'),
    'utf8',
  );

  it('fails closed when neither DATABASE_SECRET_ARN nor DATABASE_HOST is set', () => {
    expect(entrypoint).toMatch(/Neither DATABASE_SECRET_ARN nor DATABASE_HOST is set/);
    expect(entrypoint).toMatch(/set -euo pipefail/);
  });

  it('fails closed when the secret is set but the host is missing', () => {
    expect(entrypoint).toMatch(/DATABASE_HOST is not set/);
    // The host check runs before any credential work.
    expect(entrypoint.indexOf('DATABASE_HOST is not set'))
      .toBeLessThan(entrypoint.indexOf('Credential bootstrap'));
  });

  it('takes the host from the task environment, never the secret', () => {
    expect(entrypoint).toMatch(/host is task configuration, never secret/);
  });

  it('accepts both a Secrets Manager ARN and an inline JSON secret document', () => {
    expect(entrypoint).toMatch(/arn:aws:secretsmanager:/);
    expect(entrypoint).toMatch(/Parsing the inline JSON secret/);
  });

  it('resolves credentials before anything imports config or models', () => {
    const secretLoadIndex = entrypoint.indexOf('SecretsManagerClient');
    // lastIndexOf: the file's header comment also names the exec command, and
    // the executable one is the file's last line.
    const cliIndex = entrypoint.lastIndexOf('exec npx sequelize-cli db:migrate');
    expect(secretLoadIndex).toBeGreaterThan(-1);
    expect(cliIndex).toBeGreaterThan(secretLoadIndex);
  });

  it('enforces verified TLS and refuses to run without the RDS bundle', () => {
    expect(entrypoint).toMatch(/NODE_ENV must be production/);
    expect(entrypoint).toMatch(/DATABASE_SSL=false is forbidden/);
    expect(entrypoint).toMatch(/rds-us-east-1-bundle\.pem/);
  });

  it('does not wrap the run in one transaction', () => {
    // CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
    expect(entrypoint).not.toMatch(/sequelize\.transaction/);
    expect(entrypoint).not.toMatch(/BEGIN;/);
  });

  it('never disables certificate verification', () => {
    expect(entrypoint).not.toMatch(/rejectUnauthorized\s*[:=]\s*false/);
  });
});

describe('the migrator Dockerfile', () => {
  const dockerfile = fs.readFileSync(
    path.resolve(__dirname, '../..', 'docker/migrator/Dockerfile'),
    'utf8',
  );

  it('builds on the Node 24 image the staging Lambda also uses', () => {
    expect(dockerfile).toMatch(/FROM node:24/);
  });

  it('installs both prod and dev dependencies from the lockfile', () => {
    expect(dockerfile).toMatch(/npm ci --ignore-scripts --no-audit --no-fund/);
    expect(dockerfile).toMatch(/npm install --ignore-scripts --no-save --no-audit --no-fund/);
    expect(dockerfile).toMatch(/COPY package\.json package-lock\.json \.\//);
  });

  it('carries the migrations, the src tree, the CLI config and babel config', () => {
    ['COPY sequelize ./sequelize', 'COPY src ./src', 'COPY .sequelizerc babel.config.js ./']
      .forEach(line => expect(dockerfile).toContain(line));
  });

  it('is non-root and its runtime tree is not writable by the runtime user', () => {
    expect(dockerfile).toMatch(/USER migrator/);
    expect(dockerfile).toMatch(/chmod -R a-w \/app/);
  });

  it('does not bake credentials or the database host into the image', () => {
    expect(dockerfile).not.toMatch(/ENV DATABASE/);
    expect(dockerfile).not.toMatch(/DATABASE_(HOST|USER|PASSWORD|SECRET_ARN)=/);
  });
});
