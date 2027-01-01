/**
 * @jest-environment node
 */
/* eslint-disable no-console */

// Exercises src/services/cache.js against an in-memory stand-in for ioredis, so the rules that
// keep the cache optional (fail open, never throw, skip while disconnected) and the token check
// that keeps a stale read from being stored are covered without a server.
// test/integration/location-cache.test.js covers the real client, the Lua script and the endpoint.

import * as cache from '../../src/services/cache';
import { startOfDateInTimeZone } from '../../src/utils/times';

jest.mock('ioredis', () => {
  const EventEmitter = require('events'); // eslint-disable-line global-require

  class FakeRedis extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.status = 'ready';
      this.store = new Map();
      this.expiries = new Map();
      this.failWith = null;
      this.failDeleteOf = null;
      this.deletes = [];
      FakeRedis.instances.push(this);
    }

    check() {
      if (this.failWith) {
        throw this.failWith;
      }
    }

    defineCommand(name) {
      this.definedCommands = [...(this.definedCommands || []), name];
    }

    // What the two Lua scripts in cache.js do (TTLs aside).
    async readLocation(body, token, newToken) {
      this.check();
      if (this.store.has(token)) {
        return [this.store.has(body) ? this.store.get(body) : null, this.store.get(token)];
      }
      this.store.delete(body);
      this.store.set(token, newToken);
      return [null, newToken];
    }

    // What the two pins scripts do (TTLs aside). Like the Buffer variants ioredis generates, these
    // take and return Buffers.
    async readPinsBuffer(token, key, newToken) {
      this.check();
      if (!this.store.has(token)) {
        this.store.set(token, newToken);
        return [null, Buffer.from(newToken)];
      }
      const current = this.store.get(token);
      const stored = this.store.get(key);
      const prefix = Buffer.from(current);
      const value = stored && stored.subarray(0, prefix.length).equals(prefix)
        ? stored.subarray(prefix.length)
        : null;
      return [value, Buffer.from(current)];
    }

    async storePinsIfCurrent(token, key, callerToken, value, ttlMs) {
      this.check();
      if (this.store.get(token) !== callerToken) {
        return 0;
      }
      this.store.set(key, Buffer.concat([Buffer.from(callerToken), value]));
      this.expiries.set(key, ttlMs);
      return 1;
    }

    async del(...keys) {
      this.check();
      this.deletes.push(keys);
      return keys.filter(key => this.store.delete(key)).length;
    }

    async storeLocationIfCurrent(body, token, callerToken, value, expiry) {
      this.check();
      if (this.store.get(token) !== callerToken) {
        return 0;
      }
      this.store.set(body, value);
      this.expiries.set(body, expiry);
      return 1;
    }

    // One page per stored token, so a flush has to carry on after a page that fails.
    async scan(cursor) {
      this.check();
      if (cursor === '0') {
        this.scanned = [...this.store.keys()].filter(key => key.endsWith(':token'));
      }
      const index = Number(cursor);
      const next = index + 1 < this.scanned.length ? String(index + 1) : '0';
      return [next, this.scanned.slice(index, index + 1)];
    }

    pipeline() {
      const commands = [];
      const pipeline = {
        del: (...keys) => { commands.push(keys); return pipeline; },
        exec: async () => {
          this.check();
          return commands.map((keys) => {
            this.deletes.push(keys);
            if (keys.includes(this.failDeleteOf)) {
              return [new Error('DEL failed'), null];
            }
            return [null, keys.filter(key => this.store.delete(key)).length];
          });
        },
      };
      return pipeline;
    }

    disconnect() {
      this.status = 'end';
    }
  }
  FakeRedis.instances = [];
  return FakeRedis;
});

// eslint-disable-next-line import/order
const FakeRedis = require('ioredis');

const latestClient = () => FakeRedis.instances[FakeRedis.instances.length - 1];

const BYPASS = { token: null, value: null };

