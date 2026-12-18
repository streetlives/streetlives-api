// Valkey response cache for GET /locations-by-slug/:slug (issue streetlives/yourpeer.nyc#741).
//
// Three rules shape everything here:
//
// 1. The cache is an optimisation, never a dependency. Every failure - cache off, not connected
//    yet, timed out, unreachable - falls through to Postgres, and nothing in this module throws.
//    A read waits at most CACHE_COMMAND_TIMEOUT_MS per command, and skips the cache outright
//    while the client isn't connected, so an outage costs no latency.
//
// 2. Entries don't expire (unless CACHE_TTL_SECONDS is set). A cached location stays until a
//    write touches it: src/services/location-cache-invalidation.js works out which locations
//    each committed write affected and calls invalidateLocationSlugs for their slugs. The one
//    time-based exception is a holiday schedule, which drops out of the response the day after
//    its valid_to, so the caller passes that moment as the entry's expiry.
//
// 3. A response read from Postgres before a write commits must never be stored after that
//    write's invalidation - with no TTL it would then be served until the next edit. Each entry
//    has a token next to it: a random value, never reused. A reader gets the token before
//    querying Postgres, and stores only if it is still there unchanged. Invalidation and flushing
//    delete the entry and its token in one DEL, so neither can outlive the other, and a reader
//    that started earlier holds a token that can never match again. An entry whose token is
//    missing is deleted rather than served. Reading and storing each run as one Lua script, so
//    they are atomic too.
//
//    A token starts with a short TTL, so requests for made-up slugs can't fill the cache, and
//    loses it once a response is stored. That also makes flushing safe: a stored entry's token
//    existed without a break from before its data was read, which is what SCAN needs to be
//    certain to return it.
//
// Keys are `locations:{<slug>}:body` and `locations:{<slug>}:token`. The braces are a hash tag:
// ElastiCache Serverless is a cluster, and a script or multi-key DEL may only touch one slot.
//
// Map pins (GET /locations?locationFieldsOnly=true) are cached too, under different rules: see
// "Map pins" below.
import { createHash, randomUUID } from 'crypto';
import { promisify } from 'util';
import zlib from 'zlib';
import Redis from 'ioredis';
import config from '../config';

// Anything longer is not a real slug; don't let arbitrary input become cache keys.
const MAX_SLUG_LENGTH = 256;
const TOKEN_SUFFIX = ':token';
const BODY_SUFFIX = ':body';
const TOKEN_PATTERN = `locations:*${TOKEN_SUFFIX}`;
// How long a request has to store its response. API Gateway gives up on one after 29 seconds.
const PENDING_TOKEN_TTL_SECONDS = 60;

const bodyKey = slug => `locations:{${slug}}${BODY_SUFFIX}`;
const tokenKey = slug => `locations:{${slug}}${TOKEN_SUFFIX}`;

// KEYS[1] body, KEYS[2] token. ARGV[1] a new token to use if there is none, ARGV[2] its TTL in
// seconds. Returns { body or nil, token }.
const READ_OR_ISSUE_TOKEN = `
local token = redis.call('GET', KEYS[2])
if token then return { redis.call('GET', KEYS[1]), token } end
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
return { false, ARGV[1] }
`;

// KEYS[1] body, KEYS[2] token. ARGV[1] the token the caller was given, ARGV[2] the body,
// ARGV[3] an absolute expiry in ms or '' for none. Returns 1 if stored.
const STORE_IF_CURRENT = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if ARGV[3] ~= '' then
  redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])
else
  redis.call('SET', KEYS[1], ARGV[2])
end
redis.call('PERSIST', KEYS[2])
return 1
`;

// Map pins. Unlike a location's page, a set of pins can change with almost any write: a location
// added, moved, closed or recategorised changes every search it appears in. So one token stands for
// all of them. Each stored response starts with the token it was stored under, and is served only
// while that token is current: dropping the token invalidates every set of pins in one command.
// Responses left behind are never served again, and expire after CACHE_PINS_TTL_SECONDS.
//
// KEYS[1] the token, KEYS[2] one search's pins. ARGV[1] a new token to use if there is none,
// ARGV[2] its TTL in seconds. Returns { pins or nil, token }.
const READ_PINS = `
local token = redis.call('GET', KEYS[1])
if not token then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
  return { false, ARGV[1] }
