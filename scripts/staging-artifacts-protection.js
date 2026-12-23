// STREET-29: the shared, dependency-free core of the STAGING_ARTIFACTS
// environment protection tooling.
//
// Everything here is pure or explicitly injected: this module performs no
// file, network or process access of its own. The unit tests exercise the
// REST payloads, the gh transport parsing, the compliance findings and the
// whole apply flow against fakes, without ever spawning a real `gh`. The
// CLI wrappers (scripts/configure-staging-artifacts-env.mjs and
// scripts/check-staging-artifacts-env.mjs) wire the real implementations in.
//
// The GitHub environments API this models:
//   GET    /repos/{owner}/{repo}/environments/{name}              read state
//   PUT    /repos/{owner}/{repo}/environments/{name}              create/update
//   GET    /users/{login}                                         login -> id
//   GET    /repos/{o}/{r}/environments/{name}/deployment-branch-policy
//   POST   /repos/{o}/{r}/environments/{name}/deployment-branch-policy
//   DELETE /repos/{o}/{r}/environments/{name}/deployment-branch-policy/{p}
//
// The configure flow manages exactly three things: the environment's
// existence, its required reviewers, and a staging-new-only deployment branch
// policy. Unmanaged settings it finds (a wait timer, tag protection
// patterns) are echoed back verbatim, so an update never removes a setting
// it does not manage; and nothing that would configure an admin or
// self-approval bypass is ever sent.

const ENVIRONMENT_NAME = 'STAGING_ARTIFACTS';
const BRANCH_POLICY_NAME = 'staging-new';
const DEFAULT_REPO = 'streetlives/streetlives-api';
const DEFAULT_WORKFLOW_PATH = '.github/workflows/publish-staging-artifact.yml';
const REVIEWER_LOGIN_PATTERN = /^[a-zA-Z0-9-]{1,39}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TOKEN_ENV_VARS = ['GH_TOKEN', 'GITHUB_TOKEN'];
const CONFIRM_FLAG = 'yes-i-will-configure-github';

const paths = {
  environment: (repo, envName) => `/repos/${repo}/environments/${envName}`,
  branchPolicyList: (repo, envName) => (
    `/repos/${repo}/environments/${envName}/deployment-branch-policy`
  ),
  branchPolicyDelete: (repo, envName, pattern) => (
    `/repos/${repo}/environments/${envName}`
    + `/deployment-branch-policy/${encodeURIComponent(pattern)}`
  ),
  user: login => `/users/${login}`,
};

// The environments API identifies reviewers by numeric user id, so a login
// has to be resolved first. Dry runs have no id to resolve, so the planned
// body shows this placeholder instead of inventing one.
const idPlaceholderFor = login => (
  `<numeric id of ${login}, resolved by GET ${paths.user(login)}>`
);

/** Parses --flag value and --flag=value forms into { flags, values, positional }. */
const parseArgs = (argv) => {
  const parsed = { flags: {}, values: {}, positional: [] };
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg.indexOf('--') !== 0) {
      parsed.positional.push(arg);
    } else {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const next = argv[i + 1];
      if (eq !== -1) {
        parsed.values[name] = arg.slice(eq + 1);
      } else if (next !== undefined && next.indexOf('--') !== 0) {
        parsed.values[name] = next;
        i += 1;
      } else {
        parsed.flags[name] = true;
      }
    }
    i += 1;
  }
  return parsed;
};

/** Splits a --reviewers value into { logins, invalid, empty }. */
const parseReviewersArg = (value) => {
  if (typeof value !== 'string') return { logins: [], invalid: [], empty: true };
  const logins = value.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0);
  const invalid = logins.filter(login => !REVIEWER_LOGIN_PATTERN.test(login));
  return { logins, invalid, empty: logins.length === 0 };
};

/**
 * The settings this script does NOT manage, read off the current environment
 * so they can be echoed back unchanged in the PUT. An omitted key is left
 * alone; an echoed key cannot be cleared by accident.
 */
