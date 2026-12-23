# STREET-39 migrator container

A one-off, digest-pinned Fargate task image that applies Sequelize migrations to
the **private staging RDS** (through the application RDS Proxy). It exists
because the deployed Lambda zip cannot run migrations: it ships a prod-only
bundle with no `sequelize/` directory, no `src/`, and no `sequelize-cli`,
`@babel/register` or `uuid` — and several historical migrations import
`src/models` / `src/services/data-changes`, `require()` JSON datasets that sit
next to them, or read `map.geojson` from their own directory.

## What the image contains

The Dockerfile copies exactly what the migrations need — every file referenced
from `sequelize/migrations/` was audited:

| Referenced by migrations | Ships as |
| --- | --- |
| `../../src/models`, `../../src/services/data-changes` (and everything they import: config, services, utils, certs) | `src/` |
| CLI config + babel registration | `.sequelizerc`, `babel.config.js`, `package.json` |
| The migrations themselves | `sequelize/` (config, migrations, seeders) |
| `require("./Information Architecture - YourPeer - June '23 - Unduplicated zips.json")` (20240325142525-location-slugs) | inside `sequelize/` ✓ |
| `require('./20231229 Location Area Updates - all_test_locations_data_2.json')` (same migration) | inside `sequelize/` ✓ |
| `fs.readFileSync(\`${__dirname}/map.geojson\`)` (20240523021218-initialize-neighborhood-geometries) | inside `sequelize/` ✓ — **Git LFS file**, the publish workflow checks out with `lfs: true` |
| `import uuid from 'uuid/v4'` (20181021160520, 20190817041218) | dev dependency — the image installs **both** prod and dev deps |
| `import models from 'sequelize'` | prod dependency |
| `fetch('https://data.cityofnewyork.us/...')`, `fetch('https://services5.arcgis.com/...')` (20240523021218, 20250209210826) | runtime HTTPS egress — nothing to ship; the task's security group allows HTTPS egress for ECR/Secrets Manager anyway |

Nothing outside this repository is needed at image build time. The one runtime
extra is `@aws-sdk/client-secrets-manager`, installed `--no-save` inside the
image (this branch's `package.json` does not list it; the open
artifact-publisher PR adds it for the Lambda handler — when that merges, the
`--no-save` install becomes a no-op duplicate).

## The entrypoint's fail-closed rules

`docker/migrator/entrypoint.sh` refuses to run unless every one of these holds:

1. **A database target exists.** Neither `DATABASE_SECRET_ARN` nor
   `DATABASE_HOST` set → exit before anything else.
2. **The host comes from the task environment, never the secret.**
   `DATABASE_HOST` unset → exit. The secret is the RDS-managed JSON shape
   (`username`/`password`) — the same convention as the Lambda's cold-start
   loader; the host is configuration, not secret material.
3. **Credentials resolve before anything imports config or models.**
   `src/config.js` and `sequelize/config/database.js` capture `process.env`
   at import time, so the bootstrap exports `DATABASE_USER` /
   `DATABASE_PASSWORD` **before** `exec npx sequelize-cli db:migrate`.
