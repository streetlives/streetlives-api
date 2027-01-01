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
// CACHE_KEY_PREFIX after deploying, and again after a revert.
//
// up records what it changes in slug_regeneration_changes and slug_regeneration_redirects, and down
// restores the slugs and redirects from them. down leaves alone a location whose slug has changed
// again since, or whose old slug another location has taken, and logs it. The slugs it takes back
// keep redirecting to their location, so links made in the meantime still work. Until this
// migration is removed or fixed, the next db:migrate after a revert applies it again.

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

const CREATE_CHANGE_RECORD = `
  CREATE TABLE IF NOT EXISTS slug_regeneration_changes (
    location_id uuid PRIMARY KEY,
    old_slug varchar(255) NOT NULL,
    new_slug varchar(255) NOT NULL,
    position bigserial,
    restored boolean NOT NULL DEFAULT false
  );
  -- Where each old and new slug redirected before; NULL if it didn't.
  CREATE TABLE IF NOT EXISTS slug_regeneration_redirects (
    slug varchar(255) PRIMARY KEY,
    location_id uuid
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

      -- Before the update, whose trigger adds a redirect.
      INSERT INTO slug_regeneration_redirects (slug, location_id)
      SELECT touched.slug, r.location_id
      FROM unnest(ARRAY[candidate.slug, new_slug]) AS touched(slug)
      LEFT JOIN location_slug_redirects r ON r.slug = touched.slug
      ON CONFLICT DO NOTHING;

      -- Only if nothing else has changed the slug since it was selected.
      UPDATE locations SET slug = new_slug WHERE id = candidate.id AND slug = candidate.slug;
      CONTINUE WHEN NOT FOUND;

      UPDATE location_slug_redirects SET location_id = candidate.id, updated_at = NOW()
      WHERE slug IN (candidate.slug, new_slug) AND location_id <> candidate.id;

      INSERT INTO slug_regeneration_changes (location_id, old_slug, new_slug)
      VALUES (candidate.id, candidate.slug, new_slug)
      ON CONFLICT (location_id) DO UPDATE SET new_slug = EXCLUDED.new_slug;

      changed := changed + 1;
    END LOOP;

    RAISE NOTICE 'Regenerated % location slugs', changed;
    PERFORM set_config('slug_regeneration.changed', changed::text, true);
  END $$`;

// Last change first: a location can have been given a slug that another had just left, and has to
// give it up before the other can have it back.
const RESTORE = `
  DO $$
  DECLARE
    change record;
  BEGIN
    FOR change IN SELECT * FROM slug_regeneration_changes ORDER BY position DESC
    LOOP
      UPDATE locations SET slug = change.old_slug
      WHERE id = change.location_id AND slug = change.new_slug
        AND NOT slug_exists(change.old_slug, change.location_id);

      IF FOUND THEN
        UPDATE slug_regeneration_changes SET restored = true
        WHERE location_id = change.location_id;
      END IF;
    END LOOP;

    -- Redirects that up added from slugs that are in use again.
    DELETE FROM location_slug_redirects r
    USING slug_regeneration_changes c, slug_regeneration_redirects before
    WHERE c.restored AND r.slug = c.old_slug
      AND before.slug = r.slug AND before.location_id IS NULL;

    -- Redirects that up repointed. One whose location has been deleted would be gone anyway.
    UPDATE location_slug_redirects r SET location_id = before.location_id, updated_at = NOW()
    FROM slug_regeneration_changes c, slug_regeneration_redirects before
    WHERE c.restored AND r.slug IN (c.old_slug, c.new_slug)
      AND before.slug = r.slug AND before.location_id <> r.location_id
      AND EXISTS (SELECT 1 FROM locations l WHERE l.id = before.location_id);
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
    await run(CREATE_CHANGE_RECORD);
    await run(REGENERATE);
    const [{ changed }] = await run(
      "SELECT current_setting('slug_regeneration.changed') AS changed",
      { type: queryInterface.sequelize.QueryTypes.SELECT },
    );
    // eslint-disable-next-line no-console
    console.log(`Regenerated ${changed} location slugs`);
  }),

  down: queryInterface => queryInterface.sequelize.transaction(async (transaction) => {
    const { SELECT } = queryInterface.sequelize.QueryTypes;
    const run = (sql, options = {}) => queryInterface.sequelize.query(sql, {
      transaction,
      ...options,
    });

    // Stage ran this migration before it recorded its changes.
    const [{ recorded }] = await run(
      "SELECT to_regclass('slug_regeneration_changes') IS NOT NULL AS recorded",
      { type: SELECT },
    );
    if (!recorded) {
      throw new Error('Cannot restore the old slugs: this database has no '
        + 'slug_regeneration_changes table, so the migration ran here before it recorded them.');
    }

    await run("SET LOCAL statement_timeout = '15min'");
    await run(RESTORE);
    const changes = await run(
      `SELECT c.*, l.slug AS current_slug FROM slug_regeneration_changes c
        LEFT JOIN locations l ON l.id = c.location_id ORDER BY c.position`,
      { type: SELECT },
    );
    await run('DROP TABLE slug_regeneration_changes, slug_regeneration_redirects');

    const skipped = changes.filter(change => !change.restored);
    /* eslint-disable no-console */
    console.log(`Restored ${changes.length - skipped.length} location slugs`);
    skipped.forEach(change => console.log(`Left ${change.location_id} at ${change.current_slug} `
      + `(was ${change.old_slug}, regenerated as ${change.new_slug})`));
    /* eslint-enable no-console */
  }),
};