const preservedFields = (environment) => {
  const preserved = {};
  if (!environment || typeof environment !== 'object') return preserved;
  const rules = Array.isArray(environment.protection_rules)
    ? environment.protection_rules : [];
  const waitRule = rules.find(rule => rule && rule.type === 'wait_timer');
  if (waitRule && typeof waitRule.wait_timer === 'number' && waitRule.wait_timer > 0) {
    preserved.wait_timer = waitRule.wait_timer;
  } else if (typeof environment.wait_timer === 'number' && environment.wait_timer > 0) {
    preserved.wait_timer = environment.wait_timer;
  }
  if (Array.isArray(environment.tag_protection_patterns)
    && environment.tag_protection_patterns.length > 0) {
    preserved.tag_protection_patterns = environment.tag_protection_patterns;
  }
  return preserved;
};

/** The read-only calls both modes agree on: state, reviewer ids, policies. */
const readCalls = ({ repo, envName, logins }) => [
  {
    purpose: 'Read the current environment. HTTP 404 means it does not exist yet.',
    call: { method: 'GET', path: paths.environment(repo, envName), body: null },
  },
].concat(
  logins.map(login => ({
    purpose: `Resolve reviewer ${login} to the numeric user id the API requires.`,
    call: { method: 'GET', path: paths.user(login), body: null },
  })),
  [{
    purpose: 'List the current deployment branch policies.',
    call: {
      method: 'GET',
      path: `${paths.branchPolicyList(repo, envName)}?per_page=100`,
      body: null,
    },
  }],
);

/**
 * The mutating calls, derived from the state the read phase found. With no
 * `current` (a dry run) the reviewer ids are placeholders and the branch
 * policy steps show as conditionals; with a real `current` they are the
 * exact calls that converge the environment on staging-new-only.
 */
const writeCalls = ({
  repo, envName, logins, current,
}) => {
  const environment = current && current.environment ? current.environment : null;
  const ids = current && current.reviewerIds ? current.reviewerIds : {};
  const reviewers = logins.map(login => ({
    type: 'User',
    id: Object.prototype.hasOwnProperty.call(ids, login) ? ids[login] : idPlaceholderFor(login),
  }));
  // Never add can_admins_bypass / prevent_self_review here: this script does
  // not configure approval bypasses in either direction.
  const body = Object.assign(
    {
      reviewers,
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    },
    preservedFields(environment),
  );
  const calls = [{
    purpose: 'Create or update the environment with exactly the required reviewers,'
      + ' in custom branch policy mode.',
    call: { method: 'PUT', path: paths.environment(repo, envName), body },
  }];

  const existing = current && Array.isArray(current.branchPolicyNames)
    ? current.branchPolicyNames : null;
  if (!existing || existing.indexOf(BRANCH_POLICY_NAME) === -1) {
    calls.push({
      purpose: 'Add the staging-new branch policy (apply mode runs this only when the'
        + ' listed policies do not already include it).',
      call: {
        method: 'POST',
        path: paths.branchPolicyList(repo, envName),
        body: { name: BRANCH_POLICY_NAME },
      },
    });
  }
  if (existing) {
    existing.filter(name => name !== BRANCH_POLICY_NAME).forEach((pattern) => {
      calls.push({
        purpose: `Remove the extra branch policy "${pattern}" so the policy is staging-new-only.`,
        call: {
          method: 'DELETE',
          path: paths.branchPolicyDelete(repo, envName, pattern),
          body: null,
        },
      });
    });
  } else {
    calls.push({
      purpose: 'Remove every listed branch policy other than staging-new, once per'
        + ' policy the list above finds.',
      call: {
        method: 'DELETE',
        path: `${paths.branchPolicyList(repo, envName)}/<existing-pattern>`,
        body: null,
      },
    });
  }
  return calls;
};

