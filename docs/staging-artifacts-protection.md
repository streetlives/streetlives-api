# Protecting the `STAGING_ARTIFACTS` environment (STREET-29)

Publishing a staging Lambda artifact must be a **reviewed act**. The publisher role in the new
staging account (`804253134887`) already trusts the immutable OIDC subject
`repo:streetlives@16725430/streetlives-api@119272562:environment:STAGING_ARTIFACTS`, so the
only thing standing between a workflow dispatch and an S3 upload to that account is the
GitHub Actions **environment** the publish job declares. This document describes the tooling
that configures and verifies that environment, and the operator checklist for applying it.

> **This repository's PR delivers the tooling only.** Nothing in it applies any live change:
> it creates no environment, edits no repository setting, and touches no AWS account. The live
> configuration is a separate operator step, deliberately.

## Why an environment, not workflow permissions

The publish workflow's job token already has the minimum permissions (`contents: read` +
`id-token: write`). What those permissions cannot give is a **human in the loop**. A GitHub
Actions environment with required reviewers is the mechanism GitHub provides for "this job
pauses until a person approves it", and the environment name is embedded in the OIDC subject
the publisher role trusts — so a job that is *not* running under `STAGING_ARTIFACTS` cannot
assume the role at all.

## What the tooling configures

`scripts/configure-staging-artifacts-env.mjs` manages exactly three settings on the
environment, idempotently:

1. **Required reviewers** — exactly the logins given via `--reviewers` (comma-separated).
2. **Deployment branch policy** — custom policy mode, containing exactly `staging-new`. Never a
   wildcard (`*`), never "all protected branches". A dispatch from any other branch cannot
   even enter the environment.
3. **The environment exists.**

What it deliberately does **not** configure:

- **No tag protection patterns** are ever added. The script never sends
  `tag_protection_patterns`, so it cannot widen what the environment deploys.
- **No admin / self-approval bypass.** The script never sends `can_admins_bypass` or
  `prevent_self_review`. Out of scope by design: whether administrators can approve their own
  dispatches is a repository policy decision, and this tooling refuses to set it in either
  direction. If you need admins blocked from self-approving, set it in the GitHub UI by hand
  and record the decision in this document.
- **No wait timer is added.** One already present on the environment is preserved verbatim
  (`preservedFields` in `scripts/staging-artifacts-protection.js` reads it off the current
  state and echoes it back), so a re-run cannot silently clear an unrelated setting.

Unmanaged settings are never removed: the environment PUT sends the managed fields plus the
preserved ones it read, and the branch policy converge only deletes policies it finds in the
list that are not `staging-new`.

## Prerequisites

- **Who can create environments**: repository **admins** (the "Manage environments and
  deployment policies" permission, held by repo admins and org owners). A token with the
  classic `repo` scope on an admin's account, or `gh auth login` as one, is required for the
  apply step. Fine-grained PATs need "Environments: write".
- The `gh` CLI on the operator's machine (the REST fallback exists but is GET-only; the
  configure script requires `gh`).
- The reviewer logins must be organization members or outside collaborators the environment
  can resolve; the script resolves each to a numeric id via `GET /users/{login}` before
  applying, and refuses to apply while any reviewer is unresolved.

## The exact API calls (what the script wraps)

The plan below is what the dry run prints; the apply mode makes the same calls for real.
Base URL `https://api.github.com`, header `Accept: application/vnd.github+json`, auth via `gh`.

| Phase | Call | Purpose |
| --- | --- | --- |
| read | `GET /repos/{repo}/environments/{env}` | Current state (404 = will be created) |
| read | `GET /users/{login}` (one per reviewer) | Resolve logins to numeric user ids |
| read | `GET /repos/{repo}/environments/{env}/deployment-branch-policy?per_page=100` | Existing branch policy names |
| write | `PUT /repos/{repo}/environments/{env}` | Upsert environment: reviewers (as `{"type":"User","id":<numeric>}`), `deployment_branch_policy: {"protected_branches": false, "custom_branch_policies": true}`, preserved unmanaged fields |
| write | `POST /repos/{repo}/environments/{env}/deployment-branch-policy` (only if `staging-new` is missing) | `{"name": "staging-new"}` |
| write | `DELETE /repos/{repo}/environments/{env}/deployment-branch-policy/{pattern}` (one per extra policy found) | Converge on staging-new-only |
| verify | `GET /repos/{repo}/environments/{env}` + the branch-policy list | Re-read the applied state |

Equivalent `gh api` commands an operator can run by hand:

