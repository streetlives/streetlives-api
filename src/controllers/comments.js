import Joi from 'joi';
import { col, fn, cast, literal, Op } from 'sequelize';
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import commentSchemas from './validation/comments';
import models from '../models';
import config from '../config';
import { createInstance, destroyInstance, updateInstance } from '../services/data-changes';
import { ForbiddenError, NotFoundError } from '../utils/errors';
import { regenerateHighlightsForLocation } from './comment-highlights';
import commentEmail, { replyEmail } from '../services/comment-email';
import { hasOrganizationScope, requireOrganizationScope } from '../services/organization-scope';
import { extractCommentContent } from '../utils/helpers';
import { getClientIp } from '../utils/request';

// Which Cognito user pool POST /comments lists to find the providers to notify
// about new feedback (STREET-32). The id used to be hardcoded; it now comes from
// USER_POOL_ID via src/config.js. The fallback exists because old staging and
// production still share the StreetTeam pool and deploy this code with the var
// unset - unset must keep listing that pool, exactly as before. New staging
// opts in by setting the var to its own pool id (infra's
// staging-streetlives-identity stack output). The id is read through the config
// getter at every use and the SDK client is built lazily on first use, so
// importing this module never needs the var, AWS credentials or a network.
const LEGACY_USER_POOL_ID = 'us-east-1_EvBbozIjd';
const USER_POOL_ID_PATTERN = /^us-east-1_[A-Za-z0-9]{6,}$/;

let client = null;

const getClient = () => {
  if (!client) {
    client = new CognitoIdentityProviderClient({
      region: 'us-east-1',
    });
  }
  return client;
};

// A set-but-malformed USER_POOL_ID fails here, at first use, rather than
// silently falling back to the legacy pool: a typo would otherwise quietly aim
// provider notifications at the wrong pool. The empty string counts as unset,
// since deployment plumbing often clears a variable that way. The throw reaches
// create's fire-and-forget catch below, which logs it (naming the var) and
// leaves the comment itself untouched - POST /comments is public feedback, and
// a notification misconfiguration must not take it down.
const getUserPoolId = () => {
  const poolId = config.commentsUserPoolId;
  if (poolId && !USER_POOL_ID_PATTERN.test(poolId)) {
    const detail = `USER_POOL_ID "${poolId}" is not a valid Cognito user pool id `
      + '(expected us-east-1_<alphanumeric>, e.g. us-east-1_EvBbozIjd). '
      + 'Fix or unset the USER_POOL_ID environment variable.';
    throw new Error(detail);
  }
  return poolId || LEGACY_USER_POOL_ID;
};

// Exported for test/unit/comments-user-pool.test.js, which pins the pool-id
// contract without a Cognito pool. create below is the only caller.
export const getAllUsers = async () => {
  const userPoolId = getUserPoolId();
  let users = [];
  let paginationToken;

  do {
    const command = new ListUsersCommand({
      UserPoolId: userPoolId,
      PaginationToken: paginationToken,
      Limit: 60, // Maximum allowed per request
    });

    const response = await getClient().send(command);
    users = users.concat(response.Users);
    paginationToken = response.PaginationToken;
  } while (paginationToken);

  return users;
};

