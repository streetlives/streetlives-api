/**
 * @jest-environment node
 */

// Unit tests for src/lambda.js's opt-in database-secret bootstrap. Both the
// Secrets Manager SDK and aws-serverless-express are mocked, so no network is
// touched and - crucially - no real Express app, sequelize model or database
// is ever imported: src/app is an inert stub. With DATABASE_SECRET_ARN unset
// the handler must behave exactly as before: create the server on first use
// and proxy every event without any Secrets Manager work.

/* eslint-disable no-var */
var mockSend; // var is hoisted; the jest factory below assigns it lazily
var mockProxy;
var capturedEvent;
var capturedContext;
/* eslint-enable no-var */

jest.mock('@aws-sdk/client-secrets-manager', () => {
  mockSend = jest.fn();
  return {
    SecretsManagerClient: jest.fn(() => ({ send: mockSend })),
    GetSecretValueCommand: jest.fn(input => ({ input })),
  };
});

jest.mock('aws-serverless-express', () => {
  mockProxy = jest.fn((server, event, context) => {
    capturedEvent = event;
    capturedContext = context;
    // The real proxy() completes the request through the legacy
    // context.succeed (its only completion mechanism) and returns the
    // http.Server object - which the handler must NOT return (see
    // src/lambda.js for the runtime-patch story). Emulating both halves
    // pins the contract this suite exists to guard.
    context.succeed({ proxied: true, server });
  });
  return {
    createServer: jest.fn(app => ({ createdWith: app })),
    proxy: mockProxy,
  };
});

// src/app is mocked as an inert object: the real one would pull in express
// middleware, routes, sequelize models and - through src/config - the
// database environment. The handler under test only passes it through.
jest.mock('../../src/app', () => ({ __esModule: true, default: { stubApp: true } }));

const APP_STUB = { stubApp: true };
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:804253134887:secret:staging/db-abc123';

// test/env.js (jest setupFiles) pre-sets DATABASE_USER/DATABASE_HOST for the
// integration suite, so every test snapshots and clears these to start from
// the environment a fresh Lambda container would see.
const ENV_KEYS = [
  'DATABASE_SECRET_ARN',
  'DATABASE_USER',
  'DATABASE_PASSWORD',
  'DATABASE_HOST',
];
const savedEnv = {};

let lambda;
let sdk;

const setSecretResponse = secretString =>
  mockSend.mockResolvedValueOnce({ SecretString: secretString });

beforeEach(() => {
  ENV_KEYS.forEach((key) => {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  });
  jest.resetModules();

  // src/lambda requires the SDK lazily (first ARN-tagged invocation only),
  // so the jest factory that assigns mockSend has not run yet at this point.
  // Requiring the mock module here forces a fresh factory run - and therefore
  // a fresh mockSend - before any test body configures it.
  /* eslint-disable global-require */
  sdk = require('@aws-sdk/client-secrets-manager');
  lambda = require('../../src/lambda');
  /* eslint-enable global-require */
});

afterEach(() => {
  ENV_KEYS.forEach((key) => {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  });
});

describe('lambda handler with DATABASE_SECRET_ARN unset', () => {
  it('proxies the event without any Secrets Manager work', async () => {
    const result = await lambda.handler({ path: '/' }, { awsRequestId: 'r1' });

    expect(mockSend).not.toHaveBeenCalled();
    // Not even a client was constructed - the opt-in costs nothing when off.
    expect(sdk.SecretsManagerClient).not.toHaveBeenCalled();
    expect(mockProxy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ proxied: true, server: { createdWith: APP_STUB } });
    expect(capturedEvent).toEqual({ path: '/' });
    // The library receives the real context with succeed overridden to the
    // promise resolver - everything else passes through untouched.
    expect(capturedContext.awsRequestId).toBe('r1');
    expect(typeof capturedContext.succeed).toBe('function');
  });

  it('creates the server once and reuses it across invocations', async () => {
    await lambda.handler({ path: '/' }, {});
    await lambda.handler({ path: '/locations' }, {});

    expect(mockProxy).toHaveBeenCalledTimes(2);
    expect(mockProxy.mock.calls[0][0]).toBe(mockProxy.mock.calls[1][0]);
  });
});

