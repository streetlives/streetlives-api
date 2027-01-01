/**
 * @jest-environment node
 */

import fs from 'fs';
import models from '../../src/models';

const VIEW_MIGRATION = '20261223120000-optional-geocoded-metadata-lookups';
const SLUG_MIGRATION = '20261223120100-regenerate-slugs-missing-neighborhood';
const GEOQUERIES_MIGRATION = '20240530015650-update-everything-to-use-geoqueries';
const CITY_COUNCIL_MIGRATION = '20250209210826-city-council-districts';
/* eslint-disable import/no-dynamic-require */
const viewMigration = require(`../../sequelize/migrations/${VIEW_MIGRATION}`).default;
const slugMigration = require(`../../sequelize/migrations/${SLUG_MIGRATION}`).default;
const geoqueriesModule = require(`../../sequelize/migrations/${GEOQUERIES_MIGRATION}`);
/* eslint-enable import/no-dynamic-require */
const geoqueries = geoqueriesModule.default || geoqueriesModule;

const { sequelize, Sequelize } = models;
const queryInterface = sequelize.getQueryInterface();

const CRS = { type: 'name', properties: { name: 'EPSG:4326' } };
const HARLEM = [-73.95, 40.81];
const CHELSEA = [-74.0, 40.74];
const MORRISANIA = [-73.9, 40.83];
// The correctly spelled half of Morrisania, sharing an edge with the misspelled one.
const MORRISANIA_EAST = [-73.88, 40.83];
const WATERLEIGH = [-74.13, 40.62];
const NOWHERE = [-73.5, 40.5];

const square = ([lng, lat], d = 0.01) => ({
  type: 'Polygon',
  coordinates: [[
    [lng - d, lat - d], [lng + d, lat - d], [lng + d, lat + d], [lng - d, lat + d],
    [lng - d, lat - d],
  ]],
  crs: CRS,
});

const select = (sql, replacements) => sequelize.query(sql, {
  replacements,
  type: Sequelize.QueryTypes.SELECT,
});

const slugOf = async (location) => {
  const [{ slug }] = await select('SELECT slug FROM locations WHERE id = :id', { id: location.id });
  return slug;
};

const redirectTarget = async (slug) => {
  const rows = await select(
    'SELECT location_id FROM location_slug_redirects WHERE slug = :slug',
    { slug },
  );
  return rows.length ? rows[0].location_id : null;
};

const viewColumns = async () => (await select(`SELECT column_name FROM information_schema.columns
  WHERE table_name = 'locations_geocoded_metadata' ORDER BY ordinal_position`))
  .map(row => row.column_name);

// Production's state before these migrations: get_slug() reads the neighborhood from the view
// (20240530015650), and the view is the inner-joined one from 20250209210826. Neither migration
// can run here as written: the first drops a column sync() never creates, and the second
// downloads its district datasets.
const installProductionSlugFunctions = async () => {
  await geoqueries.up({
    removeColumn: async () => {},
    sequelize: {
      query: sql => (/create or replace view/i.test(sql) ? null : sequelize.query(sql)),
    },
  }, Sequelize);

  const types = (await select(`SELECT unnest(enum_range(NULL::enum_nyc_districts_type))::text
    AS type`)).map(row => row.type);
  const source = fs.readFileSync(
    require.resolve(`../../sequelize/migrations/${CITY_COUNCIL_MIGRATION}`),
    'utf8',
  );
  const added = [...source.matchAll(/^\s+'([a-z_]+_district(?:_water_areas)?)',$/gm)]
    .map(match => match[1]);
  // ALTER TYPE ... ADD VALUE can't be used in the transaction that adds it, so one at a time.
  // eslint-disable-next-line no-restricted-syntax
  for (const type of added.filter(t => !types.includes(t))) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(`ALTER TYPE enum_nyc_districts_type ADD VALUE '${type}'`);
  }
  await sequelize.query('DROP VIEW IF EXISTS locations_geocoded_metadata');
  await sequelize.query(viewMigration.viewSql(false));
};