end
local stored = redis.call('GET', KEYS[2])
if stored and string.sub(stored, 1, #token) == token then
  return { string.sub(stored, #token + 1), token }
end
return { false, token }
`;

// KEYS[1] the token, KEYS[2] one search's pins. ARGV[1] the token the caller was given, ARGV[2]
// the compressed response, ARGV[3] its TTL in ms. Returns 1 if stored.
const STORE_PINS_IF_CURRENT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[1] .. ARGV[2], 'PX', ARGV[3])
redis.call('PERSIST', KEYS[1])
return 1
`;

let client = null;

const logError = (message, err) => {
  // eslint-disable-next-line no-console
  console.error(`cache: ${message}${err ? `: ${err.message}` : ''}`);
};

const getClient = () => {
  if (!config.cache.enabled) {
    return null;
  }
  if (!client) {
    // Created on first use and kept at module scope, so warm Lambda invocations reuse the
    // connection. A rediss:// URL turns on TLS, which ElastiCache Serverless requires.
    client = new Redis(config.cache.url, {
      keyPrefix: config.cache.keyPrefix,
      connectTimeout: config.cache.connectTimeoutMs,
      commandTimeout: config.cache.commandTimeoutMs,
      maxRetriesPerRequest: 1,
      // Fail a command at once while disconnected instead of queueing it until reconnection.
      enableOfflineQueue: false,
      retryStrategy: times => Math.min(times * 200, 5000),
    });
    client.defineCommand('readLocation', { numberOfKeys: 2, lua: READ_OR_ISSUE_TOKEN });
    client.defineCommand('storeLocationIfCurrent', { numberOfKeys: 2, lua: STORE_IF_CURRENT });
    client.defineCommand('readPins', { numberOfKeys: 2, lua: READ_PINS });
    client.defineCommand('storePinsIfCurrent', { numberOfKeys: 2, lua: STORE_PINS_IF_CURRENT });
    // Without a listener ioredis reports every failed reconnect as an unhandled error event.
    client.on('error', err => logError('connection error', err));
  }
  return client;
};

const waitUntilReady = (redis, timeoutMs) => {
  if (redis.status === 'ready') {
    return Promise.resolve(true);
  }
  if (redis.status === 'end') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onReady = () => {
      // eslint-disable-next-line no-use-before-define
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      redis.removeListener('ready', onReady);
      resolve(false);
    }, timeoutMs);
    redis.once('ready', onReady);
  });
};

// Resolves to a client that can serve commands, or null. Reads never wait for this - a request
// arriving while the connection is still being set up just skips the cache - but invalidation
// and flushing do.
const readyClient = async () => {
  const redis = getClient();
  if (!redis) {
    return null;
  }
  return (await waitUntilReady(redis, config.cache.connectTimeoutMs)) ? redis : null;
};

export const connect = async () => Boolean(await readyClient());

// The earlier of "now + CACHE_TTL_SECONDS" (when set) and the caller's own expiry, as ms or ''.
const effectiveExpiry = (expiresAt) => {
  const { ttlSeconds } = config.cache;
  const candidates = [
    ttlSeconds > 0 ? Date.now() + (ttlSeconds * 1000) : null,
    expiresAt ? expiresAt.getTime() : null,
  ].filter(value => value !== null);
  return candidates.length ? Math.min(...candidates) : '';
};

