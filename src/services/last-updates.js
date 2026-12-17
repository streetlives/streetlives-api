import models from '../models';

// The latest audited change to a location or anything hanging off it: its services and their
// languages, holiday hours, service areas, eligibility, attributes, documents, phones and event
// info, and its own accessibility, phones and event info. Same result as the database function
// get_last_validated_date_for_location().
//
// It lists those rows' ids first and then looks up each one's audit rows through the
// metadata_resource_id index. The query it replaces joined every child table at once and matched
// metadata on a chain of ORs, which multiplies a location's child rows together: for the largest
// locations Postgres compared over 100 million row pairs, took 47 s and hit production's 30 s
// statement timeout, so /locations-by-slug answered 500 for them. The lateral lookup is what keeps
// the plan on the index; a plain join to metadata lets the planner fall back to hashing the whole
// table.
const LAST_VALIDATED_DATE_FOR_LOCATION_QUERY = `
  with location_services as (
    select service_id as id from service_at_locations where location_id = $1
  ),
  audited as (
    select 'locations' as resource_table, $1::uuid as resource_id
    union all
    select 'services', id from location_services
    union all
    select 'accessibility_for_disabilities', id
      from accessibility_for_disabilities where location_id = $1
    union all
    select 'service_languages', id
      from service_languages where service_id in (select id from location_services)
    union all
    select 'holiday_schedules', id
      from holiday_schedules where service_id in (select id from location_services)
    union all
    select 'service_areas', id
      from service_areas where service_id in (select id from location_services)
    union all
    select 'eligibility', id
      from eligibility where service_id in (select id from location_services)
    union all
    select 'service_taxonomy_specific_attributes', id
      from service_taxonomy_specific_attributes
      where service_id in (select id from location_services)
    union all
    select 'required_documents', id
      from required_documents where service_id in (select id from location_services)
    union all
    select 'documents_infos', id
      from documents_infos where service_id in (select id from location_services)
    union all
    select 'phones', id
      from phones where service_id in (select id from location_services) or location_id = $1
    union all
    select 'event_related_info', id
      from event_related_info
      where service_id in (select id from location_services) or location_id = $1
  )
  select max(latest.created_at) as "lastValidatedDateForLocation"
  from audited
  cross join lateral (
    select max(metadata.created_at) as created_at
    from metadata
    where metadata.resource_id = audited.resource_id
      and metadata.resource_table = audited.resource_table
  ) latest
`;

export const getLastValidatedDateForLocation = async locationId => models.sequelize.query(
  LAST_VALIDATED_DATE_FOR_LOCATION_QUERY,
  {
    bind: [locationId],
    type: models.Sequelize.QueryTypes.SELECT,
  },
);

export const getMetadataForLocation = async (location, address) => {
  const phoneIds = location.Phones.map(({ id }) => id);
  const eventRelatedInfoIds = location.EventRelatedInfos.map(({ id }) => id);
  // Streetview lives in its own table, so its metadata is keyed to the streetview
  // row rather than the location and never turns up in locationMetadata. Roll it
  // up into a single `streetview` field the way phones and event info are. Like
  // those two, this covers live rows only: clearing an override deletes the row,
  // and the field goes back to reading as unset.
  const streetviewIds = location.Streetview ? [location.Streetview.id] : [];
  // Same reasoning for the organization-provided photo: its metadata is keyed
  // to the photo row. Live rows only - removing the photo deletes the row and
  // the field reads as unset again, as it does for streetview.
  const photoIds = location.LocationPhoto ? [location.LocationPhoto.id] : [];
  const [
    locationMetadata,
    organizationMetadata,
    addressMetadata,
    phonesLatestUpdate,
    eventInfoLatestUpdate,
    streetviewLatestUpdate,
    photoLatestUpdate,
  ] = await Promise.all([
    models.Metadata.getLastUpdateDatesForResourceFields(location.id),
    models.Metadata.getLastUpdateDatesForResourceFields(location.organization_id),
    models.Metadata.getLastUpdateDatesForResourceFields(address.id),
    models.Metadata.getLatestUpdateDateForResources(phoneIds),
    models.Metadata.getLatestUpdateDateForResources(eventRelatedInfoIds),
    models.Metadata.getLatestUpdateDateForResources(streetviewIds),
    models.Metadata.getLatestUpdateDateForResources(photoIds),
  ]);

  const sources = [...new Set(await models.Metadata.getSourcesForResources([
    location.id,
    location.organization_id,
    address.id,
    ...phoneIds,
    ...eventRelatedInfoIds,
    ...streetviewIds,
    ...photoIds,
  ]))];

  return {
    location: [
      ...locationMetadata,
      ...(phonesLatestUpdate ?
        [{ field_name: 'phones', last_action_date: phonesLatestUpdate }] :
        []),
      ...(eventInfoLatestUpdate ?
        [{ field_name: 'eventRelatedInfo', last_action_date: eventInfoLatestUpdate }] :
        []),
      ...(streetviewLatestUpdate ?
        [{ field_name: 'streetview', last_action_date: streetviewLatestUpdate }] :
        []),
      ...(photoLatestUpdate ?
        [{ field_name: 'photo', last_action_date: photoLatestUpdate }] :
        []),
    ],
    organization: organizationMetadata,
    address: addressMetadata,
    sources,
  };
};