4. **Verified TLS, always.** `NODE_ENV` must be `production` (which makes
   `src/utils/ssl.js` require `rejectUnauthorized: true` with the RDS trust
   bundle on every connection — the CLI's own and any model-backed
   migration's), `DATABASE_SSL=false` is rejected outright, and the image
   must contain `src/certs/rds-us-east-1-bundle.pem`. Certificate
   verification is never disabled anywhere.
5. **Existing `DATABASE_USER`/`DATABASE_PASSWORD` win** — a local test run
   that passes them explicitly never touches Secrets Manager.

`DATABASE_SECRET_ARN` accepts two shapes:

- `arn:aws:secretsmanager:…` — fetched with the task role, exactly like the
  Lambda handler does;
- a JSON document `{"username": …, "password": …}` — what an ECS
  `secrets:` injection or a local `docker run -e DATABASE_SECRET_ARN=…`
  passes. No AWS credentials are touched in this mode.

The run is deliberately **not** wrapped in a single transaction: migrations
20261101120100 and 20261104120000 build indexes `CREATE INDEX CONCURRENTLY`,
which cannot run inside a transaction block. The CLI runs each migration in
its own scope, and several migrations manage their own transactions — leave
that to them.

## Local test (never staging)

```bash
# Build from the repo root (context must be the root so COPY paths resolve):
docker build -f docker/migrator/Dockerfile \
  --build-arg SOURCE_COMMIT=$(git rev-parse HEAD) \
  -t streetlives-migrator:localtest .

# Run against a DISPOSABLE local database only — never staging.
# The entrypoint's rules make a mis-aimed run refuse to start:
docker run --rm \
  -e DATABASE_HOST=host.docker.internal \
  -e DATABASE_PORT=5432 \
  -e DATABASE_NAME=test \
  -e DATABASE_USER=streetlives \
  -e DATABASE_PASSWORD=password \
  streetlives-migrator:localtest
```

Notes:

- With a loopback host, `NODE_ENV=production` still requires TLS — a local
  Postgres with no TLS will fail the handshake. Run a TLS-capable local
  Postgres (or set `DATABASE_SSL_CA_PATH` to your own bundle) if you want a
  full local run; the container's pre-flight failures are the fastest thing
  to verify locally:

  ```bash
  # Expect the fail-closed message and a non-zero exit:
  docker run --rm streetlives-migrator:localtest
  docker run --rm -e DATABASE_SECRET_ARN=arn:aws:secretsmanager:us-east-1:804253134887:secret:x streetlives-migrator:localtest
  ```

- **Never** point a local run at the staging database. The image is
  published precisely so migrations run as accounted, digest-pinned
  one-off tasks — not from a laptop.

## Publishing

`.github/workflows/publish-staging-migrator.yml` is **publish-only**:

- `workflow_dispatch` (from `staging-new`, protected by the `STAGING_MIGRATOR`
  GitHub environment) builds the image, pushes it to ECR tagged with the
  git SHA (the repository's tags are immutable, so no `latest` tag is
  written), captures the registry's manifest digest, and writes a
  provenance record:

  ```
  s3://staging-streetlives-api-artifacts/streetlives-api/migrator/provenance/<sha>.json
  ```

  ```json
  {
    "source_commit": "<40-char sha>",
    "image_repository": "804253134887.dkr.ecr.us-east-1.amazonaws.com/staging-streetlives-migrator",
    "image_digest": "sha256:…",
    "built_at": "2026-12-16T15:00:00Z",
    "builder_run": "<run_id>-<run_attempt>"
  }
  ```

- `pull_request` (paths: `docker/migrator/**`, `sequelize/migrations/**`,
  `src/utils/ssl.js`, `src/certs/**`, the workflow itself, lockfile) is a
  **dry run**: build only, no AWS credentials exist at any point (the job's
  environment expression resolves to none, and every credential-bearing step
  is dispatch-gated). Images are published only deliberately — a schema-
  mutating artifact must never land as a side effect of merging a PR.

The workflow never deploys anything, never runs `db:migrate`, never reads any
database secret, and holds no ECS permissions.

## Operator steps to enable after the infra merge

The streetlives-infra PR (STREET-39) provides the ECR repo, the publisher
role, the migration stack and the `STAGING_MIGRATOR` GitHub environment.
Until it merges, the publish workflow fails at credential time — by design.

1. **Infra merges** `wt-39-infra` (ECR repo `staging-streetlives-migrator`,
   role `streetlives-api-github-migrator-publisher`, the
   `staging-streetlives-migration` stack, and the GitHub environment
   `STAGING_MIGRATOR` with required reviewers).
2. **Create the GitHub environment** `STAGING_MIGRATOR` (staging-new-only
   branch policy, required reviewers).
3. **Publish the image:** dispatch the workflow from `staging-new`, typing the
   target account id (`804253134887`) into `confirm-account`. The run
   summarizes the digest and the provenance S3 key.
4. **Pin the digest:** redeploy the infra migration stack with the digest as
   `ImageTagParam` (see `lib/streetlives-migration-stack.ts` in
   streetlives-infra — that stack's deploy workflow resolves the digest from
   the provenance record and verifies the image exists in ECR).
5. **Run the task:** `aws ecs run-task` against the migration cluster (the
   infra stack owns the task definition; the digest that actually ran is
   recorded by its deploy workflow).

### Grant the infra side must add to the publisher role

`streetlives-api-github-migrator-publisher` (trust:
`repo:streetlives@16725430/streetlives-api@119272562:environment:STAGING_MIGRATOR`)
needs, in addition to its OIDC trust:

```json
[
  {
    "Effect": "Allow",
    "Action": ["ecr:GetAuthorizationToken"],
    "Resource": "*"
  },
  {
    "Effect": "Allow",
    "Action": [
      "ecr:BatchCheckLayerAvailability",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
      "ecr:DescribeImages"
    ],
    "Resource": "arn:aws:ecr:us-east-1:804253134887:repository/staging-streetlives-migrator"
  },
  {
    "Effect": "Allow",
    "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion"],
    "Resource": "arn:aws:s3:::staging-streetlives-api-artifacts/streetlives-api/migrator/provenance/*"
  }
]
```

Nothing else: no ECS, no Secrets Manager, no database access, no deletes.
`ecr:GetAuthorizationToken` must be `*` (the action predates resource-level
permissions); `ecr:DescribeImages` is what the digest-capture step reads the
pushed manifest digest with.
