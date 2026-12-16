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
//   the transaction, so a bulk UPDATE gives every location it touches one identical value;
// - the stamp is over a minute newer than the location's latest audited change, so a location
//   edited since then (and audited) is left as it is;
// - no audit row that links to the location or one of its services (field_name service_id or
//   location_id, the id in replacement_value for a create or update and previous_value for a
//   delete) is from within a minute before the stamp or later.
//
// The last check is what tells a person's edit from a migration once the edited row is gone. A
// person adding a holiday schedule to a service of five locations also stamps all five with one
// NOW(); if that schedule is deleted afterwards, get_last_validated_date_for_location() can no
// longer reach its audit rows, since it joins them through rows that still exist. They still
// name the service, though, and the migrations wrote no audit rows at all.
//
// A location with no audited change at all is left alone, since there is no value to restore.
//
// Against production on 2026-12-16 this selects 1,492 of the 1,501 locations stamped at
// 2026-12-05 12:18:17.525435 and 12:18:24.397986 UTC. Of the other nine, one was edited and
// audited on 2026-12-13, and eight had audited changes after the stamp to rows that fire no
// validation trigger (service categories, Street View, a removed service): rolling those back to
// October or November would hide a December edit, so they keep the stamp.
//
// Updating last_validated_at fires no trigger (locations_update_trigger watches name,
// organization and additional_info only) and writes no metadata, so it does not repeat the
// problem it fixes.
//
// Finding the locations takes about a minute on production, whose streetlives role has
// statement_timeout = 30s; the first production run was cancelled by it. So the migration raises
// the timeout for its own transaction only (SET LOCAL), and works out the new values with a read
// before it writes. The UPDATE then takes milliseconds, so location rows are locked only that
// long, and it skips any location whose last_validated_at changed while the read ran: that is a
// real edit, which must not be overwritten.
const SET_TIMEOUT = "SET LOCAL statement_timeout = '15min'";

const SELECT_RESTORES = `
  CREATE TEMPORARY TABLE restore_last_validated ON COMMIT DROP AS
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
  links AS (
    SELECT bulk_stamped.id, sal.service_id::text AS link
    FROM bulk_stamped
    JOIN service_at_locations sal ON sal.location_id = bulk_stamped.id
    UNION
    SELECT id, id::text FROM bulk_stamped
  ),
  linked_audit AS (
    SELECT links.id, max(metadata.created_at) AS latest
    FROM links
    JOIN metadata ON COALESCE(metadata.replacement_value, metadata.previous_value) = links.link
    WHERE metadata.field_name IN ('service_id', 'location_id')
    GROUP BY links.id
  ),
  restored AS (
    SELECT bulk_stamped.id, bulk_stamped.last_validated_at, linked_audit.latest AS linked,
      get_last_validated_date_for_location(bulk_stamped.id) AS audited
    FROM bulk_stamped
    LEFT JOIN linked_audit ON linked_audit.id = bulk_stamped.id
  )
  SELECT id, last_validated_at AS stamp, audited
  FROM restored
  WHERE audited IS NOT NULL
    AND last_validated_at > audited + interval '1 minute'
    AND (linked IS NULL OR linked < last_validated_at - interval '1 minute')
`;

const RESTORE = `
  UPDATE locations
  SET last_validated_at = restore_last_validated.audited
  FROM restore_last_validated
  WHERE locations.id = restore_last_validated.id
    AND locations.last_validated_at = restore_last_validated.stamp
  RETURNING locations.id
`;

export default {
  up: async (queryInterface) => {
    const { sequelize } = queryInterface;
    const restored = await sequelize.transaction(async (transaction) => {
      await sequelize.query(SET_TIMEOUT, { transaction });
      await sequelize.query(SELECT_RESTORES, { transaction });
      const [rows] = await sequelize.query(RESTORE, { transaction });
      return rows;
    });
    // eslint-disable-next-line no-console
    console.log(`Restored last_validated_at on ${restored.length} locations`);
  },

  // The stamps being undone record no edit, so there is nothing worth putting back.
  down: async () => {},
};
