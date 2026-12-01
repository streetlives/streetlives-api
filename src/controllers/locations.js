import Joi from 'joi';
import locationSchemas from './validation/locations';
import config from '../config';
import models from '../models';
import { updateInstance, createInstance, destroyInstance } from '../services/data-changes';
import {
  getMetadataForLocation,
  getMetadataForService,
  getLastValidatedDateForLocation,
} from '../services/last-updates';
import {
  listScheduledLocationDeletions,
  restoreLocationDeletion,
  scheduleLocationDeletion,
  serializeLocationDeletionSchedule,
} from '../services/location-deletions';
import slackNotifier from '../services/slack-notifier';
import { eligibilityParams, documentTypes } from '../services/services';
import geometry from '../utils/geometry';
import { parseBoolean } from '../utils/strings';
import { convertKeyValueArrayToObject } from '../utils/api-params';
import { formatIsoWithTimezone, addDaysToDateOnly, startOfDateInTimeZone } from '../utils/times';
import { NotFoundError, ValidationError, ServiceUnavailableError } from '../utils/errors';
import { detectImage } from '../utils/image';
import { isBase64 } from '../utils/base64';
import * as photoStorage from '../services/photo-storage';
import { getCachedLocationResponse, setCachedLocationResponse } from '../services/cache';
import { redactPii } from '../utils/redact-pii';
import { getClientIp } from '../utils/request';
import { parseNaturalLanguageQuery } from './openai';

const DEFAULT_MAX_LOCATIONS_RETURNED = 1700;
const MAX_TAXONOMY_IDS = 200;

// How far around a natural-language "near <address>" anchor to search, when
// the address resolves to a point (see the nlParams.streetAddress handling in
// find below). Roughly a mile — a walkable distance in NYC.
const NL_STREET_ADDRESS_RADIUS_METERS = 1500;

const CLOSURE_EVENT_TYPE = 'CLOSURE';

// The operational columns are not part of the public contract. Kept in one
// place so the upload response and the association include agree on the shape.
// Storage internals stay out of the published payload. `url` is the portable
// representation of where the photo lives; the bucket, key and digest are how
// this deployment happens to store it, and data modelled on HSDS should not
// carry one vendor's object layout.
//
// The original a photo was cropped from, and the framing of that crop, only
// exist so a specialist can adjust the crop later. They are served to data
// entry by GET /location-photos/:locationId/source and never published.
const PRIVATE_PHOTO_FIELDS = [
  'location_id', 's3_bucket', 's3_key', 'sha256',
  'source_s3_key', 'source_content_type', 'source_width', 'source_height', 'crop', 'source_url',
];

// s3_key cannot be dropped at query level: the virtual `url` declares it as a
// dependency, so sequelize adds it back to the SELECT and it reappears in the
// serialized output. source_s3_key is the same for `source_url`, which as a
// virtual is not in the SELECT to begin with. Excluding the rest still keeps
// the join's SQL small.
const PHOTO_QUERY_KEEP = ['s3_key', 'source_s3_key', 'source_url'];
const PHOTO_QUERY_EXCLUDE = PRIVATE_PHOTO_FIELDS.filter(field => !PHOTO_QUERY_KEEP.includes(field));

/* eslint-disable no-param-reassign */
// Mutates in place deliberately: the caller holds the nested object inside an
// already-built plain location, and rebuilding that tree to drop four keys
// would be worse than saying so here.
const scrubPhoto = (photo) => {
  if (!photo) return photo;
  PRIVATE_PHOTO_FIELDS.forEach((field) => { delete photo[field]; });
  return photo;
};
/* eslint-enable no-param-reassign */

const toPublicPhoto = instance => scrubPhoto(instance.get({ plain: true }));

// Decodes an uploaded image and checks it really is the image it claims to be.
// `label` names it in errors, since one request can carry two. The size cap is
// checked by the caller, which knows the whole request's total.
const decodePhoto = (data, contentType, label) => {
  if (!isBase64(data)) {
    throw new ValidationError(`${label} data must be base64 with padding`);
  }

  const body = Buffer.from(data, 'base64');
  if (body.length === 0) {
    throw new ValidationError(`Uploaded ${label.toLowerCase()} is empty`);
  }

  // The declared type is not trusted: these bytes end up on a public CDN
  // under whatever type we record, so an `image/png` label on an SVG or an
  // HTML document would become stored XSS on the CDN domain.
  const detected = detectImage(body);
  if (!detected) {
    throw new ValidationError('Unrecognized image data');
  }
  if (detected.contentType !== contentType) {
    const message = `Declared content type ${contentType} does not match `
      + `the uploaded ${label.toLowerCase()} (${detected.contentType})`;
    throw new ValidationError(message);
  }

  return { body, ...detected, sha256: photoStorage.hashPhoto(body) };
};