/** The read-only calls that re-read the applied state for verification. */
const verifyCalls = ({ repo, envName }) => [
  {
    purpose: 'Re-read the environment and verify the applied state complies.',
    call: { method: 'GET', path: paths.environment(repo, envName), body: null },
  },
  {
    purpose: 'Re-read the branch policy list for the same verification.',
    call: {
      method: 'GET',
      path: `${paths.branchPolicyList(repo, envName)}?per_page=100`,
      body: null,
    },
  },
];

/** Raw reviewer entries off an environment JSON, wherever GitHub nests them. */
const reviewerEntriesOf = (envJson) => {
  if (!envJson || typeof envJson !== 'object') return [];
  if (Array.isArray(envJson.reviewers)) return envJson.reviewers;
  if (!Array.isArray(envJson.protection_rules)) return [];
  return envJson.protection_rules
    .filter(rule => rule && rule.type === 'required_reviewers')
    .reduce((all, rule) => all.concat(Array.isArray(rule.reviewers) ? rule.reviewers : []), []);
};

/** The logins of those entries; numeric-only entries resolve to nothing. */
const reviewerLoginsOf = (envJson) => {
  const logins = [];
  reviewerEntriesOf(envJson).forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    if (entry.reviewer && typeof entry.reviewer === 'object'
      && typeof entry.reviewer.login === 'string') {
      logins.push(entry.reviewer.login);
    } else if (typeof entry.login === 'string') {
      logins.push(entry.login);
    } else if (entry.type === 'User' && typeof entry.id === 'string') {
      logins.push(entry.id);
    }
  });
  return logins;
};

const reviewerFindings = (envJson, requiredReviewers, envName) => {
  const findings = [];
  const entries = reviewerEntriesOf(envJson);
  const logins = reviewerLoginsOf(envJson);

  if (entries.length === 0) {
    findings.push({
      level: 'warning',
      message: `No reviewers are configured on ${envName}: any deployment can approve itself.`,
    });
    return findings;
  }

  const missing = requiredReviewers.filter(login => logins.indexOf(login) === -1);
  if (requiredReviewers.length > 0 && missing.length > 0) {
    findings.push({
      level: 'violation',
      message: `Required reviewer(s) missing from ${envName}: ${missing.join(', ')}.`,
    });
  } else if (requiredReviewers.length > 0) {
    findings.push({
      level: 'ok',
      message: `Every required reviewer is configured on ${envName}:`
        + ` ${requiredReviewers.join(', ')}.`,
    });
  } else {
    findings.push({
      level: 'ok',
      message: `${entries.length} reviewer(s) configured on ${envName}.`,
    });
  }

  if (requiredReviewers.length > 0) {
    const extra = logins.filter(login => requiredReviewers.indexOf(login) === -1);
    if (extra.length > 0) {
      findings.push({
        level: 'warning',
        message: `Additional reviewer(s) on ${envName} beyond the required set:`
          + ` ${extra.join(', ')}.`,
      });
    }
  }
  if (entries.length > logins.length) {
    findings.push({
      level: 'warning',
      message: `${entries.length - logins.length} reviewer entries on ${envName}`
        + ' could not be resolved to a login.',
    });
  }
  return findings;
};

