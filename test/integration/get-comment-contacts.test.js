/**
 * @jest-environment node
 */

import express from 'express';
import request from 'supertest';
import app from '../../src/app';
import models from '../../src/models';

// GET /comments is public and leaves out the commenter's email. GET /comment-contacts returns it,
// so it sits behind the Cognito authorizer and only answers admins and the location's own
// organization. Claims are injected the way API Gateway forwards them, and getUser runs as if
// deployed, since in test it would otherwise wave every request through.
const CLAIMS_HEADER = 'x-test-claims';

const gateway = express();
gateway.use((req, res, next) => {
  const claims = req.headers[CLAIMS_HEADER];
  if (claims) {
    req.apiGateway = { event: { requestContext: { authorizer: { claims: JSON.parse(claims) } } } };
  }
  next();
});
gateway.use(app);

const getContacts = (locationId, claims) => {
  const req = request(gateway).get('/comment-contacts').query({ locationId });
  return claims ? req.set(CLAIMS_HEADER, JSON.stringify(claims)) : req;
};

describe('get comment contacts', () => {
  const originalEnv = process.env.NODE_ENV;
  const email = 'commenter@testmail.com';
  const hiddenEmail = 'hidden-commenter@testmail.com';

  let organization;
  let otherOrganization;
  let location;
  let visibleComment;
  let hiddenComment;

  const admin = { sub: 'admin-user', 'cognito:groups': 'StreetlivesAdmins' };
  const ownProvider = () => ({
    sub: 'own-provider',
    'cognito:groups': 'Providers',
    'custom:orgs': organization.id,
  });
  const otherProvider = () => ({
    sub: 'other-provider',
    'cognito:groups': 'Providers',
    'custom:orgs': otherOrganization.id,
  });
  const streetTeam = { sub: 'street-team-user' };

  beforeAll(async () => {
    organization = await models.Organization.create({
      name: 'The Comment Contacts Test Org',
      Locations: [{ name: 'Comment contacts test location' }],
    }, {
      include: [{ model: models.Location }],
    });
    [location] = organization.Locations;
    otherOrganization = await models.Organization.create({ name: 'Some Other Org' });

    visibleComment = await location.createComment({
      content: 'A comment whose author left an email',
      contact_info: email,
    });
    hiddenComment = await location.createComment({
      content: 'A hidden comment whose author left an email',
      contact_info: hiddenEmail,
      hidden: true,
    });
    await location.createComment({ content: 'A comment with no email' });
    await visibleComment.createReply({
      content: 'A reply from the provider',
      contact_info: 'provider@testmail.com',
      location_id: location.id,
    });

    process.env.NODE_ENV = 'production';
  });

  afterAll(async () => {
    process.env.NODE_ENV = originalEnv;
    await location.setComments([]);
  });

  it('refuses an unauthenticated request', async () => {
    const res = await getContacts(location.id).expect(401);
    expect(JSON.stringify(res.body)).not.toContain('@testmail.com');
  });

  it('refuses a provider for another organization', async () => {
    const res = await getContacts(location.id, otherProvider()).expect(403);
    expect(JSON.stringify(res.body)).not.toContain('@testmail.com');
  });

  it("refuses a street-team account without the location's organization in its claim", async () => {
    await getContacts(location.id, streetTeam).expect(403);
  });

  it('returns every commenter email to an admin, hidden comments included', async () => {
    const res = await getContacts(location.id, admin).expect(200);

    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toHaveLength(2);
    expect(res.body).toEqual(expect.arrayContaining([
      { id: visibleComment.id, contact_info: email },
      { id: hiddenComment.id, contact_info: hiddenEmail },
    ]));
    expect(JSON.stringify(res.body)).not.toContain('provider@testmail.com');
  });

  it("returns the visible comments' emails to the location's own provider", async () => {
    const res = await getContacts(location.id, ownProvider()).expect(200);
    expect(res.body).toEqual([{ id: visibleComment.id, contact_info: email }]);
  });

  it('answers 404 for an unknown location', async () => {
    await getContacts('00000000-0000-4000-8000-000000000000', admin).expect(404);
  });

  it('answers 400 for a malformed location id', async () => {
    await getContacts('not-a-uuid', admin).expect(400);
  });
});