// Writes a decoded image to storage and resolves to its key.
const storePhoto = async (locationId, { body, contentType, sha256 }) => {
  const key = photoStorage.buildObjectKey({ locationId, sha256, contentType });
  await photoStorage.putPhoto({
    key, body, contentType, locationId, sha256,
  });
  return key;
};

const isLocationClosed = (eventRelatedInfos) => {
  if (!eventRelatedInfos) {
    return false;
  }
  return eventRelatedInfos.some(info => info.event === CLOSURE_EVENT_TYPE);
};

// Get location and service associations separately to reduce SQL size
// (avoids 16KB+ queries, which would result in session pinning)
const locationAssociations = {
  include: [
    {
      model: models.Organization,
      include: [models.Phone],
    },
    models.Phone,
    models.PhysicalAddress,
    models.AccessibilityForDisabilities,
    models.EventRelatedInfo,
    models.Streetview,
    {
      model: models.LocationPhoto,
      // Operational columns stay off a public response, and leaving them out
      // keeps this join's SQL small - locationAssociations is split from
      // serviceAssociations to stay under the RDS Proxy pinning threshold.
      attributes: { exclude: PHOTO_QUERY_EXCLUDE },
    },
  ],
};
const serviceAssociations = {
  include: [
    {
      model: models.Eligibility,
      include: [models.EligibilityParameter],
    },
    {
      model: models.ServiceTaxonomySpecificAttribute,
      include: [{ model: models.TaxonomySpecificAttribute, as: 'attribute' }],
    },
    {
      model: models.Taxonomy,
      through: { attributes: [] },
    },
    models.RegularSchedule,
    models.HolidaySchedule.notExpiredInclude(),
    {
      model: models.Language,
      through: { attributes: [] },
    },
    models.RequiredDocument,
    models.DocumentsInfo,
    models.Phone,
    models.EventRelatedInfo,
    models.ServiceArea,
  ],
};

// Location info still returns `neighborhood`, but as a top-level field derived
// from location geometry rather than as address.neighborhood.
const getNeighborhoodAttributeSubquery = {
  attributes: {
    include: [
      [
        models.sequelize.literal(`(
            SELECT neighborhood
            FROM nyc_neighborhood_geometries
            WHERE ST_Contains(
              nyc_neighborhood_geometries.geometry,
              ST_SetSRID(position,4326)
            )
        )`),
        'neighborhood',
      ],
    ],
  },
};

async function handleGetInfoResponse(location, locationWithServices, excludeMetadata) {
  const {
    PhysicalAddresses: addresses,
    additional_info: additionalInfo,
    ...unchangedProps
  } = location.get({ plain: true });
  const services = locationWithServices && locationWithServices.Services
    ? locationWithServices.Services.map(s => s.get({ plain: true }))
    : [];

  if (!addresses || addresses.length !== 1) {
    throw new Error('Location does not have a valid address');
  }

  const address = addresses[0];

  scrubPhoto(unchangedProps.LocationPhoto);

  const responseData = {
    ...unchangedProps,
    additionalInfo,
    address: {
      // Do not return address.neighborhood; PhysicalAddress no longer maps that
      // legacy column after the geoquery migration. We checked the known clients
      // (yourpeer.nyc and streetlives-web), and they do not read this nested
      // field. Keep the deprecated mapping commented here to make that API
      // transition explicit; clients should use the top-level neighborhood.
      // neighborhood: address.neighborhood,
      street: address.address_1,
      city: address.city,
      region: address.region,
      state: address.state_province,
      postalCode: address.postal_code,
      country: address.country,
    },
  };

  const { EventRelatedInfos } = location;
  const closed = isLocationClosed(EventRelatedInfos);

  if (excludeMetadata) {
    const [{ lastValidatedDateForLocation }] = await getLastValidatedDateForLocation(location.id);
    return {
      ...responseData,
      Services: services,
      lastValidatedDateForLocation,
      closed,
    };
  }
  const locationMetadata = await getMetadataForLocation(location, address);
  const servicesWithMetadata = await Promise.all(services.map(async service => ({
    ...service,
    metadata: await getMetadataForService(service),
  })));

  return {
    ...responseData,
    Services: servicesWithMetadata,
    metadata: locationMetadata,
    closed,
  };
}

// When a /locations-by-slug response stops being right without any write: a holiday schedule
// is left out of it from the day after its valid_to (HolidaySchedule.notExpiredInclude, New York
// time), so the response expires at the start of that day. Null when nothing in it expires.
const responseExpiry = (response) => {
  const validTos = (response.Services || [])
    .flatMap(service => service.HolidaySchedules || [])
    .map(schedule => schedule.valid_to)
    .filter(Boolean)
    .sort();
  if (!validTos.length) {
    return null;
  }
  return startOfDateInTimeZone(addDaysToDateOnly(validTos[0], 1), 'America/New_York');
};