// A custom policy listing no names means "all branches", and a name of "*"
// is "all branches" written out; both make the staging-new-only restriction
// a no-op, so both are violations. So is "follow protected branches", which
// is a different policy than exactly-staging-new.
const branchPolicyFindings = (envJson, branchPolicy, envName) => {
  const flags = envJson.deployment_branch_policy;
  if (!flags || typeof flags !== 'object') {
    return [{
      level: 'violation',
      message: `No deployment branch policy on ${envName}: every branch can deploy.`,
    }];
  }
  if (flags.protected_branches === true) {
    return [{
      level: 'violation',
      message: `Deployment branch policy on ${envName} follows all protected branches,`
        + ' not exactly staging-new.',
    }];
  }
  if (flags.custom_branch_policies !== true) {
    return [{
      level: 'violation',
      message: `Deployment branch policy on ${envName} allows all branches`
        + ' (custom policies are off).',
    }];
  }
  if (!Array.isArray(branchPolicy)) {
    return [{
      level: 'warning',
      message: `Custom branch policy mode is on for ${envName}, but the exact policy`
        + ' names could not be read to be verified.',
    }];
  }
  const toName = entry => (typeof entry === 'string' ? entry : entry && entry.name);
  const names = branchPolicy.map(toName);
  if (names.length === 1 && names[0] === BRANCH_POLICY_NAME) {
    return [{
      level: 'ok',
      message: `Deployment branch policy on ${envName} is exactly staging-new.`,
    }];
  }
  return [{
    level: 'violation',
    message: `Deployment branch policy on ${envName} must be exactly ["${BRANCH_POLICY_NAME}"],`
      + ` found ${JSON.stringify(names)}.`,
  }];
};

const tagFindings = (envJson, envName) => {
  const patterns = Array.isArray(envJson.tag_protection_patterns)
    ? envJson.tag_protection_patterns : [];
  if (patterns.length > 0) {
    return [{
      level: 'violation',
      message: `Tag protection patterns are configured on ${envName}: ${patterns.join(', ')}.`,
    }];
  }
  return [{ level: 'ok', message: `No tag protection patterns on ${envName}.` }];
};

/**
 * Compliance findings for one environment, as GitHub returns it from
 * GET /repos/{owner}/{repo}/environments/{name}. `envJson` may be null (the
 * environment could not be read or does not exist); `branchPolicy` is the
 * array the deployment-branch-policy list endpoint returns, when it could
 * be read. Findings are { level: 'ok' | 'warning' | 'violation', message }.
 */
const evaluateEnvironment = (envJson, opts) => {
  const options = opts && typeof opts === 'object' ? opts : {};
  const requiredReviewers = Array.isArray(options.requiredReviewers)
    ? options.requiredReviewers : [];
  const envName = typeof options.envName === 'string' && options.envName
    ? options.envName : ENVIRONMENT_NAME;
  const { branchPolicy } = options;

  if (!envJson || typeof envJson !== 'object' || Array.isArray(envJson)) {
    return [{
      level: 'violation',
      message: `The ${envName} environment could not be read (missing or malformed).`,
    }];
  }

  return [].concat(
    reviewerFindings(envJson, requiredReviewers, envName),
    branchPolicyFindings(envJson, branchPolicy, envName),
    tagFindings(envJson, envName),
  );
};

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A publish job that does not declare `environment: STAGING_ARTIFACTS` runs
 * with no reviewers at all, which is precisely what STREET-29 exists to
 * prevent - so the reference going missing is a violation, not a style nit.
 */
const evaluateWorkflowReference = (rawWorkflow, envName, workflowPath) => {
  const where = workflowPath || DEFAULT_WORKFLOW_PATH;
  if (typeof rawWorkflow !== 'string' || rawWorkflow.length === 0) {
    return { level: 'violation', message: `${where} could not be read.` };
  }
  const pattern = new RegExp(
    `^\\s*environment:\\s*["']?${escapeRegExp(envName)}["']?\\s*(#.*)?$`,
    'm',
  );
  if (pattern.test(rawWorkflow)) {
    return { level: 'ok', message: `${where} targets the ${envName} environment.` };
  }
  return {
    level: 'violation',
    message: `${where} does not declare environment: ${envName};`
      + ' the publish job would run unprotected.',
  };
};

const findingsHaveViolations = findings => findings.some(finding => finding.level === 'violation');

/**
 * The argv for one call through `gh api`. Bodies travel on stdin via
 * --input -, so nothing but paths ever appears in an argv (and a token
 * never appears anywhere but gh's own environment). --include makes gh
 * print the HTTP status line, which is how a 404 is told apart from a
 * transport failure.
 */