export default {
  get: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.get, { allowUnknown: true });

      const { locationId } = req.query;
      const ipAddress = getClientIp(req);

      // GET /comments is public: API Gateway serves it without an authorizer, so nothing
      // here can tell staff from anonymous callers. contact_info is the commenter's
      // email and must never be part of this response.
      const publicAttributes = [
        'id', 'content', 'created_at', 'hidden', 'report_count', 'exclude',
        [cast(fn('COUNT', col('likes.id')), 'integer'), 'likes_count'],
        [
          literal(`
            EXISTS (
              SELECT 1
              FROM comment_likes cl
              WHERE cl.comment_id = "Comment"."id"
              AND cl.ip_address = '${ipAddress}'
            )
        `),
          'likedByCurrentUser',
        ],
      ];

      const comments = await models.Comment.findAllForLocation(locationId, {
        attributes: publicAttributes,
        order: [['created_at', 'DESC']],
      });
      res.send(comments);
    } catch (err) {
      next(err);
    }
  },

  // The commenter's email, which GET /comments leaves out, for the people the commenter left
  // it for: admins, and whoever represents the location's organization. Street-team accounts
  // without that organization in their claim get nothing, since they don't answer feedback.
  getContacts: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.getContacts, { allowUnknown: true });

      const { locationId } = req.query;

      const location = await models.Location.findByPk(locationId, {
        attributes: ['id', 'organization_id'],
      });
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const isAdmin = !!req.userIsAdmin;
      if (!isAdmin && !hasOrganizationScope(req, location.organization_id)) {
        throw new ForbiddenError('Not authorized to see contact info for this organization');
      }

      const where = {
        location_id: locationId,
        reply_to_id: null,
        contact_info: { [Op.ne]: null },
      };
      // Only admins are shown hidden comments, so nobody else needs their contact info.
      if (!isAdmin) {
        where.hidden = { [Op.not]: true };
      }

      const contacts = await models.Comment.findAll({
        where,
        attributes: ['id', 'contact_info'],
        order: [['created_at', 'DESC']],
      });

      res.set('Cache-Control', 'private, no-store');
      res.send(contacts);
    } catch (err) {
      next(err);
    }
  },

  create: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.create, { allowUnknown: true });

      const {
        locationId,
        content,
        postedBy,
      } = req.body;

      const location = await models.Location.findByPk(locationId, { include: models.Organization });
      if (!location) {
        throw new NotFoundError('Location not found');
      }

      const postedComment = await createInstance(req.user, location.createComment.bind(location), {
        content,
        posted_by: postedBy,
      });
      const extractedContent = extractCommentContent(postedComment.content);

      getAllUsers()
        .then((users) => {
          const matchedUsers = users.filter(user =>
            user.Attributes.some(attr =>
              attr.Name === 'custom:orgs' &&
              attr.Value.split(',').includes(location.Organization.id)));

          const emails = matchedUsers.map((user) => {
            const email = user.Attributes.find(attr => attr.Name === 'email').Value;
            return email;
          });
          if (emails.length !== 0) {
            commentEmail({
              locationName: location.Organization.name,
              servicesUsed: extractedContent.whatServicesDidYouUse,
              whatCouldBeImproved: extractedContent.whatCouldBeImproved,
              whatWentWell: extractedContent.whatWentWell,
              providersEmail: emails.join(','),
              locationSlug: location.slug,
            }).catch(err => console.error('Error sending comment email:', err.message));
          }
        })
        .catch((err) => {
          console.error('Error listing users:', err);
        });

      res.status(201)
        .send(postedComment);
    } catch (err) {
      next(err);
    }
  },

  setEmail: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.setEmail, { allowUnknown: true });

      const { commentId } = req.params;
      const { email } = req.body;

      const comment = await models.Comment.findByPk(commentId);

      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      // eslint-disable-next-line no-mixed-operators
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

      if (comment.createdAt < fiveMinutesAgo) {
        throw new ForbiddenError('Comment is too old to edit');
      }

      await updateInstance(req.user, comment, { contact_info: email });
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  reply: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.reply, { allowUnknown: true });

      const { commentId } = req.params;
      const {
        content,
        postedBy,
        contactInfo,
      } = req.body;

      const originalComment = await models.Comment.findByPk(commentId, {
        include: {
          model: models.Location,
          include: models.Organization,
        },
      });
      if (!originalComment) {
        throw new NotFoundError('Original comment not found');
      }

      requireOrganizationScope(
        req,
        originalComment.Location.organization_id,
        'Not authorized to reply on behalf of this organization',
      );

      const postedReply = await createInstance(
        req.user,
        originalComment.createReply.bind(originalComment),
        {
          content,
          posted_by: postedBy,
          contact_info: contactInfo,
          location_id: originalComment.location_id,
        },
      );

      const location = originalComment.Location;

      const contactEmail = originalComment.contact_info && originalComment.contact_info.trim();
      const isValidEmail = contactEmail && /^[^\s@,]+@[^\s@,]+\.[^\s@,]{2,}$/.test(contactEmail);
      if (isValidEmail && location) {
        replyEmail({
          // A whitespace-only location name counts as missing, so the org name is used.
          locationName: (location.name || '').trim()
            || (location.Organization ? location.Organization.name : ''),
          toEmail: contactEmail,
          locationSlug: location.slug,
          replyContent: content,
        }).catch(err => console.error('Error sending reply email:', err.message));
      }

      res.status(201)
        .send(postedReply);

    } catch (err) {
      next(err);
    }
  },

  editReply: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.editReply, { allowUnknown: true });

      const { replyId } = req.params;
      const { content } = req.body;

      const reply = await models.Comment.findByPk(replyId, {
        include: {
          model: models.Location,
          include: models.Organization,
        },
      });

      if (!reply) {
        throw new NotFoundError('Reply not found');
      }

      requireOrganizationScope(
        req,
        reply.Location.organization_id,
        'Not authorized to reply on behalf of this organization',
      );

      await updateInstance(req.user, reply, { content });
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  delete: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.delete, { allowUnknown: true });

      const { commentId } = req.params;

      const comment = await models.Comment.findByPk(commentId, { include: models.Location });
      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      if (!comment.reply_to_id) {
        throw new ForbiddenError('Only allowed to delete replies');
      }
      requireOrganizationScope(
        req,
        comment.Location.organization_id,
        'Not authorized to delete replies for this organization',
      );

      await destroyInstance(req.user, comment);
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  setHidden: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.setHidden, { allowUnknown: true });

      const { commentId } = req.params;
      const { hidden } = req.body;

      const comment = await models.Comment.findByPk(commentId, { include: models.Location });
      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      if (!req.userIsAdmin) {
        throw new ForbiddenError('Not authorized to hide comments');
      }

      await updateInstance(req.user, comment, { hidden });
      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },
  excludeFromHighlights: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.setExclude, { allowUnknown: true });

      const { commentId } = req.params;
      const { exclude } = req.body;

      const comment = await models.Comment.findByPk(commentId, { include: models.Location });
      if (!comment) {
        throw new NotFoundError('Comment not found');
      }
      //
      if (!(process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') && !req.userIsAdmin) {
        throw new ForbiddenError('Not authorized to hide comments');
      }

      await updateInstance(req.user, comment, { exclude });

      res.sendStatus(204);

      process.nextTick(async () => {
        try {
          console.log('Regenerating highlights...');
          await regenerateHighlightsForLocation(comment.location_id);
          console.log('Highlight regerated successfully');
        } catch (error) {
          console.log(error);
        }
      });

    } catch (err) {
      next(err);
    }
  },

  report: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.report, { allowUnknown: true });

      const { commentId } = req.params;

      const comment = await models.Comment.findByPk(commentId);

      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      await updateInstance(req.user, comment, { report_count: comment.report_count + 1 });

      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  unReport: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.report, { allowUnknown: true });

      const { commentId } = req.params;

      const comment = await models.Comment.findByPk(commentId);

      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      if (comment.report_count <= 0) {
        throw Error('Cannot be unreported because report count already 0');
      }

      await updateInstance(req.user, comment, { report_count: comment.report_count - 1 });

      res.sendStatus(204);
    } catch (err) {
      next(err);
    }
  },

  like: async (req, res, next) => {
    try {
      await Joi.validate(req, commentSchemas.like, { allowUnknown: true });

      const { commentId } = req.params;

      const ip = getClientIp(req);

      if (req.method === 'PUT') {
        const existingLike = await models.CommentLike.findOne({
          where: {
            comment_id: commentId,
            ip_address: ip,
          },
        });

        if (existingLike) {
          throw res.status(409)
            .json({ message: 'Already liked' });
        }

        await models.CommentLike.create({
          comment_id: commentId,
          ip_address: ip,
        });
        res.status(201)
          .json({ message: 'Like added successfully' });
      } else if (req.method === 'DELETE') {
        const deletedLike = await models.CommentLike.destroy({
          where: {
            comment_id: commentId,
            ip_address: ip,
          },
        });

        if (deletedLike) {
          res.status(200)
            .json({ message: 'Like removed successfully' });
        }
        throw res.status(404)
          .json({ message: 'Like not found' });
      }
    } catch (err) {
      next(err);
    }
  },
};

