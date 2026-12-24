// node:https stub for the jest moduleNameMapper (^node:(.+)$ ->
// test/support/node-builtins/$1.js). The real builtin is only needed at
// runtime - the @aws-sdk packages import it inside their HTTP handlers,
// which no unit or integration test ever exercises - so a re-export of the
// core module's named exports keeps resolution happy without binding any
// real sockets. Mirrors the sibling stubs (fs.js, crypto.js, ...).
//
// Upgrading jest removes the need for the whole directory (see
// test/support/jest-resolver.js).
module.exports = require('https');