const ghArgsFor = call => ['api', '--include', '--method', call.method, call.path]
  .concat(call.body === null || call.body === undefined ? [] : ['--input', '-']);

/** Splits `gh api --include` output into the HTTP status and the JSON body. */
const parseGhInclude = (stdout) => {
  const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/.exec(stdout || '');
  let body = stdout || '';
  const separators = ['\r\n\r\n', '\n\n'];
  for (let i = 0; i < separators.length; i += 1) {
    const at = stdout ? stdout.indexOf(separators[i]) : -1;
    if (at !== -1) {
      body = stdout.slice(at + separators[i].length);
      break;
    }
  }
  return { status: statusMatch ? parseInt(statusMatch[1], 10) : null, body };
};

/**
 * Turns one spawnSync('gh', ...) result into { ok, status, json },
 * { notFound: true } or { error }. 404 is separated from other failures
 * because "the environment does not exist" is an answer, not an error.
 */
const parseGhResult = (result) => {
  if (!result) return { error: 'gh produced no result.' };
  if (result.error) return { error: `gh is unavailable: ${result.error.message}` };

  const parsed = parseGhInclude(result.stdout);
  const { body } = parsed;
  const { status: reported } = parsed;
  let status = reported;
  if (status === null && result.status === 0) {
    status = 200;
  }
  if (status === null) {
    const fromStderr = /HTTP (\d{3})/.exec(result.stderr || '');
    status = fromStderr ? parseInt(fromStderr[1], 10) : null;
  }
  if (status === 404) return { notFound: true };
  if (status === null || status >= 400) {
    const detail = (`${result.stderr || ''}\n${body}`)
      .split('\n').map(line => line.trim()).filter(Boolean)[0] || '';
    const reason = status === null ? 'unknown HTTP status' : `HTTP ${status}`;
    return {
      error: `gh api failed (${reason})${detail ? `: ${detail}` : ''}`,
    };
  } try {
    return { ok: true, status, json: JSON.parse(parsed.body) };
  } catch (err) {
    return { error: `gh api returned unparseable JSON: ${err.message}` };
  }
};

/**
 * Runs one call through gh. The spawn implementation is injected: the unit
 * tests pass a fake and never touch a real `gh` binary.
 */
const ghFetch = (call, deps) => {
  if (!deps || typeof deps.spawnSyncFn !== 'function') {
    return { error: 'ghFetch requires an injected spawnSync implementation.' };
  }
  const options = {
    input: call.body === null || call.body === undefined ? '' : JSON.stringify(call.body),
    encoding: 'utf8',
  };
  if (deps.env) options.env = deps.env;
  let result;
  try {
    result = deps.spawnSyncFn('gh', ghArgsFor(call), options);
  } catch (err) {
    return { error: `gh could not be started: ${err.message}` };
  }
  return parseGhResult(result);
};

/**
 * The REST fallback for machines without gh: GET-only, token required,
 * request implementation injected. Never rejects - failures resolve as
 * { error } so callers cannot forget to handle them.
 */