describe('slug neighborhood migrations on Postgres', () => {
  const locations = {};
  let columnsBefore;
  let validatedBefore;
  let migrationLog;
  let slugsBefore;
  let redirectsBefore;

  const allSlugs = () => select('SELECT id, slug FROM locations ORDER BY id');
  const allRedirects = () => select(`SELECT slug, location_id
    FROM location_slug_redirects ORDER BY slug`);
  const logged = async (run) => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await run();
      return log.mock.calls.map(call => call.join(' '));
    } finally {
      log.mockRestore();
    }
  };
  const up = () => logged(() => slugMigration.up(queryInterface, Sequelize));
  const down = () => logged(() => slugMigration.down(queryInterface, Sequelize));
  const setSlug = (location, slug) => sequelize.query(
    'UPDATE locations SET slug = :slug WHERE id = :id',
    { replacements: { id: location.id, slug } },
  );

  const createLocation = async (key, {
    organization, at, slug, createdAt = '2026-01-01', address = '1 Main St',
  }) => {
    const location = await models.Location.create({
      name: key,
      organization_id: organization.id,
      position: { type: 'Point', coordinates: at, crs: CRS },
    });
    await models.PhysicalAddress.create({
      location_id: location.id,
      address_1: address,
      city: 'New York',
      state_province: 'NY',
      postal_code: '10001',
      country: 'US',
    });
    await sequelize.query(
      'UPDATE locations SET slug = :slug, created_at = :createdAt WHERE id = :id',
      { replacements: { id: location.id, slug, createdAt } },
    );
    // Only the redirects each case sets up itself.
    await sequelize.query('DELETE FROM location_slug_redirects WHERE location_id = :id', {
      replacements: { id: location.id },
    });
    locations[key] = location;
    return location;
  };

  const addRedirect = (slug, location, createdAt = '2024-01-01') => sequelize.query(
    `INSERT INTO location_slug_redirects (slug, location_id, created_at, updated_at)
      VALUES (:slug, :id, :createdAt, :createdAt)`,
    { replacements: { slug, id: location.id, createdAt } },
  );

  beforeAll(async () => {
    await installProductionSlugFunctions();
    // Stage has this constraint (production doesn't): renaming Mrrisania onto the existing
    // Morrisania polygon broke the first Stage run.
    await sequelize.query(`ALTER TABLE nyc_neighborhood_geometries
      ADD CONSTRAINT nyc_neighborhood_geometries_neighborhood_unique UNIQUE (neighborhood)`);

    await Promise.all([
      ['Harlem', 'Manhattan', HARLEM],
      ['Chelsea', 'Manhattan', CHELSEA],
      ['Mrrisania', 'Bronx', MORRISANIA],
      ['Morrisania', 'Bronx', MORRISANIA_EAST],
      ['Waterleigh', null, WATERLEIGH],
    ].map(([neighborhood, borough, at]) => models.NycNeighborhoodGeometries.create({
      neighborhood, borough, geometry: square(at),
    })));
    await models.NycDistricts.create({
      district_id: 'S5',
      type: 'school',
      geometry: { type: 'MultiPolygon', coordinates: [square(HARLEM).coordinates], crs: CRS },
    });

    const org = name => models.Organization.create({ name });
    const [safeHorizon, xavier, femgyn, jewishBoard, hospitality, faith, acacia, older,
      nowhere, tomkinsville] = await Promise.all(['Safe Horizon', 'Xavier Mission', 'FemGyn',
      'Jewish Board', 'Project Hospitality', 'Faith Church', 'Acacia Network', 'Older Org',
      'Nowhere Org', 'Tomkinsville Pantry'].map(org));

    // Two locations of one organization in one neighborhood: the older gets the shorter slug.
    await createLocation('safeHorizon', {
      organization: safeHorizon, at: HARLEM, slug: 'safe-horizon',
    });
    await createLocation('safeHorizon125th', {
      organization: safeHorizon,
      at: HARLEM,
      slug: 'safe-horizon-209-w-125th-st',
      address: '209 W 125th St',
      createdAt: '2026-02-01',
    });

    // The newer sibling used to be xavier-mission-chelsea, so it gets it back.
    await createLocation('xavierOlder', {
      organization: xavier, at: CHELSEA, slug: 'xavier-mission',
    });
    await createLocation('xavierNewer', {
      organization: xavier,
      at: CHELSEA,
      slug: 'xavier-mission-46-w-16th-st',
      createdAt: '2026-03-01',
    });
    await addRedirect('xavier-mission-chelsea', locations.xavierNewer);

    // The current slug is already saved as another location's redirect.
    await createLocation('jewishBoard', {
      organization: jewishBoard, at: CHELSEA, slug: 'jewish-board-chelsea',
    });
    await createLocation('femgyn', { organization: femgyn, at: CHELSEA, slug: 'femgyn' });
    await addRedirect('femgyn', locations.jewishBoard);

    // The new slug is still saved as another location's redirect.
    await createLocation('faith', { organization: faith, at: HARLEM, slug: 'faith-church-harlem' });
    await addRedirect('project-hospitality-harlem', locations.faith);
    await createLocation('hospitality', {
      organization: hospitality, at: HARLEM, slug: 'project-hospitality',
    });

    // The second takes the slug that the first gives up.
    const [relay, relayStop] = await Promise.all(['Relay', 'Relay Stop'].map(org));
    await createLocation('relayFirst', {
      organization: relay, at: CHELSEA, slug: 'relay-stop-harlem', createdAt: '2025-06-01',
    });
    await createLocation('relaySecond', {
      organization: relayStop, at: HARLEM, slug: 'relay-stop', createdAt: '2025-07-01',
    });

    // Set before the gap: left alone even though it has no neighborhood.
    await createLocation('older', {
      organization: older, at: HARLEM, slug: 'older-org', createdAt: '2024-06-01',
    });
    // Misspelled neighborhood, whenever it was set.
    await createLocation('acacia', {
      organization: acacia,
      at: MORRISANIA,
      slug: 'acacia-network-mrrisania',
      createdAt: '2024-01-01',
    });
    // A misspelled name in the organization's own name, not its neighborhood: left alone.
    await createLocation('tomkinsville', {
      organization: tomkinsville,
      at: HARLEM,
      slug: 'tomkinsville-pantry',
      createdAt: '2024-01-01',
    });
    // No neighborhood to add.
    await createLocation('nowhere', { organization: nowhere, at: NOWHERE, slug: 'nowhere-org' });

    columnsBefore = await viewColumns();
    slugsBefore = await allSlugs();
    redirectsBefore = await allRedirects();
    validatedBefore = await select('SELECT id, last_validated_at::text AS at FROM locations');

    await viewMigration.up(queryInterface, Sequelize);

    // Production's role has statement_timeout = 30s; the first holiday repair was cancelled by
    // it. Run on a connection whose timeout is shorter than the regeneration, slowed down.
    const limited = new Sequelize(
      sequelize.config.database,
      sequelize.config.username,
      sequelize.config.password,
      {
        ...sequelize.options,
        dialectOptions: { ...sequelize.options.dialectOptions, statement_timeout: 200 },
      },
    );
    await sequelize.query('ALTER FUNCTION get_slug(uuid) RENAME TO real_get_slug');
    try {
      await sequelize.query(`CREATE FUNCTION get_slug(loc_id uuid) RETURNS varchar
        LANGUAGE sql AS $$ SELECT real_get_slug(loc_id) FROM pg_sleep(0.05) $$`);
      await expect(limited.query('SELECT get_slug(id) FROM locations'))
        .rejects.toThrow(/statement timeout/);

      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await slugMigration.up(limited.getQueryInterface(), Sequelize);
        migrationLog = log.mock.calls.map(call => call.join(' '));
      } finally {
        log.mockRestore();
      }
    } finally {
      await sequelize.query('DROP FUNCTION IF EXISTS get_slug(uuid)');
      await sequelize.query('ALTER FUNCTION real_get_slug(uuid) RENAME TO get_slug');
      await limited.close();
    }
  }, 60000);

  it('keeps every location in the view, with the same columns', async () => {
    expect(columnsBefore).toHaveLength(18);
    expect(await viewColumns()).toEqual(columnsBefore);

    const [{ count }] = await select('SELECT count(*)::int AS count FROM locations');
    const rows = await select(`SELECT location_id, neighborhood, school_district_id,
      city_council_district_water_areas_district_id AS water FROM locations_geocoded_metadata`);
    expect(rows).toHaveLength(count);
    expect(rows.find(row => row.location_id === locations.safeHorizon.id)).toEqual({
      location_id: locations.safeHorizon.id,
      neighborhood: 'Harlem',
      school_district_id: 'S5',
      water: null,
    });
    expect(rows.find(row => row.location_id === locations.nowhere.id).neighborhood).toBeNull();
  });

  it('corrects the misspelled neighborhood names', async () => {
    const names = (await select('SELECT neighborhood FROM nyc_neighborhood_geometries'))
      .map(row => row.neighborhood).sort();
    expect(names).toEqual(['Chelsea', 'Harlem', 'Morrisania', 'Westerleigh']);
  });

  it('merges a misspelled half into the correctly spelled polygon', async () => {
    const point = ([lng, lat]) => `ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)`;
    const [merged] = await select(`SELECT GeometryType(geometry) AS type, borough,
        ST_Contains(geometry, ${point(MORRISANIA)}) AS misspelled_half,
        ST_Contains(geometry, ${point(MORRISANIA_EAST)}) AS correct_half
      FROM nyc_neighborhood_geometries WHERE neighborhood = 'Morrisania'`);
    expect(merged).toEqual({
      type: 'POLYGON', borough: 'Bronx', misspelled_half: true, correct_half: true,
    });
  });

  it('gives the affected slugs their neighborhood, oldest location first', async () => {
    expect(await slugOf(locations.safeHorizon)).toBe('safe-horizon-harlem');
    expect(await slugOf(locations.safeHorizon125th)).toBe('safe-horizon-harlem-209-w-125th-st');
    expect(await slugOf(locations.acacia)).toBe('acacia-network-morrisania');
    expect(migrationLog).toEqual(['Regenerated 9 location slugs']);
  });

  it('lets a location reclaim a slug it used to have', async () => {
    expect(await slugOf(locations.xavierNewer)).toBe('xavier-mission-chelsea');
    expect(await slugOf(locations.xavierOlder)).toBe('xavier-mission-chelsea-1-main-st');
  });

  it('redirects every replaced slug to the location that held it', async () => {
    expect(await redirectTarget('safe-horizon')).toBe(locations.safeHorizon.id);
    expect(await redirectTarget('safe-horizon-209-w-125th-st')).toBe(locations.safeHorizon125th.id);
    expect(await redirectTarget('xavier-mission')).toBe(locations.xavierOlder.id);
    expect(await redirectTarget('xavier-mission-chelsea')).toBe(locations.xavierNewer.id);
    expect(await redirectTarget('acacia-network-mrrisania')).toBe(locations.acacia.id);
    // Was a redirect to the Jewish Board location.
    expect(await slugOf(locations.femgyn)).toBe('femgyn-chelsea');
    expect(await redirectTarget('femgyn')).toBe(locations.femgyn.id);
  });

  it('repoints a new slug that was still another location\'s redirect', async () => {
    expect(await slugOf(locations.hospitality)).toBe('project-hospitality-harlem');
    expect(await redirectTarget('project-hospitality-harlem')).toBe(locations.hospitality.id);
    expect(await redirectTarget('project-hospitality')).toBe(locations.hospitality.id);
  });

  it('gives a location the slug that another has just left', async () => {
    expect(await slugOf(locations.relayFirst)).toBe('relay-chelsea');
    expect(await slugOf(locations.relaySecond)).toBe('relay-stop-harlem');
    expect(await redirectTarget('relay-stop-harlem')).toBe(locations.relaySecond.id);
  });

  it('leaves the other slugs alone', async () => {
    expect(await slugOf(locations.older)).toBe('older-org');
    expect(await slugOf(locations.jewishBoard)).toBe('jewish-board-chelsea');
    expect(await slugOf(locations.faith)).toBe('faith-church-harlem');
    expect(await slugOf(locations.nowhere)).toBe('nowhere-org');
    expect(await slugOf(locations.tomkinsville)).toBe('tomkinsville-pantry');
  });

  it('does not touch last_validated_at', async () => {
    const after = await select('SELECT id, last_validated_at::text AS at FROM locations');
    expect(after).toEqual(expect.arrayContaining(validatedBefore));
    expect(after).toHaveLength(validatedBefore.length);
  });

  it('changes nothing when run again', async () => {
    const before = await allSlugs();
    expect(await up()).toEqual(['Regenerated 0 location slugs']);
    expect(await allSlugs()).toEqual(before);
  });

  describe('down', () => {
    let slugsAfterUp;

    it('restores every slug and redirect, and keeps the new slugs working', async () => {
      slugsAfterUp = await allSlugs();

      expect(await down()).toEqual(['Restored 9 location slugs']);

      expect(await allSlugs()).toEqual(slugsBefore);
      const oldSlugs = slugsBefore.map(({ slug }) => slug);
      const redirectedBefore = redirectsBefore.map(({ slug }) => slug);
      const added = slugsAfterUp
        .filter(({ slug }) => !oldSlugs.includes(slug) && !redirectedBefore.includes(slug))
        .map(({ id, slug }) => ({ slug, location_id: id }));
      expect(added).toContainEqual({
        slug: 'safe-horizon-harlem', location_id: locations.safeHorizon.id,
      });
      const redirects = await allRedirects();
      expect(redirects).toHaveLength(redirectsBefore.length + added.length);
      expect(redirects).toEqual(expect.arrayContaining([...redirectsBefore, ...added]));
    });

    it('does not touch last_validated_at', async () => {
      const after = await select('SELECT id, last_validated_at::text AS at FROM locations');
      expect(after).toHaveLength(validatedBefore.length);
      expect(after).toEqual(expect.arrayContaining(validatedBefore));
    });

    it('refuses, without changing anything, when up recorded no changes', async () => {
      const before = await allSlugs();
      await expect(down()).rejects.toThrow('no slug_regeneration_changes table');
      expect(await allSlugs()).toEqual(before);
    });

    it('can be followed by up again', async () => {
      expect(await up()).toEqual(['Regenerated 9 location slugs']);
      expect(await allSlugs()).toEqual(slugsAfterUp);
    });

    it('leaves alone slugs that changed since or were taken', async () => {
      await setSlug(locations.acacia, 'acacia-renamed');
      await setSlug(locations.nowhere, 'femgyn');
      // relayFirst can only have its slug back if relaySecond gives it up.
      await setSlug(locations.older, 'relay-stop');
      // The Faith Church location, which a repointed redirect used to lead to.
      await models.PhysicalAddress.destroy({ where: { location_id: locations.faith.id } });
      await sequelize.query('DELETE FROM locations WHERE id = :id', {
        replacements: { id: locations.faith.id },
      });

      const log = await down();

      expect(log[0]).toBe('Restored 5 location slugs');
      expect(log.slice(1).sort()).toEqual([
        `Left ${locations.acacia.id} at acacia-renamed `
          + '(was acacia-network-mrrisania, regenerated as acacia-network-morrisania)',
        `Left ${locations.femgyn.id} at femgyn-chelsea `
          + '(was femgyn, regenerated as femgyn-chelsea)',
        `Left ${locations.relayFirst.id} at relay-chelsea `
          + '(was relay-stop-harlem, regenerated as relay-chelsea)',
        `Left ${locations.relaySecond.id} at relay-stop-harlem `
          + '(was relay-stop, regenerated as relay-stop-harlem)',
      ].sort());
      expect(await slugOf(locations.hospitality)).toBe('project-hospitality');
      expect(await redirectTarget('project-hospitality-harlem')).toBe(locations.hospitality.id);
      // Redirects of the locations left alone stay as up made them.
      expect(await redirectTarget('acacia-network-mrrisania')).toBe(locations.acacia.id);
      expect(await redirectTarget('relay-stop')).toBe(locations.relaySecond.id);

      const slugs = (await allSlugs()).map(({ slug }) => slug);
      expect(new Set(slugs).size).toBe(slugs.length);
    });
  });
});
