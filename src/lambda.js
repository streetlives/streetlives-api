import awsServerlessExpress from 'aws-serverless-express';
import app from './app';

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
const server = awsServerlessExpress.createServer(app, null, binaryMimeTypes);

// aws-serverless-express 3.x proxy() is callback-shaped: it completes every
// request by calling the legacy context.succeed() - its ONLY completion
// mechanism - and its return value is the http.Server object, not a response
// or promise. That was harmless on Node runtimes that honored the legacy
// context methods and ignored a handler's non-promise return value, which is
// every runtime before the nodejs18.x sandbox patch that rolled out as
// nodejs:18.v106 on 2026-12-18: on the patched runtime the returned value
// wins, so returning proxy()'s Server object makes Lambda answer with a
// serialized Server dump and API Gateway return 502 for every request.
// Old staging hit this on 2026-12-18 (every cold-started sandbox 502ing;
// production stayed up only because its containers were warm on pre-v106
// sandboxes). The fix is to never return proxy()'s value: resolve a promise
// when the library calls context.succeed, which it still does on both
// runtime generations. The real context object is handed to the library
// unchanged apart from the overridden succeed - its JSON.stringify shape
// (the x-apigateway-context header the app middleware restores from) is
// identical, since JSON.stringify drops the function property either way.
const proxyResponse = (event, context) => new Promise((resolve) => {
  context.succeed = resolve;
  awsServerlessExpress.proxy(server, event, context);
});

exports.handler = async (event, context) => proxyResponse(event, context);