const httpsFetch = (call, deps) => new Promise((resolve) => {
  if (!deps || typeof deps.request !== 'function') {
    resolve({ error: 'httpsFetch requires an injected request implementation.' });
    return;
  }
  if (!deps.token) {
    resolve({ error: 'no GH_TOKEN/GITHUB_TOKEN available for the REST fallback.' });
    return;
  }
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${deps.token}`,
    'User-Agent': 'streetlives-api-staging-artifacts-tooling',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  deps.request({ apiPath: call.path, headers }).then(
    (response) => {
      if (response.status === 404) {
        resolve({ notFound: true });
      } else if (response.status >= 400) {
        resolve({ error: `GitHub API returned HTTP ${response.status}.` });
      } else {
        try {
          resolve({ ok: true, status: response.status, json: JSON.parse(response.body) });
        } catch (err) {
          resolve({ error: `unparseable JSON from the REST call: ${err.message}` });
        }
      }
    },
    err => resolve({ error: `REST request failed: ${err.message}` }),
  );
});

/**
 * gh first, REST when gh is absent or cannot answer. A 404 from gh is
 * authoritative (gh worked; the thing is not there) so it never falls back.
 */
const fetchWithFallback = (call, deps) => {
  const viaGh = deps.ghFetchImpl(call);
  if (viaGh.notFound) return Promise.resolve(viaGh);
  if (!viaGh.error) return Promise.resolve(viaGh);
  return deps.restFetchImpl(call);
};

/**
 * The whole configure flow, injectable end to end. `deps` carries either
 * { ghFetchImpl } (tests inject a fake; nothing is spawned) or
 * { spawnSyncFn, env } (the CLI wires the real gh transport in). Returns
 * { exitCode, log }: every line the CLI would print, so the unit tests can
 * assert on the behaviour without spawning anything at all.
 */
const applyConfiguration = (options, deps) => {
  const lines = [];
  const say = line => lines.push(line);
  const gh = deps.ghFetchImpl
    ? deps.ghFetchImpl
    : call => ghFetch(call, deps);

  say(`Applying the ${options.envName} protection to ${options.repo}.`);

  const envPath = paths.environment(options.repo, options.envName);
  const environment = gh({ method: 'GET', path: envPath, body: null });
  if (environment.error) {
    say(`::error::Could not read the current environment: ${environment.error}`);
    return { exitCode: 1, log: lines };
  }
  if (environment.notFound) {
    say('The environment does not exist yet; it will be created by the PUT below.');
  } else {
    say('Found the existing environment; unmanaged settings will be preserved.');
  }

  const reviewerIds = {};
  options.logins.forEach((login) => {
    const user = gh({ method: 'GET', path: paths.user(login), body: null });
    if (user.notFound) {
      say(`::error::Reviewer ${login} does not resolve to a GitHub user.`);
    } else if (user.error) {
      say(`::error::Reviewer ${login} could not be resolved: ${user.error}`);
    } else if (user.json && typeof user.json.id === 'number') {
      reviewerIds[login] = user.json.id;
    } else {
      say(`::error::Reviewer ${login} resolved to a response without a numeric id.`);
    }
  });
  const unresolved = options.logins
    .filter(login => !Object.prototype.hasOwnProperty.call(reviewerIds, login));
  if (unresolved.length > 0) {
    say(`::error::Refusing to apply with unresolved reviewer(s): ${unresolved.join(', ')}.`);
    return { exitCode: 1, log: lines };
  }

  const policyPath = `${paths.branchPolicyList(options.repo, options.envName)}?per_page=100`;
  const policyResult = gh({ method: 'GET', path: policyPath, body: null });
  let branchPolicyNames = null;
  if (policyResult.ok && Array.isArray(policyResult.json)) {
    branchPolicyNames = policyResult.json.map(entry => entry && entry.name);
  } else if (policyResult.notFound) {
    branchPolicyNames = [];
  } else if (policyResult.error) {
    say(`::warning::Could not read the existing branch policies (${policyResult.error});`
      + ' the staging-new policy will still be added.');
  }

  const writes = writeCalls({
    repo: options.repo,
    envName: options.envName,
    logins: options.logins,
    current: { reviewerIds, branchPolicyNames, environment: environment.json },
  });
  for (let i = 0; i < writes.length; i += 1) {
    const { purpose, call } = writes[i];
    say(`> ${call.method} ${call.path}`);
    const result = gh(call);
    if (result.error) {
      say(`::error::Failed: ${purpose} (${result.error})`);
      return { exitCode: 1, log: lines };
    }
    say(`  ok (HTTP ${result.status})`);
  }

  const verify = verifyCalls({ repo: options.repo, envName: options.envName })[0];
  const verified = gh(verify.call);
  if (verified.error || verified.notFound) {
    say('::error::Post-apply verification failed: the environment could not be re-read.');
    return { exitCode: 1, log: lines };
  }
  say('Applied. The environment as re-read from GitHub:');
  say(JSON.stringify(verified.json, null, 2));
  return { exitCode: 0, log: lines };
};

/**
 * The apply gate, as one function so the CLI and the tests agree on it:
 * BOTH a token in the environment AND the confirmation flag, checked
 * before anything is fetched, printed or applied.
 */
const checkApplyGate = ({ env, confirmed }) => {
  const token = TOKEN_ENV_VARS
    .map(name => env[name])
    .find(value => value && String(value).length > 0);
  if (token && confirmed) return { ok: true };
  const missing = [];
  if (!token) missing.push('a GH_TOKEN/GITHUB_TOKEN environment variable');
  if (!confirmed) missing.push(`the --${CONFIRM_FLAG} confirmation flag`);
  return {
    ok: false,
    message: '--apply requires BOTH a token and an explicit confirmation;'
      + ` missing ${missing.join(' and ')}.`,
  };
};

/** The checklist printed after both a dry run and an apply, identically. */
const verificationChecklist = ({ repo, envName, reviewers }) => [
  'Post-apply verification checklist:',
  '  1. The environment exists and carries protection rules:',
  `       gh api -X GET ${paths.environment(repo, envName)}`,
  '     Expect HTTP 200, a required_reviewers protection rule, and',
  '     deployment_branch_policy.custom_branch_policies: true.',
  `  2. Exactly the required reviewers are set (${reviewers.join(', ')}):`,
  `       gh api -X GET ${paths.environment(repo, envName)}`,
  '     Expect the required_reviewers rule to list each reviewer (or check',
  '     Settings > Environments > STAGING_ARTIFACTS > Required reviewers).',
  '  3. The deployment branch policy is exactly staging-new:',
  `       gh api -X GET "${paths.branchPolicyList(repo, envName)}?per_page=100"`,
  '     Expect the single entry { "name": "staging-new", "id": <number> }.',
  '     A ["*"] policy or an absent policy means every branch can deploy.',
  '  4. No tag protection patterns:',
  `       gh api -X GET ${paths.environment(repo, envName)}`,
  '     Expect no tag_protection_patterns in the response.',
  '  5. The publish workflow still targets the protected environment:',
  `       grep -n "environment: ${envName}" ${DEFAULT_WORKFLOW_PATH}`,
  '  6. The read-only compliance checker agrees:',
  '       node scripts/check-staging-artifacts-env.mjs \\',
  `         --repo ${repo} --reviewers ${reviewers.join(',')}`,
  '  7. Dispatch the publish workflow once from staging-new: it must pause for a',
  `     reviewer on ${envName} and publish only after approval.`,
].join('\n');

module.exports = {
  BRANCH_POLICY_NAME,
  CONFIRM_FLAG,
  DEFAULT_REPO,
  DEFAULT_WORKFLOW_PATH,
  ENVIRONMENT_NAME,
  REPO_PATTERN,
  REVIEWER_LOGIN_PATTERN,
  TOKEN_ENV_VARS,
  applyConfiguration,
  checkApplyGate,
  evaluateEnvironment,
  evaluateWorkflowReference,
  fetchWithFallback,
  findingsHaveViolations,
  ghArgsFor,
  ghFetch,
  httpsFetch,
  idPlaceholderFor,
  parseArgs,
  parseGhInclude,
  parseGhResult,
  parseReviewersArg,
  paths,
  preservedFields,
  readCalls,
  reviewerEntriesOf,
  reviewerLoginsOf,
  verificationChecklist,
  verifyCalls,
  writeCalls,
};