describe('location response cache', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    await cache.resetForTesting();
    process.env.CACHE_ENABLED = 'true';
    process.env.CACHE_URL = 'rediss://cache.test.invalid:6379';
    delete process.env.CACHE_TTL_SECONDS;
    delete process.env.CACHE_KEY_PREFIX;
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('does nothing, and builds no client, without CACHE_ENABLED and CACHE_URL', async () => {
    const before = FakeRedis.instances.length;

    process.env.CACHE_ENABLED = 'false';
    expect(await cache.getCachedLocationResponse('a')).toEqual(BYPASS);

    process.env.CACHE_ENABLED = 'true';
    delete process.env.CACHE_URL;
    expect(await cache.getCachedLocationResponse('a')).toEqual(BYPASS);
    await cache.invalidateLocationSlugs(['a']);
    expect(FakeRedis.instances.length).toBe(before);
  });

  it('misses, stores with no expiry by default, then hits', async () => {
    const miss = await cache.getCachedLocationResponse('some-slug');
    expect(miss).toEqual({ token: { slug: 'some-slug', id: expect.any(String) }, value: null });

    expect(await cache.setCachedLocationResponse(miss.token, '{"id":1}')).toBe(true);
    expect(latestClient().expiries.get('locations:{some-slug}:body')).toBe('');

    expect((await cache.getCachedLocationResponse('some-slug')).value).toBe('{"id":1}');
  });

  it('expires at the earlier of CACHE_TTL_SECONDS and the response\'s own expiry', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1000000);
    const { token } = await cache.getCachedLocationResponse('x');

    process.env.CACHE_TTL_SECONDS = '120';
    await cache.setCachedLocationResponse(token, 'v');
    expect(latestClient().expiries.get('locations:{x}:body')).toBe(String(1000000 + 120000));

    await cache.setCachedLocationResponse(token, 'v', new Date(1000000 + 5000));
    expect(latestClient().expiries.get('locations:{x}:body')).toBe(String(1000000 + 5000));
  });

  it('does not store a response whose expiry has already passed', async () => {
    const { token } = await cache.getCachedLocationResponse('x');
    expect(await cache.setCachedLocationResponse(token, 'v', new Date(Date.now() - 1))).toBe(false);
    expect(latestClient().store.has('locations:{x}:body')).toBe(false);
  });

  it('passes the key prefix and timeouts to the client', async () => {
    process.env.CACHE_KEY_PREFIX = 'stage:';
    await cache.getCachedLocationResponse('x');
    expect(latestClient().url).toBe('rediss://cache.test.invalid:6379');
    expect(latestClient().definedCommands)
      .toEqual(['readLocation', 'storeLocationIfCurrent', 'readPins', 'storePinsIfCurrent']);
    expect(latestClient().options).toEqual(expect.objectContaining({
      keyPrefix: 'stage:',
      connectTimeout: 1000,
      commandTimeout: 250,
      enableOfflineQueue: false,
    }));
  });

  it('drops only the invalidated slugs', async () => {
    const a = await cache.getCachedLocationResponse('a');
    const b = await cache.getCachedLocationResponse('b');
    await cache.setCachedLocationResponse(a.token, 'A');
    await cache.setCachedLocationResponse(b.token, 'B');

    await cache.invalidateLocationSlugs(['a']);

    expect((await cache.getCachedLocationResponse('a')).value).toBeNull();
    expect((await cache.getCachedLocationResponse('b')).value).toBe('B');
  });

  // The read-before-write race: Postgres was read, then a write committed and invalidated,
  // and only then does the reader try to store what it read.
  it('refuses to store a response read before an invalidation', async () => {
    const { token } = await cache.getCachedLocationResponse('a');
    await cache.invalidateLocationSlugs(['a']);
    expect(await cache.setCachedLocationResponse(token, 'stale')).toBe(false);
    expect((await cache.getCachedLocationResponse('a')).value).toBeNull();
  });

  // Were they separate commands, one could fail and leave the old response being served.
  it('deletes an entry and its token in one command', async () => {
    const { token } = await cache.getCachedLocationResponse('a');
    await cache.setCachedLocationResponse(token, 'A');
    await cache.invalidateLocationSlugs(['a']);
    expect(latestClient().deletes).toEqual([['locations:{a}:body', 'locations:{a}:token']]);
  });

  it('logs a failed delete, and still drops the other slugs', async () => {
    const a = await cache.getCachedLocationResponse('a');
    const b = await cache.getCachedLocationResponse('b');
    await cache.setCachedLocationResponse(a.token, 'A');
    await cache.setCachedLocationResponse(b.token, 'B');
    latestClient().failDeleteOf = 'locations:{a}:body';

    await cache.invalidateLocationSlugs(['a', 'b']);

    expect((await cache.getCachedLocationResponse('b')).value).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('DEL failed'));
  });

  it('reports a delete that fails during a flush, after trying the rest', async () => {
    const a = await cache.getCachedLocationResponse('a');
    const b = await cache.getCachedLocationResponse('b');
    await cache.setCachedLocationResponse(a.token, 'A');
    await cache.setCachedLocationResponse(b.token, 'B');
    latestClient().failDeleteOf = 'locations:{a}:body';

    await expect(cache.flushLocations()).rejects.toThrow('DEL failed');
    expect((await cache.getCachedLocationResponse('b')).value).toBeNull();
  });

  it('skips the cache without waiting while the client is not connected', async () => {
    await cache.getCachedLocationResponse('x');
    latestClient().status = 'reconnecting';
    const read = jest.spyOn(latestClient(), 'readLocation');

    expect(await cache.getCachedLocationResponse('x')).toEqual(BYPASS);
    expect(read).not.toHaveBeenCalled();
  });

  it('fails open on command errors and never throws', async () => {
    const { token } = await cache.getCachedLocationResponse('x');
    latestClient().failWith = new Error('Command timed out');

    expect(await cache.getCachedLocationResponse('x')).toEqual(BYPASS);
    expect(await cache.setCachedLocationResponse(token, 'v')).toBe(false);
    await expect(cache.invalidateLocationSlugs(['x'])).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('invalidation of x failed'));
  });

  it('gives up on invalidating, with an error, when the client never connects', async () => {
    process.env.CACHE_CONNECT_TIMEOUT_MS = '20';
    await cache.getCachedLocationResponse('x');
    latestClient().status = 'connecting';
    const pipeline = jest.spyOn(latestClient(), 'pipeline');

    await cache.invalidateLocationSlugs(['x']);
    expect(pipeline).not.toHaveBeenCalled();
    expect(console.error)
      .toHaveBeenCalledWith(expect.stringContaining('not connected (connecting)'));
  });

  it('waits for a connection in progress before invalidating', async () => {
    await cache.getCachedLocationResponse('x');
    const client = latestClient();
    client.status = 'connecting';
    const pipeline = jest.spyOn(client, 'pipeline');

    const pending = cache.invalidateLocationSlugs(['x']);
    client.status = 'ready';
    client.emit('ready');
    await pending;
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('bypasses slugs too long to be real', async () => {
    await cache.getCachedLocationResponse('x');
    const read = jest.spyOn(latestClient(), 'readLocation');
    expect(await cache.getCachedLocationResponse('a'.repeat(257))).toEqual(BYPASS);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('map pins cache', () => {
  const originalEnv = { ...process.env };
  const PINS = JSON.stringify([{ id: 'a', name: 'Somewhere', position: { coordinates: [1, 2] } }]);
  const pinsKeys = () => [...latestClient().store.keys()].filter(key => key.startsWith('pins:'));

  beforeEach(async () => {
    await cache.resetForTesting();
    process.env.CACHE_ENABLED = 'true';
    process.env.CACHE_URL = 'rediss://cache.test.invalid:6379';
    delete process.env.CACHE_TTL_SECONDS;
    delete process.env.CACHE_PINS_TTL_SECONDS;
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('misses, stores compressed for 10 minutes by default, then hits', async () => {
    const miss = await cache.getCachedMapPins('search-a');
    expect(miss).toEqual({ token: { search: 'search-a', id: expect.any(String) }, value: null });

    expect(await cache.setCachedMapPins(miss.token, PINS)).toBe(true);
    const [key] = pinsKeys().filter(k => !k.endsWith(':token'));
    expect(latestClient().expiries.get(key)).toBe('600000');
    // Stored as the token followed by Brotli, not as the JSON itself.
    expect(latestClient().store.get(key).includes(Buffer.from('Somewhere'))).toBe(false);

    expect((await cache.getCachedMapPins('search-a')).value).toBe(PINS);
    expect((await cache.getCachedMapPins('search-b')).value).toBeNull();
  });

  it('uses CACHE_TTL_SECONDS when it is shorter', async () => {
    process.env.CACHE_TTL_SECONDS = '120';
    const { token } = await cache.getCachedMapPins('search-a');
    await cache.setCachedMapPins(token, PINS);
    const [key] = pinsKeys().filter(k => !k.endsWith(':token'));
    expect(latestClient().expiries.get(key)).toBe('120000');
  });

  it('drops every search with one delete of the token', async () => {
    const a = await cache.getCachedMapPins('search-a');
    await cache.setCachedMapPins(a.token, PINS);
    const b = await cache.getCachedMapPins('search-b');
    await cache.setCachedMapPins(b.token, PINS);

    await cache.invalidateMapPins();

    expect(latestClient().deletes).toEqual([['pins:{pins}:token']]);
    expect((await cache.getCachedMapPins('search-a')).value).toBeNull();
    expect((await cache.getCachedMapPins('search-b')).value).toBeNull();
  });

  // Postgres was read, then a write committed and invalidated, and only then does the reader try
  // to store what it read.
  it('refuses to store pins read before an invalidation', async () => {
    const { token } = await cache.getCachedMapPins('search-a');
    await cache.invalidateMapPins();
    expect(await cache.setCachedMapPins(token, PINS)).toBe(false);
    expect((await cache.getCachedMapPins('search-a')).value).toBeNull();
  });

  it('caches no pins when CACHE_PINS_TTL_SECONDS is 0', async () => {
    process.env.CACHE_PINS_TTL_SECONDS = '0';
    expect(await cache.getCachedMapPins('search-a')).toEqual({ token: null, value: null });
    expect(await cache.setCachedMapPins({ search: 'search-a', id: 'x' }, PINS)).toBe(false);
  });

  it('bypasses searches too long to be real', async () => {
    expect(await cache.getCachedMapPins('x'.repeat(4097)))
      .toEqual({ token: null, value: null });
  });

  it('fails open on command errors and never throws', async () => {
    const { token } = await cache.getCachedMapPins('search-a');
    latestClient().failWith = new Error('Command timed out');

    expect(await cache.getCachedMapPins('search-a')).toEqual({ token: null, value: null });
    expect(await cache.setCachedMapPins(token, PINS)).toBe(false);
    await expect(cache.invalidateMapPins()).resolves.toBeUndefined();
    expect(console.error)
      .toHaveBeenCalledWith(expect.stringContaining('invalidation of the map pins failed'));
  });
});

describe('startOfDateInTimeZone', () => {
  it('finds New York midnight in both daylight and standard time', () => {
    expect(startOfDateInTimeZone('2026-07-05', 'America/New_York').toISOString())
      .toBe('2026-07-05T04:00:00.000Z');
    expect(startOfDateInTimeZone('2026-12-25', 'America/New_York').toISOString())
      .toBe('2026-12-25T05:00:00.000Z');
  });
});
