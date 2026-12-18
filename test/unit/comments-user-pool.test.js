/**
 * @jest-environment node
 *
 * STREET-32: POST /comments lists the Cognito pool's users to find the
 * providers to notify about new feedback. The pool id used to be hardcoded
 * to the shared StreetTeam pool; it now comes from USER_POOL_ID, with that
 * pool as the fallback when the var is unset. These pin the contract in both
 * directions: old staging and production, which deploy this code with the var
 * unset, must keep listing the shared pool exactly as before, while new
 * staging opts in by setting the var to its own pool id (infra's
 * staging-streetlives-identity stack output). The SDK client, the models and
 * the email service are all mocked, so nothing here touches AWS, a network or
 * a database.
 */

/* eslint-disable no-var */
var mockSend; // var is hoisted; the jest factory below assigns it lazily
var mockClientConstructed;
/* eslint-enable no-var */

jest.mock('@aws-sdk/client-cognito-identity-provider', () => {
  mockSend = jest.fn();
  mockClientConstructed = 0;
  return {
    CognitoIdentityProviderClient: jest.fn().mockImplementation(() => {
      mockClientConstructed += 1;
      return { send: mockSend };
    }),
    ListUsersCommand: jest.fn(input => ({ input })),
  };
});

jest.mock('../../src/models', () => ({
  __esModule: true,
  default: {
    Comment: { findAllForLocation: jest.fn(), findAll: jest.fn(), findByPk: jest.fn() },
    Location: { findByPk: jest.fn() },
    Organization: {},
  },
}));

jest.mock('../../src/services/comment-email', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(undefined),
  replyEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/services/data-changes', () => ({
  __esModule: true,
  createInstance: jest.fn().mockResolvedValue({ id: 'comment-1', content: '{}' }),
  destroyInstance: jest.fn().mockResolvedValue(undefined),
  updateInstance: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/controllers/comment-highlights', () => ({
  __esModule: true,
  regenerateHighlightsForLocation: jest.fn().mockResolvedValue(undefined),
}));

const LEGACY_POOL_ID = 'us-east-1_EvBbozIjd';
// A stand-in for the not-yet-created staging pool: the SDK is mocked, so no
// real pool is ever contacted.
const NEW_STAGING_POOL_ID = 'us-east-1_AbCdEf123';
const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_ORG_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const LOCATION_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

let commentsController;
let getAllUsers;
let models;
let commentEmail;

const savedEnv = {};

// USER_POOL_ID is read at first use, not import, and the SDK client is built
// lazily, so every test re-imports the controller against a fresh environment
// and a fresh client counter. The lambda-secret-loading tests use the same
// resetModules pattern for the same reason.
beforeEach(() => {
  ['USER_POOL_ID'].forEach((key) => {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  });
  jest.resetModules();
  /* eslint-disable global-require */
  require('@aws-sdk/client-cognito-identity-provider');
  commentsController = require('../../src/controllers/comments').default;
  ({ getAllUsers } = require('../../src/controllers/comments'));
  models = require('../../src/models').default;
  commentEmail = require('../../src/services/comment-email').default;
  /* eslint-enable global-require */
  models.Location.findByPk.mockResolvedValue({
    Organization: { id: ORG_ID, name: 'Test Org' },
    slug: 'test-shelter',
    createComment: jest.fn(),
  });
});

afterEach(() => {
  ['USER_POOL_ID'].forEach((key) => {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  });
});

// POST /comments drives the fire-and-forget provider lookup; the models and
// data-changes are mocked so the rest of the handler is inert. The lookup runs
// unawaited, so callers settle pending promise ticks before asserting on it.
async function runCreate() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  await commentsController.create({
    body: { locationId: LOCATION_ID, content: '{}', postedBy: 'A' },
    user: 'test-user',
  }, res, jest.fn());
  return res;
}

const settleFireAndForget = () => new Promise(resolve => setImmediate(resolve));

describe('comments user pool: import-time safety', () => {
  it('constructs no SDK client at import while USER_POOL_ID is unset', () => {
    // The beforeEach's fresh require is the import under test: an import-time
    // client (the pre-STREET-32 wiring) or an import-time need for the var
    // would have thrown or counted here.
    expect(mockClientConstructed).toBe(0);
  });

  it('constructs no SDK client at import while USER_POOL_ID is set', () => {
    process.env.USER_POOL_ID = NEW_STAGING_POOL_ID;
    jest.resetModules();
    /* eslint-disable global-require */
    require('@aws-sdk/client-cognito-identity-provider');
    require('../../src/controllers/comments');
    /* eslint-enable global-require */

    expect(mockClientConstructed).toBe(0);
  });
});

