#!/usr/bin/env node
// STREET-29: dry-run-first tooling for protecting the STAGING_ARTIFACTS
// GitHub Actions environment. The default mode is a DRY RUN that prints the
// exact REST calls and makes ZERO network calls. Apply mode is gated twice -
// BOTH a GH_TOKEN/GITHUB_TOKEN env var AND the --yes-i-will-configure-github
// confirmation flag - and the gate runs before the token is printed or used.
//
// What it configures, idempotently:
//   * the environment exists,
//   * required reviewers: exactly the logins in --reviewers,
//   * deployment branch policy: exactly ["staging-new"] (custom branch policy,
//     never a wildcard, never "all protected branches"),
//   * nothing else: no wait timer is added (one already set is preserved),
//     no tag protection pattern is ever added, and no admin/self-approval
//     bypass (can_admins_bypass / prevent_self_review) is ever configured.
//
// This script is PR-only tooling: it configures nothing on its own, and the
// operator checklist for applying it lives in
// docs/staging-artifacts-protection.md.
/* eslint-disable no-console */

import { spawnSync } from 'child_process';
import {
  CONFIRM_FLAG,
  DEFAULT_REPO,
  ENVIRONMENT_NAME,
  REPO_PATTERN,
  applyConfiguration,
  checkApplyGate,
  parseArgs,
  parseReviewersArg,
  readCalls,
  verificationChecklist,
  verifyCalls,
  writeCalls,
} from './staging-artifacts-protection.js';

const USAGE = [
  'Usage: node scripts/configure-staging-artifacts-env.mjs --reviewers login,login,... \\',
  '         [--repo owner/repo] [--env-name NAME] [--apply] [--yes-i-will-configure-github]',
  '',
  'Dry run by default: prints the exact REST calls, makes no network calls.',
  'Apply requires BOTH a GH_TOKEN/GITHUB_TOKEN env var AND the confirmation flag.',
].join('\n');

const failUsage = (message) => {
  console.error(`::error::${message}`);
  console.error(USAGE);
  process.exit(2);
};

// Reads and validates everything the flags carry. Nothing here can throw on
// operator input: every malformed value becomes a usage error instead.
const optionsFrom = (argv) => {
  const args = parseArgs(argv);
  const repo = args.values.repo || DEFAULT_REPO;
  const envName = args.values['env-name'] || ENVIRONMENT_NAME;
  if (!REPO_PATTERN.test(repo)) failUsage(`--repo must look like owner/repo, got "${repo}".`);

  const reviewersValue = args.values.reviewers;
  if (reviewersValue === undefined) {
    failUsage('--reviewers is required: at least one GitHub login, comma-separated.');
  }
  const { logins, invalid, empty } = parseReviewersArg(reviewersValue);
  if (empty) failUsage('--reviewers must list at least one GitHub login; got none.');
  if (invalid.length > 0) {
    failUsage(`--reviewers contains invalid GitHub login(s): ${invalid.join(', ')}.`);
  }

  return {
    repo,
    envName,
    logins,
    apply: Boolean(args.flags.apply),
    confirmed: Boolean(args.flags[CONFIRM_FLAG]),
  };
};

const describeCall = ({ purpose, call }) => {
  const body = call.body === null || call.body === undefined
    ? '' : `\n  body: ${JSON.stringify(call.body)}`;
  return `${purpose}\n  ${call.method} ${call.path}${body}`;
};

const printPlan = (plan, heading) => {
  console.log(heading);
  console.log('');
  plan.forEach(({ purpose, call }) => {
    console.log(describeCall({ purpose, call }));
    console.log('');
  });
};

const main = () => {
  const options = optionsFrom(process.argv.slice(2));

  // The apply gate: token AND confirmation flag, checked before anything is
  // fetched, printed or applied.
  if (options.apply) {
    const gate = checkApplyGate({ env: process.env, confirmed: options.confirmed });
    if (!gate.ok) {
      console.error(`::error::${gate.message}`);
      console.error(USAGE);
      return 1;
    }
  }

  const mode = options.apply ? 'APPLY (live calls to GitHub)' : 'DRY RUN (no network calls)';
  console.log(`STAGING_ARTIFACTS protection ${mode} for ${options.repo},`
    + ` environment ${options.envName}.`);
  console.log('');

  if (!options.apply) {
    // Everything in a dry run is derived only from the flags: current state
    // is unknown, so reviewer ids show as placeholders and the branch
    // policy steps show as their conditional forms.
    const reads = readCalls({
      repo: options.repo,
      envName: options.envName,
      logins: options.logins,
    });
    const writes = writeCalls({
      repo: options.repo,
      envName: options.envName,
      logins: options.logins,
    });
    const verify = verifyCalls({ repo: options.repo, envName: options.envName });
    printPlan(reads, 'The read-only calls (what apply mode would fetch first):');
    printPlan(
      writes.concat(verify),
      'The write and verify calls (the writes are conditional on what the reads find):',
    );
    console.log(verificationChecklist({
      repo: options.repo,
      envName: options.envName,
      reviewers: options.logins,
    }));
    console.log('');
    console.log('To apply: node scripts/configure-staging-artifacts-env.mjs'
      + ` --reviewers ${options.logins.join(',')} --repo ${options.repo}`
      + ` --env-name ${options.envName} --apply --${CONFIRM_FLAG}`);
    return 0;
  }

  const result = applyConfiguration(options, { spawnSyncFn: spawnSync, env: process.env });
  result.log.forEach(line => console.log(line));
  if (result.exitCode === 0) {
    console.log('');
    console.log(verificationChecklist({
      repo: options.repo,
      envName: options.envName,
      reviewers: options.logins,
    }));
  }
  return result.exitCode;
};

process.exit(main());