// Looks up the cached response for a slug. Returns { token, value }: `value` is the cached
// string or null; `token` is what to pass to setCachedLocationResponse on a miss, or null when
// the cache can't be used for this request (off, not connected, failing, or a slug too long to
// be real). Must be called before Postgres is queried - see rule 3.
export const getCachedLocationResponse = async (slug) => {
  const redis = getClient();
  if (!redis || redis.status !== 'ready' || String(slug).length > MAX_SLUG_LENGTH) {
    return { token: null, value: null };
  }
  try {
    const [value, id] = await redis.readLocation(
      bodyKey(slug),
      tokenKey(slug),
      randomUUID(),
      PENDING_TOKEN_TTL_SECONDS,
    );
    return { token: { slug, id }, value };
  } catch (err) {
    logError('read failed', err);
    return { token: null, value: null };
  }
};

// Stores a response under a token from getCachedLocationResponse, unless the slug was
// invalidated since. `expiresAt` (a Date, optional) is when the response stops being right on
// its own. Awaited by callers: Lambda freezes the process once the response is sent, and an
// unawaited write could be lost. Resolves to whether it was stored.
export const setCachedLocationResponse = async (token, value, expiresAt = null) => {
  const redis = getClient();
  if (!redis || !token) {
    return false;
  }
  const expiry = effectiveExpiry(expiresAt);
  if (expiry !== '' && expiry <= Date.now()) {
    return false;
  }
  try {
    const stored = await redis.storeLocationIfCurrent(
      bodyKey(token.slug),
      tokenKey(token.slug),
      token.id,
      value,
      String(expiry),
    );
    return stored === 1;
  } catch (err) {
    logError('write failed', err);
    return false;
  }
};

// Deletes [body key, token key] pairs, each pair in a single DEL so it goes together or not at
// all (rule 3). Not one DEL for everything, because a cluster refuses keys in different slots.
// Tries every pair, then throws the first error if any failed.
const dropEntries = async (redis, pairs) => {
  const pipeline = redis.pipeline();
  pairs.forEach(pair => pipeline.del(...pair));
  const results = await pipeline.exec();
  const failed = results.find(([err]) => err);
  if (failed) {
    throw failed[0];
  }
};

// Drops the cached responses for these slugs. Waits for the connection (unlike reads): with no
// TTL, a skipped invalidation would leave the old response cached until the next edit.
// Never throws, because it runs in a transaction's afterCommit hook - see
// location-cache-invalidation.js.
export const invalidateLocationSlugs = async (slugs) => {
  const unique = [...new Set(slugs)].filter(slug => slug && slug.length <= MAX_SLUG_LENGTH);
  if (!unique.length || !config.cache.enabled) {
    return;
  }
  try {
    const redis = await readyClient();
    if (!redis) {
      throw new Error(`not connected (${client ? client.status : 'no client'})`);
    }
    await dropEntries(redis, unique.map(slug => [bodyKey(slug), tokenKey(slug)]));
  } catch (err) {
    logError(`invalidation of ${unique.join(', ')} failed; they stay cached until edited again `
      + 'or the cache is flushed', err);
  }
};

// Removes every cached location response. The fallback for a write to a model
// location-cache-invalidation.js doesn't map. It looks for tokens rather than entries, because an
// entry without a token is never served (rule 3). Resolves to the number of tokens found. Throws,
// for the caller to log, if the cache is unreachable or a delete failed; a failed delete doesn't
// stop the rest.
export const flushLocations = async () => {
  const redis = await readyClient();
  if (!redis) {
    throw new Error('cache: not connected');
  }
  // SCAN's MATCH and the keys it returns carry the prefix, which ioredis would add again on DEL.
  const prefix = config.cache.keyPrefix;
  const pattern = `${prefix}${TOKEN_PATTERN}`;
  let found = 0;
  let cursor = '0';
  let firstError = null;
  do {
    // eslint-disable-next-line no-await-in-loop
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    found += keys.length;
    if (keys.length) {
      const pairs = keys.map((key) => {
        const base = key.slice(prefix.length, -TOKEN_SUFFIX.length);
        return [`${base}${BODY_SUFFIX}`, `${base}${TOKEN_SUFFIX}`];
      });
      try {
        // eslint-disable-next-line no-await-in-loop
        await dropEntries(redis, pairs);
      } catch (err) {
        firstError = firstError || err;
      }
    }
  } while (cursor !== '0');
  if (firstError) {
    throw firstError;
  }
  return found;
};

