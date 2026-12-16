/**
 * @jest-environment node
 */

import models from '../../src/models';

const MIGRATION = '20261216120000-restore-last-validated-after-holiday-migrations';
// eslint-disable-next-line import/no-dynamic-require
const migration = require(`../../sequelize/migrations/${MIGRATION}`);

// Runs against the triggers and get_last_validated_date_for_location() that test/setup.js
// installs with the location-slugs migrations, so the selection is checked against the same SQL
// production runs.
const { sequelize, Sequelize } = models;
const queryInterface = sequelize.getQueryInterface();

// What the holiday-schedules migrations left on production: one shared NOW() per transaction.
const BULK_STAMP = '2026-12-05 12:18:24.397986+00';
const OLD_BULK_STAMP = '2024-04-17 11:12:03.123456+00';
const LONE_STAMP = '2026-12-05 12:40:08.946868+00';
const AUDITED = '2026-06-01 10:00:00+00';
const AUDITED_AFTER_STAMP = '2026-12-13 18:29:54+00';

const select = (sql, replacements) => sequelize.query(sql, {
  replacements,
  type: Sequelize.QueryTypes.SELECT,
});

// Compared in SQL: a JS Date would drop the microseconds that make a bulk stamp identical.
const stampedAt = async (locations, stamp) => {
  const rows = await select(
    `SELECT last_validated_at = CAST(:stamp AS timestamptz) AS matches
      FROM locations WHERE id IN (:ids)`,
    { ids: locations.map(location => location.id), stamp },
  );
  return rows.length === locations.length && rows.every(row => row.matches);
};

