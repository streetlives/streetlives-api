import awsServerlessExpress from 'aws-serverless-express';

const binaryMimeTypes = [
  'application/javascript',
  'application/json',
  'application/octet-stream',
  'application/xml',
  'font/eot',
  'font/opentype',
  'font/otf',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'text/comma-separated-values',
  'text/css',
  'text/html',
  'text/javascript',
  'text/plain',
  'text/text',
  'text/xml',
];

// `src/config.js` captures the database environment at import time, so this
// module may not import `src/app` (and transitively the config) until any
// Secrets Manager bootstrap below has populated process.env. That is why the
// server is created lazily inside the handler rather than at module top level,
// and why the SDK client is loaded with require() rather than imported: the
// SDK never loads at all for deployments that do not opt in.
//
// The two state caches are per execution environment (per Lambda container):
// - secretPromise holds the in-flight load, so concurrent invocations during a
//   cold start share one Secrets Manager call, and on success it stays
//   resolved as the cached state; a failure is cleared so the next invocation
//   can retry.
// - server is the aws-serverless-express server, created once per environment.
let secretPromise = null;
let server = null;

// A Secrets Manager load or an otherwise unhandled bootstrap failure becomes
// this response rather than an unhandled rejection Lambda would log as an
// unattributable crash. Failures are not cached (loadSecret clears the
// in-flight promise on error), so the next invocation retries the load.
const errorResponse = secretArn => ({
  statusCode: 500,
  // API Gateway proxy-integration shape: a JSON string body. The ARN is
  // configuration, not secret material, so naming it is safe and makes the
  // failure actionable without a CloudWatch logs trip.
  body: JSON.stringify({
    error: 'InternalServerError',
    message: 'Database credentials could not be loaded',
    secretArn: secretArn || null,
  }),
});

// An RDS-managed Secrets Manager secret is a JSON document whose `username`
// and `password` members are the database credentials. DATABASE_HOST is
// deliberately not taken from the secret: it stays exactly as configured in
// the environment (the RDS Proxy endpoint).
//
// The names double as the error class logged on failure. The Error *message*
// is never logged: V8's JSON parse errors quote a fragment of the input, and
// a fragment of a secret is secret material.
const invalidSecretError = (name) => {
  const err = new Error(name);
  err.name = name;
  return err;
};

const applySecret = (secretString) => {
  let secret;
  try {
    secret = JSON.parse(secretString);
  } catch (err) {
    throw invalidSecretError('InvalidSecretJson');
  }

  const { username, password } = secret || {};
  if (typeof username !== 'string' || username.length === 0
    || typeof password !== 'string' || password.length === 0) {
    // Fail closed: a secret without usable credentials must never half-apply.
    throw invalidSecretError('InvalidSecretCredentials');
  }

  // Existing environment variables win, so deployments that already pass
  // DATABASE_USER/DATABASE_PASSWORD keep behaving exactly as before.
  if (process.env.DATABASE_USER === undefined) process.env.DATABASE_USER = username;
  if (process.env.DATABASE_PASSWORD === undefined) process.env.DATABASE_PASSWORD = password;
};

// Lazily resolve (and memoize) the per-environment secret load. Concurrent
// invocations share the in-flight promise; only a successful load is cached,
// so a failed one is retried on the next invocation.
const loadSecret = (secretArn) => {
  if (!secretPromise) {
    secretPromise = (async () => {
      /* eslint-disable global-require, import/no-unresolved */
      const { SecretsManagerClient, GetSecretValueCommand } =
        require('@aws-sdk/client-secrets-manager');
      /* eslint-enable global-require, import/no-unresolved */
      const client = new SecretsManagerClient({});
      const response = await client.send(new GetSecretValueCommand({ SecretId: secretArn }));
      const secretString = response && response.SecretString;
      if (typeof secretString !== 'string' || secretString.length === 0) {
        // A binary-only secret is not a shape this handler knows how to apply.
        throw invalidSecretError('SecretHasNoSecretString');
      }
      applySecret(secretString);
    })().catch((err) => {
      // Drop the cache entry on failure so the next invocation retries rather
      // than serving 500s forever. Log only the error class: CodeQL treats any
      // process.env-derived value (DATABASE_SECRET_ARN included) as sensitive
      // for logging, and the ARN is already available in the 500 response
      // body, the function's environment configuration, and CloudTrail.
      secretPromise = null;
      /* eslint-disable no-console */
      console.error(`lambda: database secret could not be loaded: ${err.name}`);
      /* eslint-enable no-console */
      throw err;
    });
  }
  return secretPromise;
};

const createServer = () => {
  if (!server) {
    // Imported here, not at the top, so the config's import-time env capture
    // happens after the secret (if any) has been applied.
    /* eslint-disable global-require, import/no-unresolved */
    const app = require('./app').default;
    /* eslint-enable global-require, import/no-unresolved */
    server = awsServerlessExpress.createServer(app, null, binaryMimeTypes);
  }
  return server;
};

// aws-serverless-express 3.x proxy() is callback-shaped: it completes every
// request by calling the legacy context.succeed() - its ONLY completion
// mechanism, three call sites, no context.fail - and its return value is the
// http.Server object, not a response or promise. That was harmless on Node
// runtimes that honored the legacy context methods and ignored a handler's
// non-promise return value, which is every runtime before the nodejs18.x
// sandbox patch that rolled out as nodejs:18.v106 on 2026-12-18 (observed:
// old staging 502ing on every request from cold-started sandboxes, the
// handler's return value serialized as the response - a raw http.Server
// dump; warm containers on pre-v106 sandboxes kept serving 200s, which is
// the only reason production is still up).
//
// On the patched runtime the returned value wins, so returning proxy()'s
// Server object makes Lambda answer with a Server dump and API Gateway
// return 502. The fix is to never return proxy()'s value: resolve a promise
// when the library calls context.succeed, which it still does on both
// runtime generations. The real context object is handed to the library
// unchanged apart from the overridden succeed - its JSON.stringify shape
// (the x-apigateway-context header) is identical, since JSON.stringify
// drops the function property either way.
const proxyResponse = (server, event, context) => new Promise((resolve) => {
  context.succeed = resolve;
  // The Server object proxy() returns is deliberately dropped: the promise
  // above is the handler's completion from here on.
  awsServerlessExpress.proxy(server, event, context);
});

exports.handler = async (event, context) => {
  const secretArn = process.env.DATABASE_SECRET_ARN;
  try {
    if (secretArn) await loadSecret(secretArn);
    return await proxyResponse(createServer(), event, context);
  } catch (err) {
    return errorResponse(secretArn);
  }
};
