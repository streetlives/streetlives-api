// locations_geocoded_metadata gives get_slug() a location's neighborhood. Since
// 20250209210826-city-council-districts it has cross-joined seventeen LATERAL lookups, so a
// location that falls outside any one of those areas (most are outside every *_water_areas
// district) has no row at all. get_slug() then finds no neighborhood, and every slug generated
// since has been organization name alone, plus the street address whenever that was taken: on
// production, 365 of 2,449 locations were left in the view.
//
// This makes every lookup optional (LEFT JOIN LATERAL ... ON true), so a location keeps its row
// with a NULL for each area it isn't in. Columns, their order and their types are unchanged:
// custom-analytics reads this view by column position.
//
// It also corrects four neighborhood names misspelled in the geometry dataset
// (streetlives/streetlives-api#258), before the follow-up migration puts them into slugs. The
// dataset is downloaded by 20240523021218-initialize-neighborhood-geometries, so correcting the
// rows here covers fresh databases as well as existing ones.

const SPELLINGS = [
  ['Mrrisania', 'Morrisania'],
  ['Scarrett City', 'Starrett City'],
  ['Tomkinsville', 'Tompkinsville'],
  ['Waterleigh', 'Westerleigh'],
];

const DISTRICT_TYPES = [
  ['school_district', 'school_district_id', 'school'],
  ['congressional_district', 'congressional_district_id', 'congressional'],
  ['community_district', 'community_district_id', 'community'],
  ['state_assembly_district', 'state_assembly_district_id', 'state_assembly_district'],
  ['state_assembly_district_water_areas', 'state_assembly_district_water_areas_district_id',
    'state_assembly_district_water_areas'],
  ['us_congressional_district', 'us_congressional_district_id', 'us_congressional_district'],
  ['us_congressional_district_water_areas', 'us_congressional_district_water_areas_district_id',
    'us_congressional_district_water_areas'],
  ['state_senate_district', 'state_senate_district_id', 'state_senate_district'],
  ['state_senate_district_water_areas', 'state_senate_district_water_areas_district_id',
    'state_senate_district_water_areas'],
  ['municipal_court_district', 'municipal_court_district_id', 'municipal_court_district'],
  ['municipal_court_district_water_areas', 'municipal_court_district_water_areas_district_id',
    'municipal_court_district_water_areas'],
  ['city_council_district', 'city_council_district_id', 'city_council_district'],
  ['city_council_district_water_areas', 'city_council_district_water_areas_district_id',
    'city_council_district_water_areas'],
  ['election_district', 'election_district_id', 'election_district'],
  ['election_district_water_areas', 'election_district_water_areas_district_id',
    'election_district_water_areas'],
];

const CONTAINS = 'ST_Contains(%s.geometry, ST_SetSRID(l.position, 4326))';

const lookups = [
  ['neighborhoods', 'neighborhood',
    `SELECT nng.neighborhood FROM nyc_neighborhood_geometries nng
      WHERE ${CONTAINS.replace('%s', 'nng')}`],
  ['boroughs', 'borough',
    `SELECT nng.borough FROM nyc_neighborhood_geometries nng
      WHERE ${CONTAINS.replace('%s', 'nng')}`],
  ...DISTRICT_TYPES.map(([alias, column, type]) => [alias, column,
    `SELECT nd.district_id AS ${column} FROM nyc_districts nd
      WHERE ${CONTAINS.replace('%s', 'nd')} AND nd.type = '${type}'`]),
];

// optional: LEFT JOIN LATERAL ... ON true. Otherwise the comma (inner) joins being replaced.
const viewSql = optional => `CREATE OR REPLACE VIEW locations_geocoded_metadata AS
  SELECT l.id AS location_id,
    ${lookups.map(([alias, column]) => `${alias}.${column}`).join(',\n    ')}
  FROM locations l
  ${lookups.map(([alias, , select]) => (optional
    ? `LEFT JOIN LATERAL (${select}) ${alias} ON true`
    : `, LATERAL (${select}) ${alias}`)).join('\n  ')}`;

const respell = (queryInterface, transaction) => Promise.all(SPELLINGS.map(([from, to]) =>
  queryInterface.sequelize.query(
    'UPDATE nyc_neighborhood_geometries SET neighborhood = :to WHERE neighborhood = :from',
    { replacements: { from, to }, transaction },
  )));

export default {
  viewSql,
  SPELLINGS,

  up: queryInterface => queryInterface.sequelize.transaction(async (transaction) => {
    await respell(queryInterface, transaction);
    await queryInterface.sequelize.query(viewSql(true), { transaction });
  }),

  // Restores the inner joins. The spellings stay corrected: reversing them would also rename any
  // polygon that was spelled correctly to begin with.
  down: queryInterface => queryInterface.sequelize.query(viewSql(false)),
};