// Builds the GET /locations-by-slug/:slug response from Postgres, serialized once so a cache hit
// sends exactly the bytes a miss does. Resolves to { body, expiresAt } (see responseExpiry), or
// null when no location has this slug.
const buildLocationResponseBySlug = async (slug) => {
  const locations = await models.Location.findAll({
    where: { slug },
    include: locationAssociations.include,
    attributes: getNeighborhoodAttributeSubquery.attributes,
  });

  if (!locations.length) {
    return null;
  }

  const location = locations[0];

  const locationWithServices = await models.Location.findByPk(
    location.id,
    {
      include: [{
        model: models.Service,
        through: { attributes: [] },
        include: serviceAssociations.include,
      }],
      attributes: ['id'],
    },
  );

  const response = await handleGetInfoResponse(location, locationWithServices, true);
  return { body: JSON.stringify(response), expiresAt: responseExpiry(response) };
};

export default {
  find: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.find, { allowUnknown: true });

      const {
        latitude,
        longitude,
        noServices,
        radius,
        minResults,
        maxResults = DEFAULT_MAX_LOCATIONS_RETURNED,
        searchString,
        organizationName,
        zipcodes,
        taxonomyId,
        openAt,
        occasion,
        referralRequired,
        photoIdRequired,
        membership,
        gender,
        servesZipcode,
        age: _age,
        ageMin: _ageMin,
        ageMax: _ageMax,
        taxonomySpecificAttributes,
        locationFieldsOnly,
        pageNumber: _pageNumber,
        pageSize: _pageSize,
        sortBy,
        naturalLanguageQuery,
      } = req.query;

      const pageNumber = _pageNumber ? parseInt(_pageNumber, 10) : undefined;
      const pageSize = _pageNumber ? parseInt(_pageSize, 10) : undefined;
      const age = _age ? parseInt(_age, 10) : undefined;
      const ageMin = _ageMin ? parseInt(_ageMin, 10) : undefined;
      const ageMax = _ageMax ? parseInt(_ageMax, 10) : undefined;

      if (ageMin != null && ageMax != null && ageMin > ageMax) {
        throw new ValidationError('ageMin cannot be greater than ageMax');
      }

      let nlParams = null;
      if (naturalLanguageQuery) {
        // Sending naturalLanguageQuery is itself the consent signal: a client
        // must only populate this param after showing the user the
        // third-party-AI notice described in PRIVACY.md. The query text is
        // redacted and sent to OpenAI; on any failure we degrade to a local
        // keyword search on the raw query below.
        try {
          const sanitizedQuery = redactPii(naturalLanguageQuery);
          // The NL prompt describes this value as America/New_York time, so
          // format it in that zone (with its UTC offset) rather than UTC —
          // otherwise relative dates ("tonight", "tomorrow") resolve to the
          // wrong day near day boundaries.
          nlParams = await parseNaturalLanguageQuery(
            sanitizedQuery,
            formatIsoWithTimezone(new Date(), 'America/New_York'),
            getClientIp(req),
          );
        } catch (err) {
          console.error('NL query parse failed, falling back to raw search:', err.message);
        }
      }

      let attributesObject;
      if (taxonomySpecificAttributes != null) {
        try {
          attributesObject = convertKeyValueArrayToObject(taxonomySpecificAttributes);
        } catch (err) {
          throw new ValidationError(`Invalid "taxonomySpecificAttributes" param: ${err.message}`);
        }
      }

      const eligibility = {};
      if (membership != null) {
        eligibility[eligibilityParams.membership] = membership;
      }
      if (gender != null) {
        eligibility[eligibilityParams.gender] = gender;
      }
      if (age != null) {
        eligibility.age = age;
      } else if (ageMin != null || ageMax != null) {
        eligibility.ageRange = { ageMin, ageMax };
      }

      const documents = {};
      if (referralRequired != null) {
        documents[documentTypes.referralLetter] = parseBoolean(referralRequired);
      }
      if (photoIdRequired != null) {
        documents[documentTypes.photoId] = parseBoolean(photoIdRequired);
      }

      const filterParameters = {
        documents,
        eligibility,
        occasion,
        servesZipcode,
        openAt: openAt && new Date(openAt),
        taxonomySpecificAttributes: attributesObject,
      };

      if (searchString) {
        filterParameters.searchString = searchString.trim();
      }
      if (organizationName) {
        filterParameters.organizationName = organizationName.trim();
      }
      if (zipcodes && zipcodes.length) {
        filterParameters.zipcodes = zipcodes;
      }

      if (nlParams) {
        if (!filterParameters.searchString && nlParams.searchString) {
          filterParameters.searchString = nlParams.searchString;
        }
        if (!openAt && nlParams.openAt) {
          const parsedOpenAt = new Date(nlParams.openAt);
          if (!isNaN(parsedOpenAt.getTime())) {
            filterParameters.openAt = parsedOpenAt;
          }
        }
        if (!gender && nlParams.gender) {
          filterParameters.eligibility[eligibilityParams.gender] = nlParams.gender;
        }
        if (membership == null && nlParams.membership != null) {
          // The parser emits a boolean, but eligibility values are stored and
          // matched as strings (explicit query params arrive as 'true'/'false'
          // too) — the jsonb `?` containment check never matches a boolean.
          filterParameters.eligibility[eligibilityParams.membership] =
            String(nlParams.membership);
        }
        if (ageMin == null && ageMax == null && age == null) {
          if (nlParams.ageMin != null || nlParams.ageMax != null) {
            filterParameters.eligibility.ageRange = {
              ageMin: nlParams.ageMin,
              ageMax: nlParams.ageMax,
            };
          }
        }
        if (referralRequired == null && nlParams.referralRequired != null) {
          filterParameters.documents[documentTypes.referralLetter] = nlParams.referralRequired;
        }
        if (photoIdRequired == null && nlParams.photoIdRequired != null) {
          filterParameters.documents[documentTypes.photoId] = nlParams.photoIdRequired;
        }
        if (!zipcodes && nlParams.zipcodes) {
          filterParameters.zipcodes = nlParams.zipcodes;
        }
        if (nlParams.streetAddress) {
          // A street address in a natural-language query is a proximity
          // intent ("food near 123 Main St"), not a requirement that results
          // share that address string. There is no external geocoder in this
          // stack, so the address is resolved against the directory's own
          // stored addresses; a match anchors a radius filter around that
          // point, composing with any explicit position/radius params the
          // same way the extracted neighborhood/zipcode filters do. An
          // address the directory doesn't know cannot be geocoded: fall back
          // to using it as a keyword search (never as a hard address filter,
          // which would exclude every nearby service) so results stay scoped
          // rather than silently broadening to an unfiltered search.
          const anchor =
            await models.Location.findPositionByStreetAddress(nlParams.streetAddress);
          if (anchor) {
            filterParameters.proximity = {
              position: anchor,
              radiusMeters: NL_STREET_ADDRESS_RADIUS_METERS,
            };
          } else if (!filterParameters.searchString) {
            filterParameters.searchString = nlParams.streetAddress;
          }
        }
        if (nlParams.neighborhood) {
          filterParameters.neighborhood = nlParams.neighborhood;
        }
        if (!taxonomyId && nlParams.taxonomyNames && nlParams.taxonomyNames.length > 0) {
          const matchedTaxonomies = await models.Taxonomy.findAll({
            where: { name: nlParams.taxonomyNames },
          });
          if (matchedTaxonomies.length > 0) {
            const matchedIds = matchedTaxonomies.map(t => t.id);
            filterParameters.taxonomyIds = await models.Taxonomy.getAllIdsWithinTaxonomies(matchedIds);
          } else if (!filterParameters.searchString) {
            // None of the parser's taxonomy names matched a known taxonomy. Dropping
            // the constraint entirely would broaden this to an effectively unfiltered
            // search, so fall back to using the taxonomy names as a keyword search
            // string to keep the results scoped to what the user asked for.
            filterParameters.searchString = nlParams.taxonomyNames.join(' ');
          }
        }
      } else if (naturalLanguageQuery && !filterParameters.searchString) {
        filterParameters.searchString = naturalLanguageQuery.trim();
      }

      if (taxonomyId) {
        const taxonomyIds = taxonomyId.split(',').filter(Boolean);
        if (taxonomyIds.length > MAX_TAXONOMY_IDS) {
          const message = `taxonomyId query param may include at most ${MAX_TAXONOMY_IDS} IDs`;
          throw new ValidationError(message);
        }
        filterParameters.taxonomyIds = await models.Taxonomy.getAllIdsWithinTaxonomies(taxonomyIds);
      }
      const limit = pageSize || maxResults;

      const offset = pageNumber !== undefined && pageSize !== undefined ?
        pageNumber * pageSize : undefined;

      const {
        locations,
        totalNumLocations,
      } = await models.Location.search({
        position: (longitude && latitude) ? geometry.createPoint(longitude, latitude) : null,
        radius,
        minResults,
        filterParameters,
        locationFieldsOnly,
        noServices: parseBoolean(noServices),
        limit,
        offset,
        sortBy,
      });
      const plainLocations = await locations
        .map(location => location.get({ plain: true }));
      const paginationCount = Math.ceil(totalNumLocations / pageSize);

      const formattedLocations = plainLocations.map((location) => {
        // eslint-disable-next-line no-unused-vars
        const { EventRelatedInfos, Services: _Services, ...simplifiedLocation } = location;
        const closed = isLocationClosed(EventRelatedInfos);

        if (locationFieldsOnly) {
          return {
            ...simplifiedLocation,
            closed,
          };
        }

        return {
          ...location,
          closed,
        };
      });

      if (pageNumber !== undefined && pageSize !== undefined) {
        res.setHeader('Pagination-Count', paginationCount);
        res.setHeader('Total-Count', totalNumLocations);
      }
      res.send(formattedLocations);
    } catch (err) {
      next(err);
    }
  },

  getInfo: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.getInfo, { allowUnknown: true });

      const { locationId } = req.params;

      const [location, locationWithServices] = await Promise.all([
        models.Location.findByPk(
          locationId,
          {
            include: locationAssociations.include,
            attributes: getNeighborhoodAttributeSubquery.attributes,
          },
        ),
        models.Location.findByPk(
          locationId,
          {
            include: [{
              model: models.Service,
              through: { attributes: [] },
              include: serviceAssociations.include,
            }],
            attributes: ['id'],
          },
        ),
      ]);

      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const getInfoResponse = await handleGetInfoResponse(location, locationWithServices, false);
      res.send(getInfoResponse);
    } catch (err) {
      next(err);
    }
  },

  getInfoBySlug: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.getInfoBySlug, { allowUnknown: true });

      // Cache-aside (src/services/cache.js). The lookup happens before Postgres is queried,
      // which is what keeps a write committing meanwhile from leaving this response cached.
      // Only 200s are stored: a 404 sends yourpeer on to /location-slug-redirects, and caching
      // misses would let anyone fill the cache with made-up slugs.
      const { slug } = req.params;
      const { token, value: cached } = await getCachedLocationResponse(slug);
      if (cached) {
        res.set('X-Api-Cache', 'HIT').type('json').send(cached);
        return;
      }

      const built = await buildLocationResponseBySlug(slug);
      if (!built) {
        res.status(404).send({ status: 404 });
        return;
      }

      if (!config.cache.enabled) {
        res.type('json').send(built.body);
        return;
      }

      await setCachedLocationResponse(token, built.body, built.expiresAt);
      res.set('X-Api-Cache', token ? 'MISS' : 'BYPASS').type('json').send(built.body);
    } catch (err) {
      next(err);
    }
  },

  getRedirectBySlug: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.getInfoBySlug, { allowUnknown: true });

      const locationSlugs = await models.LocationSlugRedirect.findAll({
        where: {
          slug: req.params.slug,
        },
        attributes: ['slug', 'location_id'],
      });

      if (locationSlugs.length) {
        const location = await models.Location.findByPk(locationSlugs[0].location_id);
        if (!location) {
          res.status(404).send({ error: 'Location not found' });
          return;
        }

        res.send({
          id: location.id,
          slug: location.slug,
        });
      } else {
        res.status(404).send({ error: 'Location slug not found' });
      }
    } catch (err) {
      next(err);
    }
  },

  getDeletionSchedules: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.getDeletionSchedules, { allowUnknown: true });

      const organizationIds = req.userIsProvider && !req.userIsAdmin
        ? (req.userOrganizationIds || []) : null;
      const schedules = await listScheduledLocationDeletions(organizationIds);
      res.send(schedules.map(serializeLocationDeletionSchedule));
    } catch (err) {
      next(err);
    }
  },

  scheduleDeletion: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.scheduleDeletion, { allowUnknown: true });

      const { locationId } = req.params;
      const { note } = req.body;

      const schedule = await scheduleLocationDeletion(locationId, note, req.user);

      try {
        await slackNotifier.notifyLocationDeletionScheduled({
          location: schedule.Location,
          note: schedule.note,
          requestedBy: schedule.requested_by,
          deletedServiceCount: schedule.deleted_service_count,
          scheduledForPermanentDeletionAt: schedule.scheduled_for_permanent_deletion_at,
        });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('Error notifying Slack of scheduled location deletion', err);
      }

      res.status(201).send(serializeLocationDeletionSchedule(schedule));
    } catch (err) {
      next(err);
    }
  },

  restoreDeletion: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.restoreDeletion, { allowUnknown: true });

      const { locationId } = req.params;
      await restoreLocationDeletion(locationId, req.user);

      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  create: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.create, { allowUnknown: true });

      const {
        name,
        description,
        latitude,
        longitude,
        organizationId,
        address,
        additionalInfo,
        metadata,
      } = req.body;
      const position = geometry.createPoint(longitude, latitude);

      const organization = await models.Organization.findByPk(organizationId);
      if (!organization) {
        throw new NotFoundError('Organization not found');
      }

      const LocationCreateFunction = organization.createLocation.bind(organization);
      const createdLocation = await createInstance(req.user, LocationCreateFunction, {
        name,
        description,
        position,
        additional_info: additionalInfo,
      }, { metadata });

      const addressCreateFunction = createdLocation.createPhysicalAddress.bind(createdLocation);
      await createInstance(req.user, addressCreateFunction, {
        address_1: address.street,
        city: address.city,
        region: address.region,
        state_province: address.state,
        postal_code: address.postalCode,
        country: address.country,
      }, { metadata });

      res.status(201).send(createdLocation);
    } catch (err) {
      next(err);
    }
  },

  update: async (req, res, next) => {
    const updateLocation = async (location, updateParams, metadata, transaction) => {
      const locationUpdate = {};
      if (updateParams.name != null) { locationUpdate.name = updateParams.name; }
      if (updateParams.streetview_url != null) {
        locationUpdate.streetview_url = updateParams.streetview_url;
      }
      if (updateParams.description != null) {
        locationUpdate.description = updateParams.description;
      }
      if (updateParams.additionalInfo != null) {
        locationUpdate.additional_info = updateParams.additionalInfo;
      }
      if (updateParams.latitude != null && updateParams.longitude != null) {
        const { longitude, latitude } = updateParams;
        locationUpdate.position = geometry.createPoint(longitude, latitude);
      }
      if (updateParams.organizationId != null) {
        // Reassigning the location to another organization. Whether the caller
        // may do so at all is settled by dataEntryAuth, which checks both the
        // current and the target organization against their scope; here we only
        // confirm the target exists, so an unknown id is a 404 rather than a
        // foreign key violation surfacing as a 500.
        const targetOrganization = await models.Organization.findByPk(
          updateParams.organizationId,
          { attributes: ['id'], transaction },
        );
        if (!targetOrganization) {
          throw new NotFoundError('Organization not found');
        }
        locationUpdate.organization_id = updateParams.organizationId;
      }

      return updateInstance(req.user, location, locationUpdate, { metadata, transaction });
    };

    const updateAddress = (location, updateParams, metadata, transaction) => {
      if (!location.PhysicalAddresses || location.PhysicalAddresses.length !== 1) {
        throw new Error('Trying to update address for location with no valid existing address');
      }

      const currentAddress = location.PhysicalAddresses[0];

      const addressUpdate = {};
      if (updateParams.street != null) { addressUpdate.address_1 = updateParams.street; }
      if (updateParams.city != null) { addressUpdate.city = updateParams.city; }
      if (updateParams.region != null) { addressUpdate.region = updateParams.region; }
      if (updateParams.state != null) { addressUpdate.state_province = updateParams.state; }
      if (updateParams.postalCode != null) { addressUpdate.postal_code = updateParams.postalCode; }
      if (updateParams.country != null) { addressUpdate.country = updateParams.country; }

      return updateInstance(req.user, currentAddress, addressUpdate, { metadata, transaction });
    };

    const updateEventRelatedInfo = async (location, eventRelatedInfo, metadata, transaction) => {
      const existing = await models.EventRelatedInfo.findAll({
        where: { location_id: location.id, event: eventRelatedInfo.event },
        transaction,
      });
      for (const row of existing) {
        await destroyInstance(req.user, row, { metadata, transaction });
      }

      if (eventRelatedInfo.information) {
        const createFunction = models.EventRelatedInfo.create.bind(models.EventRelatedInfo);
        await createInstance(req.user, createFunction, {
          location_id: location.id,
          event: eventRelatedInfo.event,
          information: eventRelatedInfo.information,
        }, { metadata, transaction });
      }
    };

    const handleStreetviewUpdate = async (locationId, streetviewData, metadata, transaction) => {
      // Lock the parent location row for the rest of the transaction:
      // without it, concurrent requests can both find no streetview and both
      // insert, and the loser hits the location_id unique constraint instead
      // of turning into an update.
      await models.Location.findByPk(locationId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const existing = await models.Streetview.findOne({
        where: { location_id: locationId },
        transaction,
      });

      if (streetviewData === null) {
        if (existing) {
          await destroyInstance(req.user, existing, { metadata, transaction });
        }
        return;
      }

      if (existing) {
        const streetviewUpdate = {};
        if ('pano_id' in streetviewData) streetviewUpdate.pano_id = streetviewData.pano_id;
        if ('lat' in streetviewData) streetviewUpdate.lat = streetviewData.lat;
        if ('lng' in streetviewData) streetviewUpdate.lng = streetviewData.lng;
        if ('heading' in streetviewData) streetviewUpdate.heading = streetviewData.heading;
        if ('pitch' in streetviewData) streetviewUpdate.pitch = streetviewData.pitch;
        if ('fov' in streetviewData) streetviewUpdate.fov = streetviewData.fov;
        await updateInstance(req.user, existing, streetviewUpdate, { metadata, transaction });
      } else {
        await createInstance(
          req.user,
          models.Streetview.create.bind(models.Streetview),
          {
            location_id: locationId,
            pano_id: streetviewData.pano_id !== undefined ? streetviewData.pano_id : null,
            lat: streetviewData.lat !== undefined ? streetviewData.lat : null,
            lng: streetviewData.lng !== undefined ? streetviewData.lng : null,
            heading: streetviewData.heading !== undefined ? streetviewData.heading : null,
            pitch: streetviewData.pitch !== undefined ? streetviewData.pitch : null,
            fov: streetviewData.fov !== undefined ? streetviewData.fov : null,
          },
          { metadata, transaction },
        );
      }
    };

    try {
      await Joi.validate(req, locationSchemas.update, { allowUnknown: true });

      const { locationId } = req.params;
      const { metadata, streetview } = req.body;

      const location = await models.Location.findByPk(locationId, {
        include: models.PhysicalAddress,
      });

      if (!location) {
        throw new NotFoundError('Location not found');
      }

      // Await each update in turn: with concurrent updates sharing the
      // transaction, one rejection rolls it back while siblings are still
      // issuing queries against the finished transaction.
      await models.sequelize.transaction(async (t) => {
        if (req.body.address) {
          await updateAddress(location, req.body.address, metadata, t);
        }
        if (req.body.eventRelatedInfo) {
          await updateEventRelatedInfo(location, req.body.eventRelatedInfo, metadata, t);
        }
        if ('streetview' in req.body) {
          await handleStreetviewUpdate(locationId, streetview, metadata, t);
        }

        await updateLocation(location, req.body, metadata, t);
      });

      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  addPhone: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.addPhone, { allowUnknown: true });

      const { locationId } = req.params;

      const location = await models.Location.findByPk(locationId);
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const {
        number,
        extension,
        type,
        language,
        description,
        metadata,
      } = req.body;

      const createdPhone = await createInstance(req.user, location.createPhone.bind(location), {
        number,
        extension,
        type,
        language,
        description,
      }, { metadata });

      res.status(201).send(createdPhone);
    } catch (err) {
      next(err);
    }
  },

  updatePhone: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.updatePhone, { allowUnknown: true });

      const { phoneId } = req.params;

      const phone = await models.Phone.findByPk(phoneId);
      if (!phone) {
        throw new NotFoundError('Phone not found');
      }

      const editableFields = ['number', 'extension', 'type', 'language', 'description'];
      const { metadata, ...updateParams } = req.body;
      await updateInstance(req.user, phone, updateParams, { fields: editableFields, metadata });

      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  deletePhone: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.deletePhone, { allowUnknown: true });

      const { phoneId } = req.params;

      const phone = await models.Phone.findByPk(phoneId);
      if (!phone) {
        throw new NotFoundError('Phone not found');
      }

      await destroyInstance(req.user, phone);
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  suggestNew: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.suggestNew, { allowUnknown: true });

      const {
        name,
        latitude,
        longitude,
        taxonomyIds,
      } = req.body;

      const modelCreateFunction = models.LocationSuggestion.create.bind(models.LocationSuggestion);
      await createInstance(req.user, modelCreateFunction, {
        name,
        position: geometry.createPoint(longitude, latitude),
        taxonomy_ids: taxonomyIds,
      });
      res.sendStatus(201);
    } catch (err) {
      next(err);
    }
  },

  setPhoto: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.setPhoto, { allowUnknown: true });

      if (!photoStorage.isConfigured()) {
        throw new ServiceUnavailableError('Location photo storage is not configured');
      }

      const { locationId } = req.params;
      const {
        contentType, data, filename, metadata, source, crop,
      } = req.body;

      const location = await models.Location.findByPk(locationId);
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const photo = decodePhoto(data, contentType, 'Image');
      const original = source ? decodePhoto(source.data, source.contentType, 'Source image') : null;

      // Read per request, not captured at import, so an operator lowering
      // LOCATION_PHOTO_MAX_BYTES actually takes effect. The photo and its
      // original share one budget because they share one request, and the
      // request is what Lambda's payload limit bounds.
      const { maxBytes } = config.locationPhotos;
      const total = photo.body.length + (original ? original.body.length : 0);
      if (total > maxBytes) {
        const message = original
          ? `Uploaded image and source image together exceed the ${maxBytes} byte limit`
          : `Uploaded image exceeds the ${maxBytes} byte limit`;
        throw new ValidationError(message);
      }

      // S3 first, then the database. A rollback after a successful write leaks
      // an unreferenced object, which is invisible and cheap; the other order
      // can commit a row pointing at an object that does not exist, which is a
      // broken image on the public site.
      const key = await storePhoto(locationId, photo);
      // An old photo being re-cropped has itself as its original, so this can
      // be the key of the photo it replaces. Storing it again is harmless: the
      // key is a digest, so the bytes are the same.
      const sourceKey = original ? await storePhoto(locationId, original) : null;

      const values = {
        s3_bucket: photoStorage.getBucketName(),
        s3_key: key,
        content_type: photo.contentType,
        byte_size: photo.body.length,
        width: photo.width,
        height: photo.height,
        original_filename: filename || null,
        sha256: photo.sha256,
        // A photo uploaded without its original has nothing to re-crop from,
        // so an original and framing left over from the previous one would
        // describe some other image.
        source_s3_key: sourceKey,
        source_content_type: original ? original.contentType : null,
        source_width: original ? original.width : null,
        source_height: original ? original.height : null,
        crop: original && crop ? crop : null,
      };

      let previousKeys = [];
      let saved = null;

      await models.sequelize.transaction(async (t) => {
        // Lock the parent location for the rest of the transaction: without it
        // two concurrent uploads both find no row and both insert, and the
        // loser hits the location_id unique constraint instead of updating.
        await models.Location.findByPk(locationId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const existing = await models.LocationPhoto.findOne({
          where: { location_id: locationId },
          transaction: t,
        });

        if (existing) {
          previousKeys = [existing.s3_key, existing.source_s3_key];
          saved = await updateInstance(req.user, existing, values, { metadata, transaction: t });
        } else {
          saved = await createInstance(
            req.user,
            models.LocationPhoto.create.bind(models.LocationPhoto),
            { location_id: locationId, ...values },
            { metadata, transaction: t },
          );
        }
      });

      // Only after the commit, and only objects the new row no longer points
      // at: re-uploading identical bytes produces the same key, and a re-crop
      // can keep the original or turn the old photo into the new original.
      // Deleting any of those would leave the surviving row pointing at nothing.
      const keptKeys = [key, sourceKey];
      await Promise.all([...new Set(previousKeys)]
        .filter(previous => previous && !keptKeys.includes(previous))
        .map(previous => photoStorage.deletePhoto(previous)));

      const result = saved || await models.LocationPhoto.findOne({
        where: { location_id: locationId },
      });

      return res.status(200).send(toPublicPhoto(result));
    } catch (err) {
      return next(err);
    }
  },

  // What the cropper needs to reopen a saved photo where it was left. Behind
  // data-entry auth rather than on the public payload: the original can show
  // whatever the crop deliberately left out. A photo saved before originals
  // were kept answers nulls, and the client re-crops the photo itself.
  getPhotoSource: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.getPhotoSource, { allowUnknown: true });

      const { locationId } = req.params;

      const location = await models.Location.findByPk(locationId);
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const photo = await models.LocationPhoto.findOne({
        where: { location_id: locationId },
      });

      return res.status(200).send({
        source_url: (photo && photo.source_url) || null,
        crop: (photo && photo.source_url && photo.crop) || null,
      });
    } catch (err) {
      return next(err);
    }
  },

  deletePhoto: async (req, res, next) => {
    try {
      await Joi.validate(req, locationSchemas.deletePhoto, { allowUnknown: true });

      if (!photoStorage.isConfigured()) {
        throw new ServiceUnavailableError('Location photo storage is not configured');
      }

      const { locationId } = req.params;

      const location = await models.Location.findByPk(locationId);
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      let removedKeys = [];

      await models.sequelize.transaction(async (t) => {
        await models.Location.findByPk(locationId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const existing = await models.LocationPhoto.findOne({
          where: { location_id: locationId },
          transaction: t,
        });

        // No photo is not an error: the delete is idempotent, matching how
        // `streetview: null` behaves on a location with no override.
        if (!existing) return;

        removedKeys = [...new Set([existing.s3_key, existing.source_s3_key])].filter(Boolean);
        await destroyInstance(req.user, existing, { transaction: t });
      });

      await Promise.all(removedKeys.map(removed => photoStorage.deletePhoto(removed)));

      return res.sendStatus(204);
    } catch (err) {
      return next(err);
    }
  },
};
