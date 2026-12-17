# STREET-39: one-off Fargate migration task image.
#
# This image exists because the deployed Lambda zip cannot run migrations: it
# has no sequelize/ directory, no src/, and only the prod dependency tree
# (no sequelize-cli, no babel register, no uuid). Historical migrations import
# src/models and src/services/data-changes, require() two JSON datasets that
# sit next to them, read map.geojson next to themselves, and the taxonomy
# migrations create/update rows through data-changes.js - so the migrator
# needs the whole src tree plus BOTH the prod and dev dependency trees.
#
# Every file the migrations reference was verified to live inside the repo
# (see docker/migrator/README.md for the audit): sequelize/ (including the
# two .json datasets and the LFS-tracked map.geojson), src/ (models,
# services, utils, certs), .sequelizerc, babel.config.js, package(-lock).json.
# Nothing outside the repository is needed at image build time; two historical
# migrations additionally fetch public NYC open-data datasets over HTTPS at
# run time, which the Fargate task's security group permits.
#
# It is a migration runner, not a deploy: the container's own entrypoint
# refuses to do anything unless it can reach the database with verified TLS.
# Nothing here ever talks to Lambda, ECS deploys, or reads any secret besides
# the database one - and it never disables certificate verification.

# Build context is the repository root (the workflow builds with
#   docker build -f docker/migrator/Dockerfile --build-arg SOURCE_COMMIT=<sha> .
# ) so `COPY package*.json` picks up the lockfile that matches the commit being
# built, and the migrations' own data files travel with sequelize/.

# -----------------------------------------------------------------------------
# Stage 1: install dependencies (prod + dev) from the lockfile.
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim AS deps

WORKDIR /app

# The secrets-manager SDK is needed at runtime by the entrypoint's credential
# bootstrap (docker/migrator/entrypoint.sh), but this branch's package.json
# does not yet list it - the open artifact-publisher PR adds it for the Lambda
# handler. Installing it --no-save keeps package.json/package-lock.json
# untouched while matching the SDK generation the lockfile already pins for
# the other @aws-sdk packages: the version is pinned EXACTLY (3.812.0), not
# a caret range, because a caret silently floats to the SDK's newest 3.x at
# build time - which resolved to a client whose own dependency tree was not
# yet fully published (ETARGET on @aws-sdk/credential-provider-sso during the
# first publish attempts; the AWS SDK publishes dozens of packages in waves).
# An exact pin keeps the container and the Lambda on one SDK family and makes
# the build reproducible.
# --ignore-scripts because no installed package needs its
# lifecycle hooks (and `pre-commit` would otherwise try to touch git config).
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && npm install --ignore-scripts --no-save --no-audit --no-fund \
    @aws-sdk/client-secrets-manager@3.812.0

# -----------------------------------------------------------------------------
# Stage 2: the runtime image.
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim

# tini gives the container a real init: pid 1 reaps the zombie sequelize-cli
# children a killed run leaves behind, and forwards SIGTERM so a stopped task
# interrupts a hung migration instead of lingering.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production

# The commit this image was built from, recorded on the image itself so a
# running task stays traceable to its source after the mutable tags move.
ARG SOURCE_COMMIT
LABEL org.opencontainers.image.revision="${SOURCE_COMMIT}" \
      org.opencontainers.image.source="https://github.com/streetlives/streetlives-api"

# Everything the migrations and the CLI need at runtime:
#   - installed node_modules (prod AND dev deps: sequelize-cli, @babel/register,
#     uuid)
#   - package.json (npx resolves the local sequelize-cli through it)
#   - .sequelizerc / babel.config.js (the CLI resolves its config and registers
#     babel from the cwd; a project-wide babel config is required because the
#     CLI loads src/utils/ssl.js from outside its own package)
#   - sequelize/ (config + migrations + the JSON/GeoJSON data files they read)
#   - src/ (models, services, utils; src/utils/ssl.js reads the RDS trust
#     bundle from src/certs/)
#   - docker/migrator/entrypoint.sh
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY .sequelizerc babel.config.js ./
COPY sequelize ./sequelize
COPY src ./src
COPY docker/migrator/entrypoint.sh /usr/local/bin/entrypoint.sh

# Non-root, and the runtime tree owned by root so the migration process cannot
# rewrite its own code or dependencies mid-run. UID 1001: the base image's
# own `node` user already holds 1000. HOME is explicit: without it
# npx looks for a cache under the (unwritable) /app and fails.
RUN chmod 555 /usr/local/bin/entrypoint.sh \
  && chown -R root:root /app \
  && chmod -R a-w /app \
  && useradd --uid 1001 --create-home --shell /usr/sbin/nologin migrator

ENV HOME=/home/migrator

USER migrator

# Fargate one-off task: no long-running server; the entrypoint bootstraps DB
# credentials, enforces verified TLS, and execs sequelize-cli under tini.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
