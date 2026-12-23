// GitHub expressions look like JS template strings but are not - they are the
// literal text of the workflow files.
/* eslint-disable no-template-curly-in-string */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

// The workflow under test, loaded from the repo root.
const WORKFLOW_FILE = path.join('.github', 'workflows', 'publish-staging-artifact.yml');
const workflowPath = path.resolve(__dirname, '../..', WORKFLOW_FILE);
const raw = fs.readFileSync(workflowPath, 'utf8');

// YAML 1.1 reads a bare `on:` key as the boolean true.
const ON_KEY = true;
const workflow = yaml.safeLoad(raw);
const job = workflow.jobs.publish;
const { steps } = job;
const triggers = workflow.on || workflow[ON_KEY];

const stepNamed = (name) => {
  const step = steps.find(s => s.name === name);
  if (!step) throw new Error(`No step named "${name}"`);
  return step;
};

const stepIndex = name => steps.findIndex(s => s.name === name);

describe('the staging artifact publish workflow', () => {
  it('is manually dispatched only, with a confirm-account guard input', () => {
    expect(triggers).toBeDefined();
    expect(Object.keys(triggers)).toEqual(['workflow_dispatch']);
    expect(triggers.workflow_dispatch.inputs['confirm-account'].required).toBe(true);
  });

  it('runs against the protected STAGING_ARTIFACTS environment', () => {
    expect(job.environment).toBe('STAGING_ARTIFACTS');
  });

  it('checks out before comparing the dispatched sha with staging-new', () => {
    const checkoutIndex = stepIndex('Checkout');
    const tipCheckIndex = stepIndex('Check the dispatch is for the tip of staging-new');
    // The ref check needs no repository; the tip check needs the checkout's
    // configured origin.
    expect(checkoutIndex).toBeGreaterThan(-1);
    expect(tipCheckIndex).toBeGreaterThan(checkoutIndex);
    expect(stepNamed('Check the dispatch is from staging-new')).toBeDefined();
  });

  it('builds and validates before any AWS credentials exist', () => {
    const buildIndex = stepIndex('Build and validate the package');
    const credentialsIndex = stepIndex('Configure AWS credentials (publish-only role)');
    expect(buildIndex).toBeGreaterThan(-1);
    expect(credentialsIndex).toBeGreaterThan(buildIndex);
  });

  it('never deploys, invokes, migrates, or deletes anything', () => {
    const forbidden = 'update-function-code|lambda invoke|create-function|'
      + 'put-function-configuration|db:migrate|s3api delete-object|DeleteObject|s3 rm';
    expect(new RegExp(forbidden).test(raw)).toBe(false);
  });

  it('publishes with a checksum and a versioned, per-run key', () => {
    const publish = stepNamed('Publish the package and manifest');
    expect(publish.run).toContain('put-object');
    expect(publish.run).toContain('--metadata');
    expect(publish.run).toContain('sha256');
    expect(publish.run).toContain('VersionId');
    // The key includes the source sha and run identity, so two publishes of
    // the same commit never overwrite each other.
    const manifest = stepNamed('Record the manifest');
    expect(manifest.run).toContain('${{ github.run_id }}');
    expect(manifest.run).toContain('${{ github.run_attempt }}');
  });

  it('verifies the published object after upload', () => {
    const verify = stepNamed('Verify the published object');
    expect(verify.run).toContain('head-object');
    expect(verify.run).toContain('--version-id');
    // A checksum mismatch must fail the run, not just log.
    expect(verify.run).toContain('exit 1');
  });

  it('refuses to run for a non-staging-new ref', () => {
    const guard = stepNamed('Check the dispatch is from staging-new');
    expect(guard.if).toBe("github.ref != 'refs/heads/staging-new'");
  });

  it('targets only the staging account and its artifact bucket', () => {
    expect(job.env.ARTIFACT_BUCKET).toBe('staging-streetlives-api-artifacts');
    expect(job.env.ARTIFACT_PREFIX).toBe('streetlives-api/');
    expect(job.env.TARGET_ACCOUNT).toBe('804253134887');
    const credentials = stepNamed('Configure AWS credentials (publish-only role)');
    const roleArn = 'arn:aws:iam::804253134887:role/streetlives-api-github-artifact-publisher';
    expect(credentials.with['role-to-assume']).toBe(roleArn);
  });

  it('serializes publishes and grants the token nothing beyond read and OIDC', () => {
    expect(workflow.concurrency.group).toBe('publish-staging-artifact');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(workflow.permissions.contents).toBe('read');
    // OIDC role assumption fails without id-token: the runner cannot mint the
    // web identity token that sts:AssumeRoleWithWebIdentity verifies.
    expect(workflow.permissions['id-token']).toBe('write');
  });
});
