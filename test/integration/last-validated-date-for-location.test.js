/**
 * @jest-environment node
 */

import models from '../../src/models';
import { getLastValidatedDateForLocation } from '../../src/services/last-updates';

// getLastValidatedDateForLocation was rewritten for speed (see last-updates.js); it must keep
// returning exactly what get_last_validated_date_for_location() does, which test/setup.js
// installs with the location-slugs migration. Each case checks both against the expected date.
const { sequelize, Sequelize } = models;

const select = (sql, replacements) => sequelize.query(sql, {
  replacements,
  type: Sequelize.QueryTypes.SELECT,
});

const viaQuery = async (locationId) => {
  const [{ lastValidatedDateForLocation }] = await getLastValidatedDateForLocation(locationId);
  return lastValidatedDateForLocation && lastValidatedDateForLocation.toISOString();
};

const viaFunction = async (locationId) => {
  const [{ date }] = await select(
    'SELECT get_last_validated_date_for_location(:locationId) AS date',
    { locationId },
  );
  return date && date.toISOString();
};

const insertRow = async (table, columns) => {
  const names = ['id', ...Object.keys(columns), 'created_at', 'updated_at'];
  const values = [
    'gen_random_uuid()',
    ...Object.keys(columns).map(name => `:${name}`),
    'now()',
    'now()',
  ];
  const [[{ id }]] = await sequelize.query(`INSERT INTO ${table} (${names.join(', ')})
    VALUES (${values.join(', ')}) RETURNING id`, { replacements: columns });
  return id;
};

let clock = Date.parse('2026-01-01T00:00:00Z');
// Each audit row is a minute newer than the last, so the newest one identifies the expected date.
const audit = async (resourceTable, resourceId) => {
  clock += 60 * 1000;
  const at = new Date(clock).toISOString();
  await sequelize.query(`INSERT INTO metadata
      (id, resource_id, resource_table, last_action_date, last_action_type, field_name,
        created_at, updated_at)
    VALUES (gen_random_uuid(), :resourceId, :resourceTable, :at, 'update', 'x', :at, :at)`, {
    replacements: { resourceId, resourceTable, at },
  });
  return at;
};

describe('getLastValidatedDateForLocation', () => {
  let organization;

  const createLocation = async (services = []) => {
    const location = await models.Location.create({
      name: 'Audited location',
      organization_id: organization.id,
    });
    await location.setServices(services);
    return location;
  };

  const createService = () => models.Service.create({
    name: 'Audited service',
    organization_id: organization.id,
  });

  beforeAll(async () => {
    organization = await models.Organization.create({ name: 'Last Validated Org' });
  });

  it('takes the newest audit row of the location and of every kind of child row', async () => {
    const services = [await createService(), await createService()];
    const location = await createLocation(services);
    const [first, second] = services.map(service => service.id);
    const parameter = await insertRow('eligibility_parameters', { name: 'age' });
    const attribute = await insertRow('taxonomy_specific_attributes', { name: 'attr' });
    const language = await insertRow('languages', {});

    const resources = [
      ['locations', location.id],
      ['services', first],
      ['services', second],
      ['accessibility_for_disabilities', await insertRow('accessibility_for_disabilities', {
        location_id: location.id,
      })],
      ['service_languages', await insertRow('service_languages', {
        service_id: second, language_id: language,
      })],
      ['holiday_schedules', await insertRow('holiday_schedules', {
        service_id: first, closed: true,
      })],
      ['service_areas', await insertRow('service_areas', {
        // A Postgres array literal: Sequelize would expand a JS array into a list.
        service_id: second, postal_codes: '{10027}',
      })],
      ['eligibility', await insertRow('eligibility', {
        service_id: first, parameter_id: parameter, eligible_values: '["18"]',
      })],
      ['service_taxonomy_specific_attributes', await insertRow(
        'service_taxonomy_specific_attributes',
        { service_id: second, attribute_id: attribute, values: '["x"]' },
      )],
      ['required_documents', await insertRow('required_documents', { service_id: first })],
      ['documents_infos', await insertRow('documents_infos', { service_id: second })],
      ['phones', await insertRow('phones', { service_id: first, number: '1' })],
      ['phones', await insertRow('phones', { location_id: location.id, number: '2' })],
      ['event_related_info', await insertRow('event_related_info', {
        service_id: second, event: 'CLOSURE', information: 'i',
      })],
      ['event_related_info', await insertRow('event_related_info', {
        location_id: location.id, event: 'CLOSURE', information: 'i',
      })],
    ];

    expect(await viaQuery(location.id)).toBeNull();
    expect(await viaFunction(location.id)).toBeNull();

    // Making each resource the newest in turn shows every one of them is looked up.
    // eslint-disable-next-line no-restricted-syntax
    for (const [table, id] of resources) {
      // eslint-disable-next-line no-await-in-loop
      const at = await audit(table, id);
      // eslint-disable-next-line no-await-in-loop
      expect([table, await viaQuery(location.id)]).toEqual([table, at]);
      // eslint-disable-next-line no-await-in-loop
      expect([table, await viaFunction(location.id)]).toEqual([table, at]);
    }
  }, 30000);

  it('finds a location phone on a location without services', async () => {
    const location = await createLocation();
    const phone = await insertRow('phones', { location_id: location.id, number: '3' });
    const at = await audit('phones', phone);

    expect(await viaQuery(location.id)).toBe(at);
    expect(await viaFunction(location.id)).toBe(at);
  });

  it("ignores audit rows of other locations, other services and other tables' ids", async () => {
    const service = await createService();
    const location = await createLocation([service]);
    const other = await createLocation([await createService()]);
    const at = await audit('locations', location.id);

    await audit('locations', other.id);
    // A newer row with this location's id under a table the location's rows don't live in.
    await audit('streetviews', location.id);
    await audit('holiday_schedules', service.id);

    expect(await viaQuery(location.id)).toBe(at);
    expect(await viaFunction(location.id)).toBe(at);
  });
});
