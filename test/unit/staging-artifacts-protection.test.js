// GitHub expressions look like JS template strings but are not - they are the
// literal text of the workflow files.
/* eslint-disable no-template-curly-in-string */

// STREET-29: the STAGING_ARTIFACTS protection tooling.
//
// The shared core (scripts/staging-artifacts-protection.js) is exercised
// directly with injected fakes, so nothing here spawns a real `gh` or touches
// the network. The two CLIs are exercised as subprocesses ONLY in modes that
// provably make no network calls: the dry run (the configure CLI's default),
// the argument gates (which exit before anything is fetched), and the
// checker's --offline and --fixture modes. The live gh/REST transports are
// tested through parseGhResult/ghFetch/httpsFetch with fakes.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  BRANCH_POLICY_NAME,
  CONFIRM_FLAG,
  DEFAULT_REPO,
  DEFAULT_WORKFLOW_PATH,
  ENVIRONMENT_NAME,
  REPO_PATTERN,
  REVIEWER_LOGIN_PATTERN,
  applyConfiguration,
  checkApplyGate,
  evaluateEnvironment,
  evaluateWorkflowReference,
  findingsHaveViolations,
  ghArgsFor,
  ghFetch,
  httpsFetch,
  parseArgs,
  parseGhInclude,
  parseGhResult,
  parseReviewersArg,
  paths,
  readCalls,
  verificationChecklist,
  verifyCalls,
  writeCalls,
} = require('../../scripts/staging-artifacts-protection');

const ROOT = path.resolve(__dirname, '../..');
const CONFIGURE = path.join(ROOT, 'scripts', 'configure-staging-artifacts-env.mjs');
const CHECK = path.join(ROOT, 'scripts', 'check-staging-artifacts-env.mjs');
const WORKFLOW_PATH = path.join(ROOT, DEFAULT_WORKFLOW_PATH);

const repo = DEFAULT_REPO;
const envName = ENVIRONMENT_NAME;
const reviewers = ['alice', 'bob'];

// The environment shape GitHub's REST API returns for
// GET /repos/{repo}/environments/{name}.
const compliantEnvironment = () => ({
  id: 1234567,
  name: envName,
  protection_rules: [
    {
      id: 1,
      type: 'required_reviewers',
      reviewers: reviewers.map((login, i) => ({
        type: 'User',
        reviewer: { login, id: 100 + i },
      })),
    },
  ],
  deployment_branch_policy: {
    protected_branches: false,
    custom_branch_policies: true,
  },
  tag_protection_patterns: [],
});

const spawnNode = (script, args, opts = {}) => spawnSync(
  process.execPath,
  [script].concat(args),
  Object.assign({ encoding: 'utf8' }, opts),
);

describe('the shared core: argument and path handling', () => {
  it('resolves the exact API paths for the default repo and environment', () => {
    expect(paths.environment(repo, envName))
      .toBe('/repos/streetlives/streetlives-api/environments/STAGING_ARTIFACTS');
    expect(paths.branchPolicyList(repo, envName))
      .toBe('/repos/streetlives/streetlives-api/environments/STAGING_ARTIFACTS'
        + '/deployment-branch-policy');
    expect(paths.branchPolicyDelete(repo, envName, 'feature/x'))
      .toBe('/repos/streetlives/streetlives-api/environments/STAGING_ARTIFACTS'
        + '/deployment-branch-policy/feature%2Fx');
    expect(paths.user('alice')).toBe('/users/alice');
  });

  it('validates reviewer logins syntactically', () => {
    const valid = ['alice', 'luciano', 'a-1', 'A'.repeat(39)];
    valid.forEach(login => expect(REVIEWER_LOGIN_PATTERN.test(login)).toBe(true));
    const invalid = ['bad login', 'x'.repeat(40), '', 'l!ogin', 'alice/bob'];
    invalid.forEach(login => expect(REVIEWER_LOGIN_PATTERN.test(login)).toBe(false));
  });

  it('validates repo shapes', () => {
    expect(REPO_PATTERN.test('streetlives/streetlives-api')).toBe(true);
    expect(REPO_PATTERN.test('x/y')).toBe(true);
    expect(REPO_PATTERN.test('https://github.com/x/y')).toBe(false);
  });

  it('parses --flag value, --flag=value and bare flags', () => {
    const parsed = parseArgs(['--reviewers', 'alice,bob', '--repo=x/y', '--apply']);
    expect(parsed.values.reviewers).toBe('alice,bob');
    expect(parsed.values.repo).toBe('x/y');
    expect(parsed.flags.apply).toBe(true);
  });

  it('parses a reviewer list, dropping blanks but keeping bad names', () => {
    expect(parseReviewersArg('alice, bob,')).toEqual({
      logins: ['alice', 'bob'],
      invalid: [],
      empty: false,
    });
    expect(parseReviewersArg('bad login')).toEqual({
      logins: ['bad login'],
      invalid: ['bad login'],
      empty: false,
    });
    expect(parseReviewersArg(undefined).empty).toBe(true);
    expect(parseReviewersArg(',,').empty).toBe(true);
  });
});

