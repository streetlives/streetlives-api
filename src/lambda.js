import serverlessExpress from '@codegenie/serverless-express';

// Response content types the API Gateway integration expects to arrive
// base64-encoded. Matched exactly, parameters stripped, which preserves the
// rule the 2019 aws-serverless-express applied. Deliberately not passed as
// binarySettings.contentTypes: that option compiles each entry into an
// unescaped regex, so a type like image/svg+xml would never match itself.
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
// proxy handler is created lazily inside the handler rather than at module top
// level, and why the SDK client is loaded with require() rather than
// imported: the SDK never loads at all for deployments that do not opt in.
//
// The two state caches are per execution environment (per Lambda container):
// - secretPromise holds the in-flight load, so concurrent invocations during
//   a cold start share one Secrets Manager call, and on success it stays
//   resolved as the cached state; a failure is cleared so the next invocation
//   can retry.
// - proxyHandler is the configured serverless proxy, created once per
//   environment.
let secretPromise = null;
let proxyHandler = null;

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
      // than serving 500s forever. Log only the error class: CodeQL treats
      // any process.env-derived value (DATABASE_SECRET_ARN included) as
      // sensitive for logging, and the ARN is already available in the 500
      // response body, the function's environment configuration, and
      // CloudTrail.
      secretPromise = null;
      /* eslint-disable no-console */
      console.error(`lambda: database secret could not be loaded: ${err.name}`);
      /* eslint-enable no-console */
      throw err;
    });
  }
  return secretPromise;
};

const createProxyHandler = () => {
  if (!proxyHandler) {
    // Imported here, not at the top, so the config's import-time env capture
    // happens after the secret (if any) has been applied.
    /* eslint-disable global-require, import/no-unresolved */
    const app = require('./app').default;
    /* eslint-enable global-require, import/no-unresolved */
    proxyHandler = serverlessExpress({
      app,
      binarySettings: {
        // Exact content-type match, mirroring the 2019 library's rule (see
        // binaryMimeTypes above for why this is not binarySettings.contentTypes).
        isBinary: ({ headers }) => {
          const contentType = (headers['content-type'] || '').split(';')[0];
          return binaryMimeTypes.includes(contentType);
        },
      },
    });
  }
  return proxyHandler;
};

// Why this library: the nodejs18.x sandbox patch rolled out as
// nodejs:18.v106 on 2026-12-18 made a handler's returned value the
// invocation's response, which broke the 2019 aws-serverless-express twice.
// Its proxy() completes every request through the legacy context.succeed()
// and returns the Node http.Server object, so an async handler answered API
// Gateway with a serialized Server dump (the staging 502s); bridging
// completion by overriding context.succeed did not help either - the patched
// runtime no longer routes legacy context methods back into an async
// handler's result, so those requests hung past API Gateway's 29s
// integration timeout (the staging 504s after #292).
//
// @codegenie/serverless-express - the maintained fork that the deprecated
// @vendia/serverless-express package now merely re-exports - is
// promise-native: configure() returns a handler that resolves with the API
// Gateway proxy response, and completing a request involves no legacy
// context method, no socket hop and no return-value convention.
exports.handler = async (event, context) => {
  const secretArn = process.env.DATABASE_SECRET_ARN;
  try {
    if (secretArn) await loadSecret(secretArn);
    return createProxyHandler()(event, context);
  } catch (err) {
    return errorResponse(secretArn);
  }
};
