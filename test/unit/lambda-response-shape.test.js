/**
 * @jest-environment node
 */

// The 2026-12-18 nodejs:18.v106 runtime patch made a handler's returned
// value the invocation's response. The legacy aws-serverless-express
// completed requests only through context.succeed() and returned the Node
// http.Server object, so the old handler shape answered every invocation
// with a serialized Server dump (new staging's first release smoked as
// exactly that: a JSON body starting {"requestTimeout":300000,...}).
//
// lambda-secret-loading.test.js mocks the proxy library, so it cannot catch
// this class of bug. This test runs the REAL library in a subprocess - no
// jest module mocks, no moduleNameMapper - invokes the exported handler
// with an API Gateway proxy v1 event, and asserts the resolved value is a
// proxy response object (statusCode/body), not a Server dump. The request
// itself fails fast with ECONNREFUSED (no database), which is fine: a 500
// response still proves the response travelled the promise chain.

const { execFileSync } = require('child_process');
const path = require('path');

const BOOT_SCRIPT = `
require('@babel/register')({ only: [require('path').resolve('src')] });
const { handler } = require('./src/lambda');
const event = {
  path: '/taxonomy',
  httpMethod: 'GET',
  headers: {},
  queryStringParameters: null,
  requestContext: { identity: {} },
  body: null,
  isBase64Encoded: false,
};
Promise.resolve(handler(event, { awsRequestId: 'shape-test' })).then((r) => {
  const dump = JSON.stringify({
    statusCode: typeof r.statusCode,
    hasBody: typeof r.body === 'string',
    serverDumpKeys: ['_pipeName', '_events', '_connections'].filter((k) => k in r),
  });
  console.log('SHAPE ' + dump);
  process.exit(0);
}).catch((e) => {
  console.log('SHAPE ' + JSON.stringify({ threw: e.message }));
  process.exit(0);
});
`;

describe('the Lambda handler resolves with a proxy response', () => {
  test('the real library delivers statusCode/body, never a Server dump', () => {
    const stdout = execFileSync(process.execPath, ['-e', BOOT_SCRIPT], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, NODE_ENV: 'test' },
      encoding: 'utf8',
    });

    const line = stdout.split('\n').find(l => l.startsWith('SHAPE '));
    expect(line).toBeDefined();
    const shape = JSON.parse(line.slice('SHAPE '.length));

    // A proxy response: numeric statusCode, string body.
    expect(shape.statusCode).toBe('number');
    expect(shape.hasBody).toBe(true);
    // Not a serialized http.Server - the v106 failure mode.
    expect(shape.serverDumpKeys).toEqual([]);
  }, 60000);
});