// ---- Map pins ----------------------------------------------------------------------------------

// All pins keys share the {pins} hash tag, so the scripts above can touch the token and a response
// in one slot.
const PINS_TOKEN_KEY = 'pins:{pins}:token';
const pinsKey = search => `pins:{pins}:${createHash('sha256').update(search).digest('hex')}`;

// A longer query string is not one yourpeer sends; don't let arbitrary input become cache keys.
const MAX_PINS_SEARCH_LENGTH = 4096;

const compress = promisify(zlib.brotliCompress);
const decompress = promisify(zlib.brotliDecompress);
// Quality 4 shrinks an unfiltered response (about 1.2 MB of JSON) to about a quarter, in a few ms.
// That matters because ElastiCache Serverless bills 1 ECPU per KB read or written.
const BROTLI_OPTIONS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };

const pinsEnabled = () => config.cache.enabled && config.cache.pinsTtlSeconds > 0;

// The lifetime of stored pins in ms: CACHE_PINS_TTL_SECONDS, or CACHE_TTL_SECONDS if shorter.
const pinsTtlMs = () => {
  const { ttlSeconds, pinsTtlSeconds } = config.cache;
  return 1000 * (ttlSeconds > 0 ? Math.min(ttlSeconds, pinsTtlSeconds) : pinsTtlSeconds);
};

// Looks up the cached pins for a search, given as a stable string (see mapPinsSearch in the
// locations controller). Returns { token, value } like getCachedLocationResponse, with value the
// JSON string or null. Must be called before Postgres is queried.
export const getCachedMapPins = async (search) => {
  const redis = getClient();
  if (!pinsEnabled() || !redis || redis.status !== 'ready'
    || search.length > MAX_PINS_SEARCH_LENGTH) {
    return { token: null, value: null };
  }
  try {
    const [stored, id] = await redis.readPinsBuffer(
      PINS_TOKEN_KEY,
      pinsKey(search),
      randomUUID(),
      PENDING_TOKEN_TTL_SECONDS,
    );
    const token = { search, id: id.toString() };
    return { token, value: stored ? (await decompress(stored)).toString() : null };
  } catch (err) {
    logError('pins read failed', err);
    return { token: null, value: null };
  }
};

// Stores pins under a token from getCachedMapPins, unless they were invalidated since. Awaited by
// callers, for the same reason as setCachedLocationResponse. Resolves to whether they were stored.
export const setCachedMapPins = async (token, value) => {
  const redis = getClient();
  if (!pinsEnabled() || !redis || !token) {
    return false;
  }
  try {
    const stored = await redis.storePinsIfCurrent(
      PINS_TOKEN_KEY,
      pinsKey(token.search),
      token.id,
      await compress(Buffer.from(value), BROTLI_OPTIONS),
      String(pinsTtlMs()),
    );
    return stored === 1;
  } catch (err) {
    logError('pins write failed', err);
    return false;
  }
};

// Invalidates every cached set of pins. Never throws: it runs in an afterCommit hook. Waits for the
// connection like invalidateLocationSlugs, though stored pins also expire on their own.
export const invalidateMapPins = async () => {
  if (!config.cache.enabled) {
    return;
  }
  try {
    const redis = await readyClient();
    if (!redis) {
      throw new Error(`not connected (${client ? client.status : 'no client'})`);
    }
    await redis.del(PINS_TOKEN_KEY);
  } catch (err) {
    logError('invalidation of the map pins failed; they stay cached until they expire', err);
  }
};

// Test-only: drops the client so the next call builds one from the current environment.
export const resetForTesting = async () => {
  if (client) {
    const old = client;
    client = null;
    // A connection attempt in flight can still report its failure after disconnect().
    old.removeAllListeners('error');
    old.on('error', () => {});
    old.disconnect();
  }
};