describe('the shared core: the call plan', () => {
  it('plans reads, then idempotent writes, then verification', () => {
    const reads = readCalls({ repo, envName, logins: reviewers });
    const writes = writeCalls({ repo, envName, logins: reviewers });
    const verify = verifyCalls({ repo, envName });

    expect(reads.map(step => step.call.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(reads[0].call.path).toBe(paths.environment(repo, envName));
    expect(reads[1].call.path).toBe('/users/alice');
    expect(reads[2].call.path).toBe('/users/bob');
    expect(reads[3].call.path)
      .toBe(`${paths.branchPolicyList(repo, envName)}?per_page=100`);

    const put = writes[0].call;
    expect(put.method).toBe('PUT');
    expect(put.path).toBe(paths.environment(repo, envName));
    expect(put.body.deployment_branch_policy).toEqual({
      protected_branches: false,
      custom_branch_policies: true,
    });
    expect(put.body.reviewers).toHaveLength(2);
    // No token-like or bypass-shaped field is ever sent.
    expect(JSON.stringify(put.body)).not.toMatch(/can_admins_bypass|prevent_self_review|token/i);
    // With no current state to read, reviewer ids show up as placeholders.
    expect(JSON.stringify(put.body.reviewers)).toContain('numeric id of alice');

    expect(verify.every(step => step.call.method === 'GET')).toBe(true);
  });

  it('plans the staging-new policy add only when the current list lacks it', () => {
    const withExtras = writeCalls({
      repo,
      envName,
      logins: reviewers,
      current: {
        reviewerIds: { alice: 111, bob: 222 },
        branchPolicyNames: ['staging-new', 'feature-x'],
        environment: compliantEnvironment(),
      },
    });
    expect(withExtras.some(step => step.call.method === 'POST'
      && step.call.path === paths.branchPolicyList(repo, envName))).toBe(false);
    expect(withExtras.some(step => step.call.method === 'DELETE'
      && step.call.path.endsWith('/deployment-branch-policy/feature-x'))).toBe(true);

    const without = writeCalls({
      repo,
      envName,
      logins: reviewers,
      current: { reviewerIds: { alice: 111 }, branchPolicyNames: ['master'] },
    });
    expect(without.some(step => step.call.method === 'POST'
      && step.call.body && step.call.body.name === BRANCH_POLICY_NAME)).toBe(true);
    expect(without.some(step => step.call.method === 'DELETE'
      && step.call.path.endsWith('/deployment-branch-policy/master'))).toBe(true);
  });

  it('preserves an existing wait timer and never sends tag patterns', () => {
    const env = Object.assign(compliantEnvironment(), {
      wait_timer: 5,
      tag_protection_patterns: [],
    });
    const [put] = writeCalls({
      repo,
      envName,
      logins: reviewers,
      current: {
        reviewerIds: { alice: 111, bob: 222 },
        branchPolicyNames: ['staging-new'],
        environment: env,
      },
    }).map(step => step.call);

    expect(put.body.wait_timer).toBe(5);
    expect(put.body.tag_protection_patterns).toBeUndefined();
  });

  it('echoes tag patterns it found back unchanged rather than deleting them', () => {
    const env = Object.assign(compliantEnvironment(), { tag_protection_patterns: ['v*'] });
    const [put] = writeCalls({
      repo,
      envName,
      logins: reviewers,
      current: {
        reviewerIds: { alice: 111 },
        branchPolicyNames: ['staging-new'],
        environment: env,
      },
    }).map(step => step.call);

    expect(put.body.tag_protection_patterns).toEqual(['v*']);
  });
});

describe('the gh transport', () => {
  it('builds gh argv with the body on stdin, never in argv', () => {
    const argv = ghArgsFor({
      method: 'PUT',
      path: paths.environment(repo, envName),
      body: { reviewers: [] },
    });
    expect(argv).toEqual(['api', '--include', '--method', 'PUT',
      '/repos/streetlives/streetlives-api/environments/STAGING_ARTIFACTS',
      '--input', '-']);
    expect(argv.join(' ')).not.toContain('reviewers');
  });

  it('splits gh api --include output into status and body', () => {
    const parsed = parseGhInclude('HTTP/2 200\ncontent-type: application/json\n\n{"id":1}\n');
    expect(parsed.status).toBe(200);
    expect(parsed.body).toBe('{"id":1}\n');
    // Windows line endings too.
    const crlf = parseGhInclude('HTTP/2 200\r\ncontent-type: application/json\r\n\r\n{"id":1}\r\n');
    expect(crlf.status).toBe(200);
    expect(crlf.body).toBe('{"id":1}\r\n');
  });

  it('separates 404 (an answer) from other failures, and never throws', () => {
    expect(parseGhResult({ status: 0, stdout: 'HTTP/2 404\n\n{"message":"Not Found"}\n' }))
      .toEqual({ notFound: true });
    expect(parseGhResult({ status: 1, stdout: '', stderr: 'gh: not found' }).error)
      .toMatch(/gh api failed \(unknown HTTP status\)/);
    expect(parseGhResult({ status: 0, stdout: 'HTTP/1.1 500\n\noops' }).error)
      .toMatch(/HTTP 500/);
    expect(parseGhResult({ error: new Error('spawn gh ENOENT') }).error)
      .toMatch(/unavailable: spawn gh ENOENT/);
    expect(parseGhResult(null).error).toBeDefined();
  });

  it('parses a successful gh response into json', () => {
    const result = parseGhResult({
      status: 0,
      stdout: 'HTTP/2 200\n\n{"login":"alice","id":111}\n',
    });
    expect(result.ok).toBe(true);
    expect(result.json.id).toBe(111);
  });

  it('reports gh failure through the injected spawn (no real gh needed)', () => {
    const result = ghFetch({ method: 'GET', path: '/x', body: null }, {
      spawnSyncFn: () => ({ error: new Error('spawn gh ENOENT') }),
    });
    expect(result.error).toMatch(/unavailable: spawn gh ENOENT/);
  });

  it('sends the JSON body on stdin to the injected spawn', () => {
    let seenOptions = null;
    ghFetch({ method: 'PUT', path: '/x', body: { name: 'staging-new' } }, {
      spawnSyncFn: (cmd, args, options) => {
        seenOptions = options;
        return { status: 0, stdout: 'HTTP/2 200\n\n{}\n' };
      },
    });
    expect(seenOptions.input).toBe('{"name":"staging-new"}');
  });

  it('httpsFetch refuses without a token and resolves errors instead of rejecting', async () => {
    const noToken = await httpsFetch({ method: 'GET', path: '/x', body: null }, {
      request: () => Promise.resolve({ status: 200, body: '{}' }),
    });
    expect(noToken.error).toMatch(/no GH_TOKEN\/GITHUB_TOKEN/);

    const failed = await httpsFetch({ method: 'GET', path: '/x', body: null }, {
      token: 't',
      request: () => Promise.reject(new Error('dns is a figment')),
    });
    expect(failed.error).toMatch(/REST request failed: dns is a figment/);

    const notFound = await httpsFetch({ method: 'GET', path: '/x', body: null }, {
      token: 't',
      request: () => Promise.resolve({ status: 404, body: '{}' }),
    });
    expect(notFound.notFound).toBe(true);
  });
});

describe('the apply gate', () => {
  it('passes only with both a token and the confirmation flag', () => {
    expect(checkApplyGate({ env: { GH_TOKEN: 'x' }, confirmed: true }).ok).toBe(true);
    expect(checkApplyGate({ env: { GITHUB_TOKEN: 'x' }, confirmed: true }).ok).toBe(true);
  });

  it('refuses a token without the confirmation flag', () => {
    const gate = checkApplyGate({ env: { GH_TOKEN: 'x' }, confirmed: false });
    expect(gate.ok).toBe(false);
    expect(gate.message).toContain('--yes-i-will-configure-github');
  });

  it('refuses the confirmation flag without a token', () => {
    const gate = checkApplyGate({ env: {}, confirmed: true });
    expect(gate.ok).toBe(false);
    expect(gate.message).toContain('GH_TOKEN/GITHUB_TOKEN');
  });

  it('refuses empty-string tokens', () => {
    const gate = checkApplyGate({ env: { GH_TOKEN: '', GITHUB_TOKEN: '' }, confirmed: true });
    expect(gate.ok).toBe(false);
  });
});

describe('the apply flow (injected gh, no subprocess)', () => {
  // A gh fake built from a map of canned responses, recording every call.
  const ghFake = (responses, calls) => (call) => {
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    if (Object.prototype.hasOwnProperty.call(responses, key)) {
      return responses[key];
    }
    return { error: `no canned response for ${key}` };
  };

  it('converges a compliant environment with a single idempotent PUT', () => {
    const calls = [];
    const responses = {
      [`GET ${paths.environment(repo, envName)}`]: {
        ok: true, status: 200, json: compliantEnvironment(),
      },
      'GET /users/alice': { ok: true, status: 200, json: { login: 'alice', id: 111 } },
      'GET /users/bob': { ok: true, status: 200, json: { login: 'bob', id: 222 } },
      [`GET ${paths.branchPolicyList(repo, envName)}?per_page=100`]: {
        ok: true, status: 200, json: [{ name: 'staging-new', id: 9 }],
      },
      [`PUT ${paths.environment(repo, envName)}`]: { ok: true, status: 200, json: {} },
    };
    const result = applyConfiguration(
      { repo, envName, logins: reviewers },
      { ghFetchImpl: ghFake(responses, calls) },
    );

    expect(result.exitCode).toBe(0);
    const methods = calls.map(call => call.method);
    expect(methods).toEqual(['GET', 'GET', 'GET', 'GET', 'PUT', 'GET']);
    // Idempotence: staging-new already listed, so no POST; no extras, so no DELETE.
    expect(methods).not.toContain('POST');
    expect(methods).not.toContain('DELETE');
    // The PUT carries the resolved numeric ids.
    const put = calls.find(call => call.method === 'PUT');
    expect(put.body.reviewers).toEqual([
      { type: 'User', id: 111 },
      { type: 'User', id: 222 },
    ]);
    // Read-only except the one PUT.
    expect(calls.filter(call => call.method !== 'GET' && call.method !== 'PUT')).toEqual([]);
  });

  it('adds staging-new and removes extras when the policy list has drifted', () => {
    const calls = [];
    const responses = {
      [`GET ${paths.environment(repo, envName)}`]: {
        ok: true, status: 200, json: compliantEnvironment(),
      },
      'GET /users/alice': { ok: true, status: 200, json: { login: 'alice', id: 111 } },
      [`GET ${paths.branchPolicyList(repo, envName)}?per_page=100`]: {
        ok: true, status: 200, json: [{ name: 'master', id: 8 }, { name: '*', id: 10 }],
      },
      [`PUT ${paths.environment(repo, envName)}`]: { ok: true, status: 200, json: {} },
      [`POST ${paths.branchPolicyList(repo, envName)}`]: { ok: true, status: 200, json: {} },
      [`DELETE ${paths.branchPolicyList(repo, envName)}/master`]: {
        ok: true, status: 200, json: {},
      },
      [`DELETE ${paths.branchPolicyList(repo, envName)}/*`]: { ok: true, status: 200, json: {} },
    };
    const result = applyConfiguration(
      { repo, envName, logins: ['alice'] },
      { ghFetchImpl: ghFake(responses, calls) },
    );

    expect(result.exitCode).toBe(0);
    expect(calls.filter(call => call.method === 'POST')
      .every(call => call.body.name === 'staging-new')).toBe(true);
    const deletes = calls.filter(call => call.method === 'DELETE').map(call => call.path);
    expect(deletes).toEqual([
      `${paths.branchPolicyList(repo, envName)}/master`,
      `${paths.branchPolicyList(repo, envName)}/*`,
    ]);
  });

  it('refuses to apply when a reviewer cannot be resolved, before any write', () => {
    const calls = [];
    const responses = {
      [`GET ${paths.environment(repo, envName)}`]: {
        ok: true, status: 200, json: compliantEnvironment(),
      },
      'GET /users/nobody-here': { notFound: true },
    };
    const result = applyConfiguration(
      { repo, envName, logins: ['nobody-here'] },
      { ghFetchImpl: ghFake(responses, calls) },
    );

    expect(result.exitCode).toBe(1);
    expect(result.log.join('\n'))
      .toMatch(/Refusing to apply with unresolved reviewer\(s\): nobody-here/);
    expect(calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it('creates the environment when it does not exist yet', () => {
    const calls = [];
    // The verify GET repeats the environment path, so the fake answers it
    // statefully: 404 the first time, the created environment the second.
    let environmentGets = 0;
    const responses = {
      'GET /users/alice': { ok: true, status: 200, json: { login: 'alice', id: 111 } },
      [`PUT ${paths.environment(repo, envName)}`]: { ok: true, status: 200, json: {} },
      [`POST ${paths.branchPolicyList(repo, envName)}`]: { ok: true, status: 200, json: {} },
      [`GET ${paths.branchPolicyList(repo, envName)}?per_page=100`]: { notFound: true },
    };
    const ghFakeStateful = (call) => {
      calls.push(call);
      if (call.path === paths.environment(repo, envName)) {
        environmentGets += 1;
        return environmentGets === 1
          ? { notFound: true }
          : { ok: true, status: 200, json: compliantEnvironment() };
      }
      const key = `${call.method} ${call.path}`;
      if (Object.prototype.hasOwnProperty.call(responses, key)) return responses[key];
      return { error: `no canned response for ${key}` };
    };
    const result = applyConfiguration(
      { repo, envName, logins: ['alice'] },
      { ghFetchImpl: ghFakeStateful },
    );

    expect(result.exitCode).toBe(0);
    expect(result.log.join('\n')).toContain('The environment does not exist yet');
    expect(calls.some(call => call.method === 'PUT')).toBe(true);
  });

  it('fails when the environment cannot be read at all', () => {
    const calls = [];
    const result = applyConfiguration(
      { repo, envName, logins: ['alice'] },
      {
        ghFetchImpl: ghFake({
          [`GET ${paths.environment(repo, envName)}`]: {
            error: 'gh is unavailable: ENOENT',
          },
        }, calls),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(result.log.join('\n')).toMatch(/Could not read the current environment/);
    expect(calls.length).toBe(1);
  });

  it('hands back a log the CLI prints, and the checklist helper matches', () => {
    let environmentGets = 0;
    const result = applyConfiguration(
      { repo, envName, logins: ['alice'] },
      {
        ghFetchImpl: (call) => {
          if (call.path === paths.environment(repo, envName)) {
            environmentGets += 1;
            return environmentGets === 1
              ? { notFound: true }
              : { ok: true, status: 200, json: {} };
          }
          if (call.path === '/users/alice') {
            return { ok: true, status: 200, json: { login: 'alice', id: 111 } };
          }
          return { notFound: true };
        },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.log.join('\n')).toContain('Applied.');
    expect(verificationChecklist({ repo, envName, reviewers: ['alice'] }))
      .toContain('Post-apply verification checklist:');
  });
});

describe('evaluateEnvironment', () => {
  it('returns compliant findings for a protected fixture', () => {
    const findings = evaluateEnvironment(compliantEnvironment(), {
      requiredReviewers: reviewers,
      envName,
      branchPolicy: [{ name: 'staging-new', id: 9 }],
    });
    expect(findingsHaveViolations(findings)).toBe(false);
    expect(findings.some(f => f.level === 'ok' && /alice, bob/.test(f.message))).toBe(true);
    expect(findings.some(f => f.level === 'ok' && /exactly staging-new/.test(f.message))).toBe(true);
  });

  it('warns when no reviewers are configured at all (not a violation)', () => {
    const env = compliantEnvironment();
    env.protection_rules = [];
    const findings = evaluateEnvironment(env, { requiredReviewers: reviewers, envName });
    expect(findings.some(f => f.level === 'warning' && /No reviewers/.test(f.message)))
      .toBe(true);
    expect(findingsHaveViolations(findings)).toBe(false);
  });

  it('reports missing required reviewers as a violation', () => {
    const env = compliantEnvironment();
    env.protection_rules[0].reviewers = env.protection_rules[0].reviewers.slice(0, 1);
    const findings = evaluateEnvironment(env, { requiredReviewers: reviewers, envName });
    expect(findings.some(f => f.level === 'violation'
      && /missing from STAGING_ARTIFACTS: bob/.test(f.message))).toBe(true);
  });

  it('reports extra reviewers as a warning', () => {
    const env = compliantEnvironment();
    env.protection_rules[0].reviewers.push({
      type: 'User',
      reviewer: { login: 'carol', id: 333 },
    });
    const findings = evaluateEnvironment(env, { requiredReviewers: reviewers, envName });
    expect(findings.some(f => f.level === 'warning'
      && /beyond the required set: carol/.test(f.message))).toBe(true);
    expect(findingsHaveViolations(findings)).toBe(false);
  });

  it('reports a wildcard branch policy as a violation', () => {
    const findings = evaluateEnvironment(compliantEnvironment(), {
      requiredReviewers: reviewers,
      envName,
      branchPolicy: [{ name: '*', id: 9 }],
    });
    expect(findings.some(f => f.level === 'violation'
      && /must be exactly \["staging-new"\], found \["\*"\]/.test(f.message))).toBe(true);
  });

  it('reports all-branch modes as violations even without a policy list', () => {
    const customOff = compliantEnvironment();
    customOff.deployment_branch_policy = {
      protected_branches: false,
      custom_branch_policies: false,
    };
    expect(findingsHaveViolations(evaluateEnvironment(customOff, {
      requiredReviewers: reviewers,
    }))).toBe(true);

    const protectedBranches = compliantEnvironment();
    protectedBranches.deployment_branch_policy = { protected_branches: true };
    expect(findingsHaveViolations(evaluateEnvironment(protectedBranches, {
      requiredReviewers: reviewers,
    }))).toBe(true);

    const none = compliantEnvironment();
    delete none.deployment_branch_policy;
    expect(findingsHaveViolations(evaluateEnvironment(none, {
      requiredReviewers: reviewers,
    }))).toBe(true);
  });

  it('warns when the policy list itself could not be read', () => {
    const findings = evaluateEnvironment(compliantEnvironment(), {
      requiredReviewers: reviewers,
      envName,
      branchPolicy: undefined,
    });
    expect(findings.some(f => f.level === 'warning' && /could not be read/.test(f.message)))
      .toBe(true);
  });

  it('reports tag protection patterns as a violation', () => {
    const env = compliantEnvironment();
    env.tag_protection_patterns = ['v*'];
    const findings = evaluateEnvironment(env, { requiredReviewers: reviewers, envName });
    expect(findings.some(f => f.level === 'violation'
      && /tag protection patterns/i.test(f.message))).toBe(true);
  });

  it('reports a missing or malformed environment as a violation', () => {
    expect(findingsHaveViolations(evaluateEnvironment(null, {
      requiredReviewers: reviewers,
    }))).toBe(true);
    expect(findingsHaveViolations(evaluateEnvironment([1], {
      requiredReviewers: reviewers,
    }))).toBe(true);
  });
});

describe('evaluateWorkflowReference', () => {
  const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');

  it('accepts the workflow as it exists in the tree', () => {
    const finding = evaluateWorkflowReference(raw, envName, DEFAULT_WORKFLOW_PATH);
    expect(finding.level).toBe('ok');
  });

  it('flags a workflow with no environment reference at all', () => {
    const finding = evaluateWorkflowReference(
      'jobs:\n  publish:\n    runs-on: ubuntu-latest\n',
      envName,
      'fixture.yml',
    );
    expect(finding.level).toBe('violation');
    expect(finding.message).toContain('does not declare environment: STAGING_ARTIFACTS');
  });

  it('flags a workflow that targets a different environment', () => {
    const finding = evaluateWorkflowReference(
      'jobs:\n  publish:\n    environment: PRODUCTION\n',
      envName,
      'fixture.yml',
    );
    expect(finding.level).toBe('violation');
  });

  it('accepts quoted environment names', () => {
    const finding = evaluateWorkflowReference(
      `jobs:\n  publish:\n    environment: "${envName}"\n`,
      envName,
      'fixture.yml',
    );
    expect(finding.level).toBe('ok');
  });

  it('does not match the environment name buried in other YAML values', () => {
    const finding = evaluateWorkflowReference(
      `jobs:\n  publish:\n    env:\n      ENVIRONMENT_NAME: ${envName}\n`,
      envName,
      'fixture.yml',
    );
    expect(finding.level).toBe('violation');
  });

  it('flags an unreadable workflow', () => {
    const finding = evaluateWorkflowReference(null, envName, 'missing.yml');
    expect(finding.level).toBe('violation');
  });
});

describe('the configure CLI (subprocess, network-free modes only)', () => {
  it('dry-run prints the exact intended REST calls, makes zero network calls, and exits 0', () => {
    // A repo that cannot exist; the dry run makes no calls regardless.
    const result = spawnNode(CONFIGURE, ['--reviewers', 'alice,bob', '--repo', 'x/y']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('DRY RUN');
    expect(result.stdout).toContain('GET /repos/x/y/environments/STAGING_ARTIFACTS');
    expect(result.stdout).toContain('GET /users/alice');
    expect(result.stdout).toContain('GET /users/bob');
    expect(result.stdout).toContain('PUT /repos/x/y/environments/STAGING_ARTIFACTS');
    expect(result.stdout)
      .toContain('POST /repos/x/y/environments/STAGING_ARTIFACTS/deployment-branch-policy');
    expect(result.stdout).toContain('"name": "staging-new"');
    expect(result.stdout).toContain('Post-apply verification checklist:');
    expect(result.stdout).toContain('node scripts/check-staging-artifacts-env.mjs');
    // No token ever appears, and no bypass fields are ever planned.
    expect(result.stdout).not.toMatch(/can_admins_bypass|prevent_self_review/);
    expect(result.stdout).not.toMatch(/Bearer |ghp_|gho_/);
  });

  it('the dry run makes no network calls: no token is read and none is needed', () => {
    // With a token in the environment, the dry run still must not use it.
    const result = spawnNode(CONFIGURE, ['--reviewers', 'alice'], {
      env: Object.assign({}, process.env, { GH_TOKEN: 'ghp_definitely-not-used' }),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('DRY RUN');
    expect(result.stdout + result.stderr).not.toContain('ghp_definitely-not-used');
  });

  it('fails fast when --reviewers is missing in dry-run mode', () => {
    const result = spawnNode(CONFIGURE, []);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--reviewers is required/);
  });

  it('fails fast when --reviewers is empty', () => {
    const result = spawnNode(CONFIGURE, ['--reviewers', ',,']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/at least one GitHub login/);
  });

  it('fails fast when --reviewers is syntactically invalid', () => {
    const result = spawnNode(CONFIGURE, ['--reviewers', 'bad login']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/invalid GitHub login\(s\)/);
  });

  it('refuses --apply without a token, before fetching anything', () => {
    const result = spawnNode(CONFIGURE, [
      '--reviewers', 'alice', '--apply', `--${CONFIRM_FLAG}`,
    ], {
      env: Object.assign({}, process.env, { GH_TOKEN: '', GITHUB_TOKEN: '' }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/GH_TOKEN\/GITHUB_TOKEN/);
    expect(result.stdout).not.toContain('Applying');
  });

  it('refuses --apply without the confirmation flag even with a token', () => {
    const result = spawnNode(CONFIGURE, ['--reviewers', 'alice', '--apply'], {
      env: Object.assign({}, process.env, { GH_TOKEN: 'ghp_not-a-real-token' }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(new RegExp(`--${CONFIRM_FLAG}`));
    expect(result.stdout).not.toContain('Applying');
  });

  it('refuses --apply with the flag but no token', () => {
    const result = spawnNode(CONFIGURE, [
      '--reviewers', 'alice', '--apply', `--${CONFIRM_FLAG}`,
    ], {
      env: Object.assign({}, process.env, { GH_TOKEN: '' }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/GH_TOKEN\/GITHUB_TOKEN/);
  });
});

describe('the check CLI (subprocess, offline and fixture modes only)', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'street29-check-'));
  const writeFixture = (dir, name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('in --offline mode: ok exit, local workflow check, warning about skipped live checks', () => {
    // cwd: the repo root, so the default workflow path resolves.
    const result = spawnNode(CHECK, ['--offline'], { cwd: ROOT });
    expect(result.status).toBe(0);
    const okLine = /\[ok\] \.github\/workflows\/publish-staging-artifact\.yml/;
    expect(result.stdout).toMatch(okLine);
    expect(result.stdout).toMatch(/\[warning\] Offline mode/);
    expect(result.stdout).toContain('No violations found');
  });

  it('in --offline mode with a bad --repo: usage error', () => {
    const result = spawnNode(CHECK, ['--offline', '--repo', 'not-a-repo'], { cwd: ROOT });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--repo must look like owner\/repo/);
  });

  it('with --fixture: compliant fixture exits 0, zero network calls', () => {
    const dir = tmp();
    const fixture = writeFixture(dir, 'compliant.json', JSON.stringify({
      environment: compliantEnvironment(),
      branchPolicy: [{ name: 'staging-new', id: 9 }],
    }));
    const result = spawnNode(CHECK, [
      '--fixture', fixture, '--reviewers', 'alice,bob', '--repo', 'x/y',
    ], { cwd: ROOT });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\[ok\]/);
    expect(result.stdout).toContain('No violations found');
  });

  it('with --fixture: missing reviewers exit 1', () => {
    const dir = tmp();
    const env = compliantEnvironment();
    env.protection_rules[0].reviewers = env.protection_rules[0].reviewers.slice(0, 1);
    const fixture = writeFixture(dir, 'missing.json', JSON.stringify({
      environment: env,
      branchPolicy: [{ name: 'staging-new', id: 9 }],
    }));
    const result = spawnNode(CHECK, [
      '--fixture', fixture, '--reviewers', 'alice,bob',
    ], { cwd: ROOT });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/\[violation\].*missing from STAGING_ARTIFACTS: bob/);
  });

  it('with --fixture: no reviewers at all is a warning, exit 0', () => {
    const dir = tmp();
    const env = compliantEnvironment();
    env.protection_rules = [];
    const fixture = writeFixture(dir, 'empty.json', JSON.stringify({
      environment: env,
      branchPolicy: [{ name: 'staging-new', id: 9 }],
    }));
    const result = spawnNode(CHECK, ['--fixture', fixture], { cwd: ROOT });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\[warning\].*No reviewers/);
  });

  it('with --fixture: a wildcard policy exits 1', () => {
    const dir = tmp();
    const fixture = writeFixture(dir, 'wildcard.json', JSON.stringify({
      environment: compliantEnvironment(),
      branchPolicy: [{ name: '*' }],
    }));
    const result = spawnNode(CHECK, ['--fixture', fixture], { cwd: ROOT });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/must be exactly \["staging-new"\], found \["\*"\]/);
  });

  it('with --fixture: tag protection patterns exit 1', () => {
    const dir = tmp();
    const env = compliantEnvironment();
    env.tag_protection_patterns = ['v*'];
    const fixture = writeFixture(dir, 'tags.json', JSON.stringify({ environment: env }));
    const result = spawnNode(CHECK, ['--fixture', fixture], { cwd: ROOT });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/\[violation\].*tag protection patterns/i);
  });

  it('with --fixture: an unparseable fixture is a usage error', () => {
    const dir = tmp();
    const fixture = writeFixture(dir, 'bad.json', 'not json');
    const result = spawnNode(CHECK, ['--fixture', fixture], { cwd: ROOT });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--fixture is not valid JSON/);
  });

  it('exits 1 when the workflow no longer declares the environment', () => {
    const dir = tmp();
    const noEnvWorkflow = writeFixture(
      dir,
      'no-env.yml',
      'jobs:\n  publish:\n    runs-on: ubuntu-latest\n',
    );
    const fixture = writeFixture(dir, 'compliant.json', JSON.stringify({
      environment: compliantEnvironment(),
      branchPolicy: [{ name: 'staging-new', id: 9 }],
    }));
    const result = spawnNode(CHECK, [
      '--fixture', fixture, '--workflow-path', noEnvWorkflow,
    ], { cwd: ROOT });

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/does not declare environment: STAGING_ARTIFACTS/);
  });

  it('degrades to a warning, not a failure, when the network is unavailable', () => {
    // Live mode with no gh on PATH and no token: the checker warns and still
    // exits 0 (the CI contract: missing tooling never breaks a publish run).
    const emptyPath = tmp();
    const result = spawnNode(CHECK, ['--reviewers', 'alice'], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        PATH: emptyPath,
        GH_TOKEN: '',
        GITHUB_TOKEN: '',
      }),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\[warning\]/);
  });
});

describe('the OIDC subject match', () => {
  it("keeps the publish workflow's environment name and the tooling target identical", () => {
    // The publisher role trusts the immutable subject
    // repo:streetlives@16725430/streetlives-api@119272562:environment:STAGING_ARTIFACTS.
    // If the workflow's environment: ever drifts from what these scripts
    // configure and check, the role stops being assumable - or worse, a
    // differently-named environment gets configured and protects nothing.
    const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    expect(raw).toMatch(new RegExp(`^\\s*environment:\\s*'?${envName}'?\\s*$`, 'm'));
    expect(evaluateWorkflowReference(raw, envName, DEFAULT_WORKFLOW_PATH).level).toBe('ok');

    const plan = writeCalls({ repo, envName, logins: ['alice'] });
    expect(plan[0].call.path).toBe(`/repos/${repo}/environments/${envName}`);
  });
});
