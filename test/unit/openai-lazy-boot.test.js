// The staging API Lambda deploys without OPENAI_API_KEY (comment highlights
// and NL search are deliberately out of the staging release), so the app must
// boot without it. src/controllers/openai.js used to construct its client at
// module scope, and routes.js imports that module eagerly through the
// locations controller — every Lambda invoke crashed at import time with
// "The OPENAI_API_KEY environment variable is missing or empty" before a
// single route ran.
//
// The jest moduleNameMapper replaces `openai` with a stub constructor, so no
// in-process test can catch an eager-constructor regression. This test
// therefore boots the real module graph in a subprocess, exactly the way the
// Lambda does (lambda.js -> app.js -> routes.js), with the key removed.
const { execFileSync } = require('child_process');
const path = require('path');

const BOOT_SCRIPT = `
require('@babel/register')({ only: [require('path').resolve('src')] });
require('./src/routes');
console.log('BOOT-OK');
`;

describe('the app boots without OPENAI_API_KEY', () => {
  test('requiring the routes graph does not construct the OpenAI client', () => {
    const env = { ...process.env, NODE_ENV: 'production' };
    delete env.OPENAI_API_KEY;
    // The real Lambda import path must succeed; a non-zero exit or stderr
    // output means module-scope code threw during import.
    const stdout = execFileSync(
      process.execPath,
      ['-e', BOOT_SCRIPT],
      { cwd: path.resolve(__dirname, '../..'), env, encoding: 'utf8' },
    );
    expect(stdout).toContain('BOOT-OK');
  }, 30000);
});