describe('lambda handler with DATABASE_SECRET_ARN set', () => {
  beforeEach(() => {
    process.env.DATABASE_SECRET_ARN = SECRET_ARN;
  });

  it('loads the secret with that ARN, populates the env, then proxies', async () => {
    setSecretResponse(JSON.stringify({
      username: 'dbuser',
      password: 'dbpass',
      // RDS-managed secrets carry the instance's host too. It must be
      // ignored: DATABASE_HOST stays exactly as configured (the RDS Proxy
      // endpoint), and here that means unset.
      host: 'db.example.internal',
      port: 5432,
      engine: 'postgres',
    }));

    const result = await lambda.handler({ path: '/' }, {});

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].input).toEqual({ SecretId: SECRET_ARN });
    expect(process.env.DATABASE_USER).toBe('dbuser');
    expect(process.env.DATABASE_PASSWORD).toBe('dbpass');
    expect(process.env.DATABASE_HOST).toBe(undefined);
    expect(result).toEqual({ proxied: true, server: { createdWith: APP_STUB } });
  });

  it('reuses the cached secret and server on subsequent invocations', async () => {
    setSecretResponse(JSON.stringify({ username: 'dbuser', password: 'dbpass' }));

    await lambda.handler({ path: '/' }, {});
    await lambda.handler({ path: '/locations' }, {});

    // One SDK call across both invocations, and the same server object.
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockProxy).toHaveBeenCalledTimes(2);
    expect(mockProxy.mock.calls[0][0]).toBe(mockProxy.mock.calls[1][0]);
  });

  it('shares one in-flight SDK call across concurrent first invocations', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const secretJson = JSON.stringify({ username: 'dbuser', password: 'dbpass' });
    mockSend.mockImplementationOnce(() => gate.then(() => ({ SecretString: secretJson })));

    // Three invocations while the single SDK call is still pending. The
    // handler assigns its in-flight promise synchronously, so by the time
    // the second and third invocations run, the first call is already being
    // shared - none of them may start a second Secrets Manager request.
    const calls = [
      lambda.handler({ path: '/a' }, {}),
      lambda.handler({ path: '/b' }, {}),
      lambda.handler({ path: '/c' }, {}),
    ];

    expect(mockSend).toHaveBeenCalledTimes(1);

    release();
    const results = await Promise.all(calls);

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockProxy).toHaveBeenCalledTimes(3);
    // All three proxied through the same, single server.
    expect(mockProxy.mock.calls[0][0]).toBe(mockProxy.mock.calls[1][0]);
    expect(mockProxy.mock.calls[1][0]).toBe(mockProxy.mock.calls[2][0]);
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    expect(process.env.DATABASE_USER).toBe('dbuser');
  });

  it.each([
    ['missing username', JSON.stringify({ password: 'dbpass' }), 'InvalidSecretCredentials'],
    ['missing password', JSON.stringify({ username: 'dbuser' }), 'InvalidSecretCredentials'],
    ['empty username', JSON.stringify({ username: '', password: 'dbpass' }),
      'InvalidSecretCredentials'],
    ['empty password', JSON.stringify({ username: 'dbuser', password: '' }),
      'InvalidSecretCredentials'],
    ['non-string username', JSON.stringify({ username: 42, password: 'dbpass' }),
      'InvalidSecretCredentials'],
    ['binary-only secret (no SecretString)', undefined, 'SecretHasNoSecretString'],
    ['secret that is not JSON', 'not-json{', 'InvalidSecretJson'],
  ])('answers 500 and applies nothing (%s)', async (label, secretString, errorName) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSend.mockResolvedValueOnce({ SecretString: secretString });

    const result = await lambda.handler({ path: '/' }, {});

    expect(result.statusCode).toBe(500);
    expect(result.body).toContain('InternalServerError');
    // The ARN is configuration, not secret material - it may (and should)
    // appear so the failure is actionable without a CloudWatch trip.
    expect(result.body).toContain(SECRET_ARN);
    // No credentials were half-applied...
    expect(process.env.DATABASE_USER).toBe(undefined);
    expect(process.env.DATABASE_PASSWORD).toBe(undefined);
    // ...and no server was created, so nothing downstream ran.
    expect(mockProxy).not.toHaveBeenCalled();
    // The log names the error class only: CodeQL taints every
    // process.env-derived value (the ARN included) as sensitive for logging,
    // and the ARN is already in the 500 body, the function env config, and
    // CloudTrail. A JSON parse error's message would quote a fragment of
    // the secret, so the message is never logged - and the test secret's
    // material must not be in there either.
    expect(consoleError).toHaveBeenCalledTimes(1);
    const logged = consoleError.mock.calls[0][0];
    expect(logged).toContain(errorName);
    expect(logged).not.toContain('dbpass');
    expect(logged).not.toContain('dbuser');
    expect(logged).not.toContain('not-json');
    consoleError.mockRestore();
  });

  it('never puts secret material in the 500 response body', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSend.mockResolvedValueOnce({
      SecretString: JSON.stringify({ password: 's3cret-password' }),
    });

    const result = await lambda.handler({ path: '/' }, {});

    expect(result.statusCode).toBe(500);
    expect(result.body).not.toContain('s3cret-password');
    expect(result.body).not.toContain('dbuser');
    expect(JSON.parse(result.body)).toEqual({
      error: 'InternalServerError',
      message: 'Database credentials could not be loaded',
      secretArn: SECRET_ARN,
    });
    consoleError.mockRestore();
  });

  it('answers 500 on SDK failure, and retries the SDK on the next invocation', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const throttled = Object.assign(
      new Error('request throttled'),
      { name: 'ThrottlingException' },
    );
    mockSend.mockRejectedValueOnce(throttled);

    const failed = await lambda.handler({ path: '/' }, {});

    expect(failed.statusCode).toBe(500);
    expect(JSON.parse(failed.body).secretArn).toBe(SECRET_ARN);
    expect(mockSend).toHaveBeenCalledTimes(1);
    // The failure log names the error class only - never the ARN (CodeQL
    // taints process.env values in logs), never secret material or the
    // SDK's response. The 500 body keeps the ARN for attribution.
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0][0]).toContain('ThrottlingException');
    expect(consoleError.mock.calls[0][0]).not.toContain('s3cret');
    consoleError.mockRestore();

    // The failure was not cached: the next invocation retries and succeeds.
    setSecretResponse(JSON.stringify({ username: 'dbuser', password: 'dbpass' }));
    const result = await lambda.handler({ path: '/' }, {});

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ proxied: true, server: { createdWith: APP_STUB } });
    expect(process.env.DATABASE_USER).toBe('dbuser');
    expect(process.env.DATABASE_PASSWORD).toBe('dbpass');
  });

  it('lets pre-set DATABASE_USER/DATABASE_PASSWORD win over the secret', async () => {
    process.env.DATABASE_USER = 'from-env';
    process.env.DATABASE_PASSWORD = 'also-from-env';
    setSecretResponse(JSON.stringify({ username: 'dbuser', password: 'dbpass' }));

    await lambda.handler({ path: '/' }, {});

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(process.env.DATABASE_USER).toBe('from-env');
    expect(process.env.DATABASE_PASSWORD).toBe('also-from-env');
  });
});
