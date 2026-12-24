// node:http2 stub for the jest moduleNameMapper (^node:(.+)$ ->
// test/support/node-builtins/$1.js). The @smithy HTTP handler stack (pulled
// in by @aws-sdk/client-secrets-manager) imports node:http2 inside its
// request handlers, which no unit or integration test ever exercises. A
// re-export of the core module keeps resolution happy without binding real
// sockets. Mirrors the sibling stubs (https.js, fs.js, crypto.js, ...).
//
// Upgrading jest removes the need for the whole directory (see
// test/support/jest-resolver.js).
module.exports = require('http2');
