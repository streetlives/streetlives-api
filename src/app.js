import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import morgan from 'morgan';
import { getCurrentInvoke } from '@codegenie/serverless-express';
import setupRoutes from './routes';
import { isPhotoUpload } from './utils/photo-upload-path';
import { PHOTO_REQUEST_LIMIT_BYTES } from './controllers/validation/locations';

const app = express();

app.use(morgan('dev'));

app.use(cors());

// Only the location-photo upload may exceed body-parser's 100KB default. A
// route-level parser would be too late - the app-level one runs first and
// would 413 before the route is matched - so the limit is chosen here, per
// request. The ceiling sits above the configured decoded cap, so an upload a
// little over that gets a clean 400 naming the limit rather than an opaque 413.
const defaultJsonParser = bodyParser.json();
const photoJsonParser = bodyParser.json({ limit: PHOTO_REQUEST_LIMIT_BYTES });
app.use((req, res, next) =>
  (isPhotoUpload(req) ? photoJsonParser : defaultJsonParser)(req, res, next));

app.use(bodyParser.urlencoded({ extended: true }));

if (process.env.NODE_ENV !== 'test') {
  // The old aws-serverless-express/middleware eventContext() attached the
  // Lambda event and context to req.apiGateway, which getUser
  // (Cognito claims), changeFeedAuth (authorizer) and getClientIp
  // (sourceIp) all read. Its maintained fork does not ship a middleware
  // subpath, so this attaches the same shape from the fork's
  // getCurrentInvoke().
  app.use((req, res, next) => {
    const { event, context } = getCurrentInvoke();
    req.apiGateway = { event, context };
    // The fork also attaches the event's sourceIp as an OWN `ip` property
    // on the request. Express defines `ip` as a getter-only accessor on its
    // request prototype, and this repo's validation pattern
    // (Joi.validate(req, schema), allowUnknown) shallow-copies the request's
    // own enumerable keys - an own `ip` makes that copy throw
    // "Cannot set property ip ... which has only a getter" on every
    // validated route. Delete it: req.ip then resolves through Express's
    // getter to the same address, because the request's synthetic socket
    // carries the sourceIp as its remoteAddress.
    delete req.ip;
    next();
  });
}

// Kept for the case where the dispatcher above skipped a request with no body:
// body-parser short-circuits once req._body is set, so this re-parses nothing.
app.use(bodyParser.json());

setupRoutes(app);

export default app;
