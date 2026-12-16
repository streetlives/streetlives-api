// Repairs locations.last_validated_at after the holiday-schedules migrations falsely "validated"
// every location with holiday hours.
//
// 20261019120000-holiday-schedules-hsds-recurrence and 20261030120000-holiday-schedules-series
// backfill holiday_schedules with bulk UPDATEs. Each updated row fires
// holiday_schedules_update_trigger, which stamps last_validated_at = NOW() on every location of
// the row's service, so ~1,500 production locations showed as validated on the day of the
// 2026-12-05 release although nobody had touched them.
//
// The value to go back to is the location's latest audited change,
// get_last_validated_date_for_location(), as 20260604000001-migrate-covid19-event-to-closure
// does. The migration cannot know exactly when the bad stamps happened (Stage and production ran
// the migrations at different times), so it selects them by what they look like:
//
// - the location has holiday_schedules rows: nothing else fired the trigger;
// - the stamp is no older than 2026-10-19, before which neither migration existed;
// - five or more such locations share the exact same last_validated_at. NOW() is the start of
//   the transaction, so a bulk UPDATE gives every location it touches one identical value, which
//   a person's edits do not;
// - the stamp is over a minute newer than the location's latest audited change, so a location
//   edited since then (and audited) is left as it is.
//
// A location with no audited change at all is left alone, since there is no value to restore.
// So is a location whose newest change was to a holiday schedule deleted since: its audit rows
// can no longer be joined to the location, but it does not share a stamp with four others.
//
// Against production on 2026-12-16 this selects exactly the 1,500 locations stamped at
// 2026-12-05 12:18:17.525435 and 12:18:24.397986 UTC.
//
// Updating last_validated_at fires no trigger (locations_update_trigger watches name,
// organization and additional_info only) and writes no metadata, so it does not repeat the
// problem it fixes.
const RESTORE = `
  WITH candidates AS (
    SELECT locations.id, locations.last_validated_at
    FROM locations
    WHERE locations.last_validated_at >= '2026-10-19'
      AND EXISTS (
        SELECT 1
        FROM service_at_locations sal
        JOIN holiday_schedules ON holiday_schedules.service_id = sal.service_id
        WHERE sal.location_id = locations.id
      )
  ),
  bulk_stamped AS (
    SELECT id, last_validated_at
    FROM candidates
    WHERE last_validated_at IN (
      SELECT last_validated_at FROM candidates GROUP BY last_validated_at HAVING count(*) >= 5
    )
  ),
  restored AS (
    SELECT id, last_validated_at, get_last_validated_date_for_location(id) AS audited
    FROM bulk_stamped
  )
  UPDATE locations
  SET last_validated_at = restored.audited
  FROM restored
  WHERE locations.id = restored.id
    AND restored.audited IS NOT NULL
    AND restored.last_validated_at > restored.audited + interval '1 minute'
  RETURNING locations.id
`;

export default {
  up: async (queryInterface) => {
    const [restored] = await queryInterface.sequelize.query(RESTORE);
    // eslint-disable-next-line no-console
    console.log(`Restored last_validated_at on ${restored.length} locations`);
  },

  // The stamps being undone record no edit, so there is nothing worth putting back.
  down: async () => {},
};
