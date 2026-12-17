#!/bin/bash
# STREET-39: entrypoint for the one-off Fargate migration task.
#
# Boots database credentials, then execs the Sequelize CLI's migrate command.
# Fail-closed rules:
#   1. DATABASE_SECRET_ARN unset AND DATABASE_HOST unset -> refuse to run.
#   2. DATABASE_HOST always comes from the task's own environment, never from
#      the secret (the secret carries username/password only - it is the
#      RDS-managed JSON shape both the Lambda and this container parse).
#   3. Credentials resolve BEFORE anything imports src/config.js or
#      sequelize/config/database.js (both capture process.env at import time),
#      so the bootstrap runs before `exec npx sequelize-cli db:migrate`.
#   4. TLS is never disabled: NODE_ENV=production makes src/utils/ssl.js
#      require verified TLS (rejectUnauthorized: true, RDS bundle in the CA
#      list) on every connection - the CLI's own connection and any
#      model-backed migration's second one.
#   5. DATABASE_USER/DATABASE_PASSWORD already in the environment win, so a
#      local test run that passes them explicitly never touches Secrets
#      Manager - the same opt-in semantics as the Lambda's cold-start loader.
#
# DATABASE_SECRET_ARN accepts two shapes, because the two ways of running the
# image pass different things:
#   - `arn:aws:secretsmanager:...` (the staging task): fetched from Secrets
#     Manager with the task role, exactly like the Lambda handler.
#   - a JSON document `{"username": "...", "password": "..."}` (what
#     `docker run -e DATABASE_SECRET_ARN="$(...)"` passes for a local test,
#     and what a task definition could inject with the ECS `secrets:` block).
# Both are parsed into DATABASE_USER/DATABASE_PASSWORD; neither ever supplies
# DATABASE_HOST.
#
# Historical migrations must NOT be wrapped in a single transaction: several
# (20261101120100, 20261104120000) use CREATE INDEX CONCURRENTLY, which
# cannot run inside a transaction block. The CLI already runs each migration
# outside a transaction unless the migration itself opens one, and some
# migrations deliberately manage their own - leave that to them.

set -euo pipefail

log() { printf '[migrator] %s\n' "$*"; }
fail() {
  printf '[migrator] FATAL: %s\n' "$*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Pre-flight: fail closed when no database target is configured.
# ---------------------------------------------------------------------------
if [ -z "${DATABASE_SECRET_ARN:-}" ] && [ -z "${DATABASE_HOST:-}" ]; then
  fail "Neither DATABASE_SECRET_ARN nor DATABASE_HOST is set. A migration task \
must be told which database to migrate: pass DATABASE_SECRET_ARN (the staging \
task does), or DATABASE_HOST/USER/PASSWORD for a local test run. \
Refusing to run."
fi

if [ -z "${DATABASE_HOST:-}" ]; then
  fail "DATABASE_HOST is not set. The host is task configuration, never secret \
material - it must be supplied by the task definition environment (the RDS \
Proxy endpoint). Refusing to run."
fi

# ---------------------------------------------------------------------------
# Credential bootstrap (before any config/models import).
# ---------------------------------------------------------------------------
needs_secret_load() {
  [ -n "${DATABASE_SECRET_ARN:-}" ] \
    && { [ -z "${DATABASE_USER:-}" ] || [ -z "${DATABASE_PASSWORD:-}" ]; }
}

if needs_secret_load; then
  case "$DATABASE_SECRET_ARN" in
    arn:aws:secretsmanager:*)
      log "Loading database credentials from ${DATABASE_SECRET_ARN}"
      secret_json="$(node -e '
        const { SecretsManagerClient, GetSecretValueCommand } =
          require("@aws-sdk/client-secrets-manager");
        (async () => {
          const client = new SecretsManagerClient({});
          const response = await client.send(
            new GetSecretValueCommand({ SecretId: process.env.DATABASE_SECRET_ARN }),
          );
          const secretString = response && response.SecretString;
          if (typeof secretString !== "string" || secretString.length === 0) {
            console.error("secret has no SecretString");
            process.exit(3);
          }
          process.stdout.write(secretString);
        })().catch((err) => {
          console.error(`secret load failed: ${err.name}`);
          process.exit(4);
        });
      ')" || fail "Could not load the database secret from Secrets Manager. The \
task role needs secretsmanager:GetSecretValue on exactly this ARN."
      ;;
    '{'*)
      # A JSON secret document passed directly (ECS `secrets:` injection or a
      # local docker run). No Secrets Manager call is made, so this shape
      # needs no SDK and works with no AWS credentials at all.
      log "Parsing the inline JSON secret passed as DATABASE_SECRET_ARN."
      secret_json="$DATABASE_SECRET_ARN"
      ;;
    *)
      fail "DATABASE_SECRET_ARN is neither an AWS ARN nor a JSON document - \
refusing to guess what it is."
      ;;
  esac

  export DATABASE_USER DATABASE_PASSWORD
  DATABASE_USER="$(node -e '
    let secret;
    try {
      secret = JSON.parse(process.argv[1]);
    } catch (err) {
      process.exit(3);
    }
    if (typeof secret.username !== "string" || secret.username.length === 0) {
      process.exit(3);
    }
    process.stdout.write(secret.username);
  ' "$secret_json")" || fail "The database secret carries no usable username."
  DATABASE_PASSWORD="$(node -e '
    let secret;
    try {
      secret = JSON.parse(process.argv[1]);
    } catch (err) {
      process.exit(3);
    }
    if (typeof secret.password !== "string" || secret.password.length === 0) {
      process.exit(3);
    }
    process.stdout.write(secret.password);
  ' "$secret_json")" || fail "The database secret carries no usable password."
  unset secret_json
fi

# Fail closed when there still are no credentials after the bootstrap.
if [ -z "${DATABASE_USER:-}" ] || [ -z "${DATABASE_PASSWORD:-}" ]; then
  fail "No database credentials resolved. Pass DATABASE_SECRET_ARN (staging) or \
DATABASE_USER/DATABASE_PASSWORD (local testing). Refusing to run."
fi

# ---------------------------------------------------------------------------
# Verified TLS pre-flight.
# ---------------------------------------------------------------------------
# NODE_ENV=production forces verified TLS for every connection through
# src/utils/ssl.js. Refuse to run under a NODE_ENV that would relax that.
if [ "${NODE_ENV:-}" != "production" ]; then
  fail "NODE_ENV must be production (got '${NODE_ENV:-unset}'): src/utils/ssl.js \
would skip or weaken certificate verification. Refusing to run."
fi
if [ "${DATABASE_SSL:-}" = "false" ]; then
  fail "DATABASE_SSL=false is forbidden: TLS verification is not optional for \
a migration task. Refusing to run."
fi
if [ ! -f src/certs/rds-us-east-1-bundle.pem ]; then
  fail "The RDS trust bundle (src/certs/rds-us-east-1-bundle.pem) is missing \
from the image; the server certificate could not be verified. Refusing to run."
fi
log "Verified TLS is enforced (NODE_ENV=production, RDS bundle present)."

log "Applying pending migrations to ${DATABASE_HOST}:${DATABASE_PORT:-5432} \
database ${DATABASE_NAME:-streetlives}"

# exec, so sequelize-cli replaces the shell under tini and receives signals.
exec npx sequelize-cli db:migrate