const getMetadataForServiceDocuments = async (service) => {
  if (!service.DocumentsInfo) {
    return null;
  }

  const [
    proofsLatestUpdate,
    documentsInfoMetadata,
  ] = await Promise.all([
    models.Metadata.getLatestUpdateDateForResources(service.RequiredDocuments.map(doc => doc.id)),
    models.Metadata.getLastUpdateDatesForResourceFields(service.DocumentsInfo.id),
  ]);

  const documentsMetadata = [...documentsInfoMetadata];
  if (proofsLatestUpdate) {
    documentsMetadata.push({
      field_name: 'proofs',
      last_action_date: proofsLatestUpdate,
    });
  }

  return documentsMetadata;
};

export const getMetadataForService = async (service) => {
  const latestUpdateForServiceRows = table =>
    models.Metadata.getLatestUpdateDateForLinkedResources(table, 'service_id', service.id);

  const [
    serviceMetadata,
    hoursLatestUpdate,
    irregularHoursLatestUpdate,
    languagesLatestUpdate,
    eventRelatedInfoLatestUpdate,
    taxonomySpecificAttributesUpdates,
    eligibilityMetaDataUpdate
  ] = await Promise.all([
    models.Metadata.getLastUpdateDatesForResourceFields(service.id),
    latestUpdateForServiceRows('regular_schedules'),
    latestUpdateForServiceRows('holiday_schedules'),
    latestUpdateForServiceRows('service_languages'),
    models.Metadata.getLatestUpdateDateForResources(service.EventRelatedInfos.map(info => info.id)),
    models.Metadata
      .getLatestUpdateDatePerResource(service
        .ServiceTaxonomySpecificAttributes.map(a => a.id)),
    latestUpdateForServiceRows('eligibility'),
  ]);

  const serviceWithAdditionalMetadata = [...serviceMetadata];


  if(eligibilityMetaDataUpdate) {
    serviceWithAdditionalMetadata.push({
      field_name: 'who_does_it_serve',
      last_action_date: eligibilityMetaDataUpdate
    })
  }
  if (hoursLatestUpdate) {
    serviceWithAdditionalMetadata.push({
      field_name: 'hours',
      last_action_date: hoursLatestUpdate,
    });
  }
  if (irregularHoursLatestUpdate) {
    serviceWithAdditionalMetadata.push({
      field_name: 'irregularHours',
      last_action_date: irregularHoursLatestUpdate,
    });
  }
  if (languagesLatestUpdate) {
    serviceWithAdditionalMetadata.push({
      field_name: 'languages',
      last_action_date: languagesLatestUpdate,
    });
  }
  if (eventRelatedInfoLatestUpdate) {
    serviceWithAdditionalMetadata.push({
      field_name: 'eventRelatedInfo',
      last_action_date: eventRelatedInfoLatestUpdate,
    });
  }

  const documentsMetadata = await getMetadataForServiceDocuments(service);

  const taxonomyAttrByResourceId = {};
  service.ServiceTaxonomySpecificAttributes.forEach((a) => {
    if (a.attribute && a.attribute.name) {
      taxonomyAttrByResourceId[a.id] = a.attribute.name;
    }
  });
  taxonomySpecificAttributesUpdates.forEach((m) => {
    const fieldName = taxonomyAttrByResourceId[m.resource_id];
    if (!fieldName) return;
    serviceWithAdditionalMetadata.push({
      field_name: fieldName,
      last_action_date: m.last_action_date,
    });
  });

  const sources = [...new Set(await models.Metadata.getSourcesForResources([
    service.id,
    ...service.RegularSchedules.map(({ id }) => id),
    ...service.HolidaySchedules.map(({ id }) => id),
    ...service.Languages.map(({ id }) => id),
    ...service.EventRelatedInfos.map(({ id }) => id),
    ...service.RequiredDocuments.map(({ id }) => id),
    ...(service.DocumentsInfo ? [service.DocumentsInfo.id] : []),
  ]))];

  return {
    service: serviceWithAdditionalMetadata,
    documents: documentsMetadata,
    sources,
  };
};

export default {
  getMetadataForLocation,
  getMetadataForService,
};