describe('restore-last-validated-after-holiday-migrations migration on Postgres', () => {
  let organization;
  let holidayService;
  let plainService;

  const createLocation = async ({ service, stamp, auditedAt }) => {
    const location = await models.Location.create({
      name: 'Stamped location',
      organization_id: organization.id,
    });
    await location.setServices([service]);
    if (auditedAt) {
      await sequelize.query(`INSERT INTO metadata
          (id, resource_id, resource_table, last_action_date, last_action_type, field_name,
            created_at, updated_at)
        VALUES (gen_random_uuid(), :id, 'locations', :at, 'update', 'name', :at, :at)`, {
        replacements: { id: location.id, at: auditedAt },
      });
    }
    // Last, so the insert triggers above don't overwrite it.
    await sequelize.query(
      'UPDATE locations SET last_validated_at = :stamp WHERE id = :id',
      { replacements: { id: location.id, stamp } },
    );
    return location;
  };

  const createLocations = (count, options) => Promise.all(Array.from(
    { length: count },
    () => createLocation(options),
  ));

  beforeAll(async () => {
    organization = await models.Organization.create({ name: 'Holiday Stamp Org' });
    holidayService = await models.Service.create({
      name: 'Service with holiday hours',
      organization_id: organization.id,
    });
    plainService = await models.Service.create({
      name: 'Service without holiday hours',
      organization_id: organization.id,
    });
    await models.HolidaySchedule.create({
      service_id: holidayService.id,
      closed: true,
      start_date: '2026-12-25',
      end_date: '2026-12-25',
    });
  });

  it('restores bulk stamps to the latest audited change and leaves everything else', async () => {
    const stamped = await createLocations(5, {
      service: holidayService, stamp: BULK_STAMP, auditedAt: AUDITED,
    });
    // In the bulk stamp, but edited (and audited) since.
    const editedSince = await createLocation({
      service: holidayService, stamp: BULK_STAMP, auditedAt: AUDITED_AFTER_STAMP,
    });
    // In the bulk stamp, but with no audited change to go back to.
    const neverAudited = await createLocation({ service: holidayService, stamp: BULK_STAMP });
    // Same stamp, but no holiday hours, so the migrations could not have stamped it.
    const noHolidays = await createLocation({
      service: plainService, stamp: BULK_STAMP, auditedAt: AUDITED,
    });
    // A lone unaudited stamp, like an edit to a holiday schedule that was deleted afterwards.
    const lone = await createLocation({
      service: holidayService, stamp: LONE_STAMP, auditedAt: AUDITED,
    });
    // A bulk stamp from before the holiday migrations existed.
    const older = await createLocations(5, {
      service: holidayService, stamp: OLD_BULK_STAMP, auditedAt: '2024-01-01 00:00:00+00',
    });

    await migration.default.up(queryInterface, Sequelize);

    expect(await stampedAt(stamped, AUDITED)).toBe(true);
    expect(await stampedAt([editedSince, neverAudited, noHolidays], BULK_STAMP)).toBe(true);
    expect(await stampedAt([lone], LONE_STAMP)).toBe(true);
    expect(await stampedAt(older, OLD_BULK_STAMP)).toBe(true);

    // A second run finds nothing left to restore.
    await migration.default.up(queryInterface, Sequelize);
    expect(await stampedAt(stamped, AUDITED)).toBe(true);
  }, 30000);

  // A person adding a holiday schedule to a service shared by five locations stamps all five with
  // one NOW(), just as a bulk migration does. Once that schedule is deleted again,
  // get_last_validated_date_for_location() can no longer reach its audit rows, but they still
  // name the service, so the edit must count as audited.
  it('keeps a real edit to a since-deleted schedule of a shared service', async () => {
    const sharedService = await models.Service.create({
      name: 'Service shared by five locations',
      organization_id: organization.id,
    });
    // Another schedule stays, so the locations still have holiday rows afterwards.
    await models.HolidaySchedule.create({ service_id: sharedService.id, closed: true });
    const locations = await createLocations(5, {
      service: sharedService, stamp: AUDITED, auditedAt: AUDITED,
    });

    // As data-changes.js audits a create and a delete: the service id is the replacement_value
    // of the create and the previous_value of the delete.
    const [[{ id: scheduleId }]] = await sequelize.query(`INSERT INTO holiday_schedules
        (id, service_id, closed, created_at, updated_at)
      VALUES (gen_random_uuid(), :serviceId, true, now(), now()) RETURNING id`, {
      replacements: { serviceId: sharedService.id },
    });
    await sequelize.query(`INSERT INTO metadata
        (id, resource_id, resource_table, last_action_date, last_action_type, field_name,
          previous_value, replacement_value, created_at, updated_at)
      VALUES
        (gen_random_uuid(), :scheduleId, 'holiday_schedules', now(), 'create', 'service_id',
          NULL, :serviceId, now(), now()),
        (gen_random_uuid(), :scheduleId, 'holiday_schedules', now(), 'delete', 'service_id',
          :serviceId, NULL, now(), now())`, {
      replacements: { scheduleId, serviceId: sharedService.id },
    });
    await sequelize.query('DELETE FROM holiday_schedules WHERE id = :scheduleId', {
      replacements: { scheduleId },
    });

    const [{ stamp }] = await select(
      'SELECT DISTINCT last_validated_at::text AS stamp FROM locations WHERE id IN (:ids)',
      { ids: locations.map(location => location.id) },
    );
    expect(await stampedAt(locations, stamp)).toBe(true);

    await migration.default.up(queryInterface, Sequelize);

    expect(await stampedAt(locations, stamp)).toBe(true);
  }, 30000);

  // Production's streetlives role has statement_timeout = 30s, and finding the locations takes
  // about a minute there: the first production run was cancelled. Reproduce that at small scale
  // with a connection whose timeout is shorter than a deliberately slowed lookup.
  it('finishes under a role statement_timeout shorter than the lookup', async () => {
    const service = await models.Service.create({
      name: 'Service for the timeout test',
      organization_id: organization.id,
    });
    await models.HolidaySchedule.create({ service_id: service.id, closed: true });
    const stamp = '2026-12-05 13:00:00.123456+00';
    const locations = await createLocations(5, { service, stamp, auditedAt: AUDITED });

    const limited = new Sequelize(
      sequelize.config.database,
      sequelize.config.username,
      sequelize.config.password,
      {
        ...sequelize.options,
        dialectOptions: { ...sequelize.options.dialectOptions, statement_timeout: 200 },
      },
    );
    await sequelize.query(`ALTER FUNCTION get_last_validated_date_for_location(uuid)
      RENAME TO real_get_last_validated_date_for_location`);
    try {
      await sequelize.query(`CREATE FUNCTION get_last_validated_date_for_location(id uuid)
        RETURNS timestamp with time zone LANGUAGE sql AS $$
          SELECT real_get_last_validated_date_for_location(id) FROM pg_sleep(0.1)
        $$`);
      // Five slowed lookups take 0.5 s, over the connection's 0.2 s.
      await expect(limited.query('SELECT get_last_validated_date_for_location(id) FROM locations'
        + ' WHERE id IN (:ids)', { replacements: { ids: locations.map(l => l.id) } }))
        .rejects.toThrow(/statement timeout/);

      await migration.default.up(limited.getQueryInterface(), Sequelize);
    } finally {
      await limited.close();
      await sequelize.query('DROP FUNCTION get_last_validated_date_for_location(uuid)');
      await sequelize.query(`ALTER FUNCTION real_get_last_validated_date_for_location(uuid)
        RENAME TO get_last_validated_date_for_location`);
    }

    expect(await stampedAt(locations, AUDITED)).toBe(true);
  }, 30000);
});
