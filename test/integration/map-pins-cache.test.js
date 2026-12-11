/**
 * @jest-environment node
 */
/* eslint-disable no-console */

// GET /locations?locationFieldsOnly=true (yourpeer's map pins) through the Valkey cache
// (src/services/cache.js), with the real ioredis client. As in location-cache.test.js, the suites
// that need a running server are skipped when CACHE_URL is unset.

import Redis from 'ioredis';
import request from 'supertest';
import app from '../../src/app';
import models from '../../src/models';
import geometry from '../../src/utils/geometry';
import * as cache from '../../src/services/cache';

const { CACHE_URL } = process.env;
const describeWithServer = CACHE_URL ? describe : describe.skip;
// Jest 24 still runs the hooks of a skipped describe, so they check for a server themselves.
const withServer = hook => () => (CACHE_URL ? hook() : undefined);

const PINS = '/locations?locationFieldsOnly=true';

describe('map pins cache', () => {
  const originalEnv = { ...process.env };
  let location;
  let taxonomy;

  beforeAll(async () => {
    const organization = await models.Organization.create({ name: 'Pins Cache Org' });
    location = await organization.createLocation({
      name: 'Pinned center',
      position: geometry.createPoint(-73.99, 40.75),
    });
    taxonomy = await models.Taxonomy.create({ name: 'Pins Cache Category' });
    const service = await models.Service.create({
      name: 'Pinned service',
      organization_id: organization.id,
    });
    await service.addLocation(location);
    await service.addTaxonomy(taxonomy);
  });

  const useCache = async (env) => {
    await cache.resetForTesting();
    process.env = { ...originalEnv, ...env };
  };

  afterEach(async () => {
    await cache.resetForTesting();
    process.env = { ...originalEnv };
  });

  it('answers as before, with no X-Api-Cache header, when the cache is off', async () => {
    await useCache({ CACHE_ENABLED: 'false' });
    const res = await request(app).get(PINS).expect(200);
    expect(res.body.map(({ id }) => id)).toContain(location.id);
    expect(res.headers['x-api-cache']).toBeUndefined();
  });

  it('still answers from Postgres when the cache is unreachable', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await useCache({
      CACHE_ENABLED: 'true',
      CACHE_URL: 'redis://127.0.0.1:1',
      CACHE_CONNECT_TIMEOUT_MS: '200',
    });
    const res = await request(app).get(PINS).expect(200);
    expect(res.body.map(({ id }) => id)).toContain(location.id);
    expect(res.headers['x-api-cache']).toBe('BYPASS');
    await cache.resetForTesting();
    jest.restoreAllMocks();
  });

  describeWithServer('with a running cache', () => {
    let admin;

    const xCache = async path => (await request(app).get(path)).headers['x-api-cache'];
    const pinsTtlMs = async () => {
      const keys = (await admin.keys('pins:*')).filter(key => !key.endsWith(':token'));
      return Promise.all(keys.map(key => admin.pttl(key)));
    };

    beforeAll(withServer(() => {
      admin = new Redis(CACHE_URL);
    }));

    afterAll(withServer(() => admin.disconnect()));

    beforeEach(withServer(async () => {
      await admin.flushall();
      await useCache({ CACHE_ENABLED: 'true' });
      expect(await cache.connect()).toBe(true);
    }));

    it('misses, then hits with the same body, and expires after 10 minutes', async () => {
      const miss = await request(app).get(PINS).expect(200);
      expect(miss.headers['x-api-cache']).toBe('MISS');

      const hit = await request(app).get(PINS).expect(200);
      expect(hit.headers['x-api-cache']).toBe('HIT');
      expect(hit.headers['content-type']).toMatch(/^application\/json/);
      expect(hit.text).toBe(miss.text);

      const [ttl] = await pinsTtlMs();
      expect(ttl).toBeGreaterThan(590000);
      expect(ttl).toBeLessThanOrEqual(600000);
    });

    it('caches each set of filters separately, whatever the order of its parameters', async () => {
      const filtered = `${PINS}&taxonomyId=${taxonomy.id}&referralRequired=false`;
      expect(await xCache(PINS)).toBe('MISS');
      expect(await xCache(filtered)).toBe('MISS');
      expect(await xCache(PINS)).toBe('HIT');
      expect(await xCache(`/locations?referralRequired=false&taxonomyId=${taxonomy.id}`
        + '&locationFieldsOnly=true')).toBe('HIT');
    });

    it.each([
      ['without locationFieldsOnly', '/locations'],
      ['a search', `${PINS}&searchString=Pinned`],
      ['an open-now search', `${PINS}&openAt=2026-12-10T15:00:00.000Z`],
      ['a page of results', `${PINS}&pageNumber=0&pageSize=20`],
      ['a search near a position', `${PINS}&latitude=40.75&longitude=-73.99&radius=1000`],
    ])('does not cache %s', async (_, path) => {
      await request(app).get(path).expect(200);
      expect(await xCache(path)).toBeUndefined();
      expect(await admin.keys('pins:*')).toEqual([]);
    });

    it('drops every cached search when a location is edited', async () => {
      const filtered = `${PINS}&taxonomyId=${taxonomy.id}`;
      await request(app).get(PINS).expect(200);
      await request(app).get(filtered).expect(200);
      expect(await xCache(filtered)).toBe('HIT');

      await request(app)
        .patch(`/locations/${location.id}`)
        .send({ name: 'Renamed pinned center' })
        .expect(204);

      const afterWrite = await request(app).get(filtered).expect(200);
      expect(afterWrite.headers['x-api-cache']).toBe('MISS');
      expect(afterWrite.body.find(({ id }) => id === location.id).name)
        .toBe('Renamed pinned center');
      expect(await xCache(PINS)).toBe('MISS');
      expect(await xCache(PINS)).toBe('HIT');
    });

    it('refuses to store pins read before an invalidation', async () => {
      const { token } = await cache.getCachedMapPins('some search');
      await cache.invalidateMapPins();
      expect(await cache.setCachedMapPins(token, '[]')).toBe(false);
      expect((await cache.getCachedMapPins('some search')).value).toBeNull();
    });

    it('caches no pins when CACHE_PINS_TTL_SECONDS is 0', async () => {
      await useCache({ CACHE_ENABLED: 'true', CACHE_PINS_TTL_SECONDS: '0' });
      await request(app).get(PINS).expect(200);
      expect(await xCache(PINS)).toBeUndefined();
      expect(await admin.keys('pins:*')).toEqual([]);
    });
  });
});