describe('comments user pool: the legacy default', () => {
  it('lists the legacy shared pool when USER_POOL_ID is unset', async () => {
    mockSend.mockResolvedValueOnce({ Users: [], PaginationToken: undefined });
    await runCreate();

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].input.UserPoolId).toBe(LEGACY_POOL_ID);
  });

  it('treats an empty USER_POOL_ID as unset, listing the legacy pool', async () => {
    process.env.USER_POOL_ID = '';
    mockSend.mockResolvedValueOnce({ Users: [], PaginationToken: undefined });
    await runCreate();

    expect(mockSend.mock.calls[0][0].input.UserPoolId).toBe(LEGACY_POOL_ID);
  });

  it('builds one client and reuses it across lookups', async () => {
    mockSend.mockResolvedValue({ Users: [], PaginationToken: undefined });
    await runCreate();
    await runCreate();

    expect(mockClientConstructed).toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});

describe('comments user pool: explicit opt-in', () => {
  it('lists the configured pool when USER_POOL_ID is set', async () => {
    process.env.USER_POOL_ID = NEW_STAGING_POOL_ID;
    mockSend.mockResolvedValueOnce({ Users: [], PaginationToken: undefined });
    await runCreate();

    expect(mockSend.mock.calls[0][0].input.UserPoolId).toBe(NEW_STAGING_POOL_ID);
  });

  it('carries the pagination token between pages of the configured pool', async () => {
    process.env.USER_POOL_ID = NEW_STAGING_POOL_ID;
    mockSend
      .mockResolvedValueOnce({ Users: [{ Attributes: [] }], PaginationToken: 'next-page' })
      .mockResolvedValueOnce({ Users: [], PaginationToken: undefined });

    const users = await getAllUsers();

    expect(users).toHaveLength(1);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0][0].input.UserPoolId).toBe(NEW_STAGING_POOL_ID);
    expect(mockSend.mock.calls[0][0].input.PaginationToken).toBeUndefined();
    expect(mockSend.mock.calls[1][0].input.PaginationToken).toBe('next-page');
  });

  it('notifies only the providers that claim the location\'s organization', async () => {
    process.env.USER_POOL_ID = NEW_STAGING_POOL_ID;
    mockSend.mockResolvedValueOnce({
      Users: [
        {
          Attributes: [
            { Name: 'email', Value: 'provider@example.com' },
            { Name: 'custom:orgs', Value: ORG_ID },
          ],
        },
        {
          Attributes: [
            { Name: 'email', Value: 'other@example.com' },
            { Name: 'custom:orgs', Value: OTHER_ORG_ID },
          ],
        },
      ],
      PaginationToken: undefined,
    });

    const res = await runCreate();
    await settleFireAndForget();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(commentEmail).toHaveBeenCalledTimes(1);
    expect(commentEmail.mock.calls[0][0].providersEmail).toBe('provider@example.com');
  });
});

describe('comments user pool: fail-fast validation', () => {
  it.each([
    'wrong-region_123abc',
    'us-east-1_short',
    'us-east-1_has-dash',
    'us-east-1_',
    'us-east-1_abc$def',
    'not-a-pool',
    '  us-east-1_EvBbozIjd  ',
  ])('rejects a malformed USER_POOL_ID (%s) before any ListUsers call', async (value) => {
    process.env.USER_POOL_ID = value;

    await expect(getAllUsers()).rejects.toThrow(/USER_POOL_ID/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('names the variable and the bad value in the error message', async () => {
    process.env.USER_POOL_ID = 'us-east-1_has space';

    await expect(getAllUsers()).rejects.toThrow('us-east-1_has space');
  });

  it('still records the comment when USER_POOL_ID is malformed, and logs it', async () => {
    process.env.USER_POOL_ID = 'not-a-pool';
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSend.mockResolvedValue({ Users: [], PaginationToken: undefined });

    const res = await runCreate();
    await settleFireAndForget();

    // POST /comments is public feedback: a notification misconfiguration must
    // not take it down. The error is logged naming the var, and no fallback
    // call happens - the misconfiguration is loud, not silently legacy.
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockSend).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'Error listing users:',
      expect.objectContaining({ message: expect.stringMatching(/USER_POOL_ID/) }),
    );
    consoleError.mockRestore();
  });
});
