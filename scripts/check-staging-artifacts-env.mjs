#!/usr/bin/env node
// STREET-29: read-only compliance checker for the STAGING_ARTIFACTS GitHub
// Actions environment. Run by an operator, or by the publish workflow as a
// pre-publish guard. It makes NO mutating call, ever: every request it sends
// is a GET, and the checker's logic is exercised by unit tests against
// fixtures rather than against GitHub.
//
// What it verifies:
//   * the publish workflow still declares `environment: STAGING_ARTIFACTS`
//     (a purely local check - no network),
//   * the environment exists and carries the required reviewers (an empty
//     reviewer list is reported as a warning),
//   * the deployment branch policy is exactly staging-new-only (no wildcard, no
//     all-branches mode),
//   * no tag protection patterns are set.
//
// Sources, in order of preference:
//   * --fixture <path|->: a local JSON file (or stdin) holding the
//     environment GET response, or a { environment, branchPolicy } wrapper.
//     Zero network. This is the CI / fixture mode.
//   * gh, then REST with GH_TOKEN/GITHUB_TOKEN. Read-only GETs either way.
//   * --offline: skip every network call, check only the local workflow
//     reference, and warn that the live checks were skipped. Never fails a
//     CI run just because the runner cannot see GitHub.
//
// Exit codes:
//   0 - no violations (warnings allowed),
//   1 - at least one violation, or the environment does not exist yet
//       (expected until an operator applies the configure script),
//   2 - a usage error (bad --reviewers, bad --repo, unreadable --fixture).
/* eslint-disable no-console */

import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import {
  DEFAULT_REPO,
  DEFAULT_WORKFLOW_PATH,
  ENVIRONMENT_NAME,
  REPO_PATTERN,
  evaluateEnvironment,
  evaluateWorkflowReference,
  fetchWithFallback,
  findingsHaveViolations,
  ghFetch,
  httpsFetch,
  parseArgs,
  parseReviewersArg,
  paths,
} from './staging-artifacts-protection.js';

const USAGE = [
  'Usage: node scripts/check-staging-artifacts-env.mjs \\',
  '         [--repo owner/repo] [--reviewers login,login,...] [--env-name NAME] \\',
  '         [--workflow-path PATH] [--fixture <path|->] [--offline]',
  '',
  '--fixture reads the environment JSON from a file (or stdin with -): the CI',
  'and test mode. It makes zero network calls.',
  '--offline checks only the local workflow reference and warns about the',
  'live checks it skipped.',
].join('\n');

const failUsage = (message) => {
  console.error(`::error::${message}`);
  console.error(USAGE);
  process.exit(2);
};

/** The live transports: gh first, REST as the fallback. Both GET-only. */
const defaultDeps = () => ({
  ghFetchImpl: call => ghFetch(call, { spawnSyncFn: spawnSync, env: process.env }),
  restFetchImpl: call => httpsFetch(call, {
    token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
    // Node's built-in fetch (Node 18+); this is the only place the checker
    // touches the network. The eslint setup (Node 8 era) predates fetch
    // being a global, hence the one-line disable.
    request: ({ apiPath, headers }) => {
      // eslint-disable-next-line no-undef
      const get = fetch;
      return get(`https://api.github.com${apiPath}`, { headers })
        .then(response => response.text()
          .then(body => ({ status: response.status, body })));
    },
  }),
});

/**
 * Live checks: fetch the environment and its branch policy (both read-only),
 * then evaluate. Every failure degrades into a finding, never a crash.
 */
const liveFindings = async (repo, envName, requiredReviewers, deps) => {
  const envResult = await fetchWithFallback(
    { method: 'GET', path: paths.environment(repo, envName), body: null },
    deps,
  );
  if (envResult.error) {
    return [{
      level: 'warning',
      message: `The live checks were skipped: ${envResult.error}`
        + ' Re-run with --offline, or install gh / set GH_TOKEN.',
    }];
  }
  if (envResult.notFound) {
    return [{
      level: 'violation',
      message: `The ${envName} environment does not exist on ${repo} yet - that is the`
        + ' expected state until an operator has applied'
        + ' scripts/configure-staging-artifacts-env.mjs.',
    }];
  }

  const policyResult = await fetchWithFallback(
    {
      method: 'GET',
      path: `${paths.branchPolicyList(repo, envName)}?per_page=100`,
      body: null,
    },
    deps,
  );
  return evaluateEnvironment(envResult.json, {
    requiredReviewers,
    envName,
    branchPolicy: policyResult.ok && Array.isArray(policyResult.json)
      ? policyResult.json : undefined,
  });
};

/** Fixture mode: evaluate a local JSON fixture instead of the network. */
const fixtureFindings = (fixturePath, envName, requiredReviewers) => {
  let raw;
  try {
    raw = fixturePath === '-' ? readFileSync(0, 'utf8') : readFileSync(fixturePath, 'utf8');
  } catch (err) {
    failUsage(`--fixture could not be read (${fixturePath}): ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    failUsage(`--fixture is not valid JSON: ${err.message}`);
  }
  // The fixture may be the environment object itself, or a wrapper with
  // { environment, branchPolicy } for the branch-policy list endpoint.
  const environment = parsed && typeof parsed === 'object' && parsed.environment !== undefined
    ? parsed.environment : parsed;
  const branchPolicy = parsed && typeof parsed === 'object' && Array.isArray(parsed.branchPolicy)
    ? parsed.branchPolicy : undefined;
  return evaluateEnvironment(environment, { requiredReviewers, envName, branchPolicy });
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const repo = args.values.repo || DEFAULT_REPO;
  const envName = args.values['env-name'] || ENVIRONMENT_NAME;
  const workflowPath = args.values['workflow-path'] || DEFAULT_WORKFLOW_PATH;
  const offline = Boolean(args.flags.offline);
  const fixturePath = args.values.fixture;

  if (!REPO_PATTERN.test(repo)) failUsage(`--repo must look like owner/repo, got "${repo}".`);
  if (args.values.reviewers !== undefined) {
    const { logins, invalid, empty } = parseReviewersArg(args.values.reviewers);
    if (invalid.length > 0) {
      failUsage(`--reviewers contains invalid GitHub login(s): ${invalid.join(', ')}.`);
    }
    if (empty) failUsage('--reviewers must list at least one GitHub login.');
    args.reviewers = logins;
  } else {
    args.reviewers = [];
  }
  if (offline && fixturePath) failUsage('--offline and --fixture are mutually exclusive.');

  const findings = [];
  let rawWorkflow = null;
  try {
    rawWorkflow = readFileSync(workflowPath, 'utf8');
  } catch (err) {
    rawWorkflow = null;
  }
  findings.push(evaluateWorkflowReference(rawWorkflow, envName, workflowPath));

  if (fixturePath) {
    findings.push(...fixtureFindings(fixturePath, envName, args.reviewers));
  } else if (offline) {
    findings.push({
      level: 'warning',
      message: `Offline mode: the live reviewer and branch-policy checks on ${envName}`
        + ' were skipped (no network by request).',
    });
  } else {
    findings.push(...await liveFindings(repo, envName, args.reviewers, defaultDeps()));
  }

  findings.forEach(finding => console.log(`[${finding.level}] ${finding.message}`));
  if (findingsHaveViolations(findings)) {
    console.error(`::error::The ${envName} protection policy is violated.`
      + ' See the [violation] lines above.');
    return 1;
  }
  console.log(`No violations found against the ${envName} protection policy.`);
  return 0;
};

main().then(code => process.exit(code)).catch((err) => {
  console.error(`::error::Unexpected failure: ${err && err.message}`);
  process.exit(1);
});
