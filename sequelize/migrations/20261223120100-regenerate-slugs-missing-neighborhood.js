// Regenerates the slugs that lost their neighborhood while locations_geocoded_metadata dropped
// most locations (see 20261223120000-optional-geocoded-metadata-lookups, which must run first).
//
// A location is regenerated when the view now gives it a neighborhood and either:
//   - its slug was set on or after 2025-02-12, the first day the view's gap shows in production
//     slugs, and doesn't contain that neighborhood; or
//   - it is in a neighborhood whose name the migration before corrected, and its slug is the
//     organization name followed by the misspelled name (with or without an address after it).
// Slugs set earlier that lack the neighborhood predate the gap and are left alone.
//
// Each slug comes from get_slug(), so the rules are the ones every slug already follows: the
// organization name and neighborhood, then the street address if that's taken, then a number.
// Because whoever goes first gets the shorter slug, locations reclaiming a slug they used to have
// go first, then the oldest. On the production data of 2026-12-23 this changed 774 slugs.
//
// The locations_update trigger saves each old slug to location_slug_redirects, but only when the
// slug isn't saved already. Where it was saved pointing at another location, it is repointed to the
// location that actually held it, so the old URL keeps leading to the page it led to. A new slug
// that is still saved as another location's redirect is repointed too, so it can't send visitors
// to that other location once this one moves on.
//
// Slugs aren't validation data: handle_locations_update_trigger ignores the slug column, so this
// leaves last_validated_at alone. The response cache can't see these writes; set a new
// CACHE_KEY_PREFIX after deploying. down is a no-op: every replaced slug redirects to its location.

const GAP_STARTED = '2025-02-12';

// [misspelled, corrected], as in 20261223120000-optional-geocoded-metadata-lookups.
const MISSPELLINGS = [
  ['Mrrisania', 'Morrisania'],
  ['Scarrett City', 'Starrett City'],
  ['Tomkinsville', 'Tompkinsville'],
  ['Waterleigh', 'Westerleigh'],
];

const SELECT_CANDIDATES = `
  WITH current AS (
    SELECT l.id, l.slug, l.created_at, o.name AS organization_name,
      (SELECT m.neighborhood FROM locations_geocoded_metadata m
        WHERE m.location_id = l.id LIMIT 1) AS neighborhood,
      (SELECT max(r.created_at) FROM location_slug_redirects r
        WHERE r.location_id = l.id) AS last_redirect_at
    FROM locations l
    LEFT JOIN organizations o ON o.id = l.organization_id
    WHERE l.slug IS NOT NULL
  )
  SELECT c.id, c.slug, c.created_at,
    EXISTS (
      SELECT 1 FROM location_slug_redirects r
      WHERE r.location_id = c.id
        AND r.slug = translate_slug_characters(c.organization_name || ' ' || c.neighborhood)
    ) AS reclaims_old_slug
  FROM current c
  WHERE c.neighborhood IS NOT NULL
    AND (
      (GREATEST(c.created_at, c.last_redirect_at) >= :gapStarted
        AND position(translate_slug_characters(c.neighborhood) IN c.slug) = 0)
      OR EXISTS (
        SELECT 1 FROM unnest(ARRAY[:misspelled]::varchar[], ARRAY[:corrected]::varchar[])
          AS spelling(misspelled, corrected),
          translate_slug_characters(c.organization_name || ' ' || spelling.misspelled)
          AS old_prefix(slug)
        WHERE c.neighborhood = spelling.corrected
          AND (c.slug = old_prefix.slug OR c.slug LIKE old_prefix.slug || '-%')
      )
    )`;

const REGENERATE = `
  DO $$
  DECLARE
    candidate record;
    new_slug varchar;
    changed int := 0;
  BEGIN
    FOR candidate IN
      SELECT * FROM slug_regeneration_candidates
      ORDER BY reclaims_old_slug DESC, created_at, id
    LOOP
      new_slug := get_slug(candidate.id);
      CONTINUE WHEN new_slug IS NULL OR new_slug = candidate.slug;

      -- Only if nothing else has changed the slug since it was selected.
      UPDATE locations SET slug = new_slug WHERE id = candidate.id AND slug = candidate.slug;
      CONTINUE WHEN NOT FOUND;

      UPDATE location_slug_redirects SET location_id = candidate.id, updated_at = NOW()
      WHERE slug IN (candidate.slug, new_slug) AND location_id <> candidate.id;

      changed := changed + 1;
    END LOOP;

    RAISE NOTICE 'Regenerated % location slugs', changed;
    PERFORM set_config('slug_regeneration.changed', changed::text, true);
  END $$`;

export default {
  GAP_STARTED,
  MISSPELLINGS,
  SELECT_CANDIDATES,

  up: queryInterface => queryInterface.sequelize.transaction(async (transaction) => {
    const run = (sql, options = {}) => queryInterface.sequelize.query(sql, {
      transaction,
      ...options,
    });

    // The production role has a 30s statement_timeout; the view's geometry lookups for every
    // location take longer than that.
    await run("SET LOCAL statement_timeout = '15min'");
    await run(`CREATE TEMP TABLE slug_regeneration_candidates ON COMMIT DROP AS
      ${SELECT_CANDIDATES}`, {
      replacements: {
        gapStarted: GAP_STARTED,
        misspelled: MISSPELLINGS.map(([misspelled]) => misspelled),
        corrected: MISSPELLINGS.map(([, corrected]) => corrected),
      },
    });
    await run(REGENERATE);
    const [{ changed }] = await run(
      "SELECT current_setting('slug_regeneration.changed') AS changed",
      { type: queryInterface.sequelize.QueryTypes.SELECT },
    );
    // eslint-disable-next-line no-console
    console.log(`Regenerated ${changed} location slugs`);
  }),

  down: async () => {},
};