```bash
REPO=streetlives/streetlives-api
ENV=STAGING_ARTIFACTS

# Current state (404 = does not exist yet)
gh api "repos/$REPO/environments/$ENV"

# Create/update with reviewers (ids from gh api users/<login>), custom branch policy mode
gh api -X PUT "repos/$REPO/environments/$ENV" --input - <<'EOF'
{
  "reviewers": [{"type": "User", "id": 12345678}],
  "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}
}
EOF

# Restrict to staging-new exactly
gh api -X POST "repos/$REPO/environments/$ENV/deployment-branch-policy" \
  -f name=staging-new

# Remove any policy that is not staging-new (repeat per name from the list below)
gh api "repos/$REPO/environments/$ENV/deployment-branch-policy?per_page=100"
gh api -X DELETE "repos/$REPO/environments/$ENV/deployment-branch-policy/<pattern>"
```

## Applying it

```bash
# 1. Dry run: prints every call it would make, touches nothing (exit 0)
node scripts/configure-staging-artifacts-env.mjs --reviewers alice,bob

# 2. Apply (admins only): needs BOTH a token AND the confirmation flag
export GH_TOKEN=ghp_...   # an admin's token
node scripts/configure-staging-artifacts-env.mjs --reviewers alice,bob \
  --apply --yes-i-will-configure-github
```

Without `--apply` the script makes **zero** network calls. In apply mode it exits non-zero
before printing or using the token unless *both* `GH_TOKEN`/`GITHUB_TOKEN` *and*
`--yes-i-will-configure-github` are present. Reviewer names are validated syntactically in
dry runs too (`^[a-zA-Z0-9-]{1,39}$`).

After applying, the script prints the same verification checklist a dry run prints, and the
apply mode re-reads the environment and dumps the JSON it found, so the operator can see the
applied state without running anything else.

## Verifying afterwards

Run the read-only checker:

```bash
node scripts/check-staging-artifacts-env.mjs --repo streetlives/streetlives-api \
  --reviewers alice,bob
```

It exits `0` only when there are no violations. It warns (still exit 0) when reviewers are
configured but include extras, or when live checks had to be skipped. It exits `1` with a
clear message when the environment does not exist yet — that is the expected state before
the operator applies the configure script — and for every real violation: missing required
reviewers, a wildcard/all-branch policy, tag protection patterns present, or the publish
workflow no longer declaring `environment: STAGING_ARTIFACTS`.

The checker is read-only: every request it sends is a GET. `gh` is used when present; with
only `GH_TOKEN` set it falls back to REST GETs; with neither it reports a warning and only
performs the local workflow check. `--fixture <path|->` evaluates a local JSON fixture
instead of the network (zero network calls — the CI and test mode), and `--offline` skips
the network deliberately, warning instead.

## The pre-publish guard in CI

`Publish staging-new artifact` (`.github/workflows/publish-staging-artifact.yml`) runs
`scripts/check-staging-artifacts-env.mjs` **before building anything**, in the job that
declares the environment. Two properties matter and are deliberate:

- The step runs **inside** the publish job, i.e. after GitHub has already applied the
  environment's reviewer gate — a rejected or pending run never reaches it. The guard is
  belt-and-braces against the environment reference (or its settings) silently regressing,
  not a second approval mechanism.
- The step is non-breaking: the live checks need a token the workflow's `contents: read`
  job does not carry, so the step runs with `--offline` and reports a warning instead of
  failing the run when it cannot reach GitHub. What it *can* verify locally — that the
  publish workflow still declares `environment: STAGING_ARTIFACTS` — is checked on every
  dispatch.

The full live check (reviewers, branch policy, tags) is meant for an operator's workstation
or a scheduled audit job with a token, not for the publish job itself.

## Rollback

Removing the protection is the reverse, by hand (the tooling has no "unapply"):

```bash
# Remove the environment entirely (its reviewer gate goes with it)
gh api -X DELETE "repos/$REPO/environments/$ENV"

# Or keep the environment but drop the reviewers
gh api -X PUT "repos/$REPO/environments/$ENV" --input - <<'EOF'
{"reviewers": [], "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
```

Either change makes the publish workflow dispatchable without a human, which is exactly
the state STREET-29 exists to prevent — treat either as a rollback of the whole protection,
and re-apply afterwards.

## What to verify after a publish

The publish workflow itself already enforces its own safeguards (staging-new-tip dispatch,
publish-only OIDC role, account confirmation, checksum verification); nothing in this
tooling weakens them. After the first post-protection publish, confirm in the run log that
the job waited on the `STAGING_ARTIFACTS` environment before any `s3api put-object` appeared.
