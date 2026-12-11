import Joi from 'joi';

export default {
  get: {
    query: Joi.object().keys({
      locationId: Joi.string().guid().required(),
    }).required(),
  },

  getContacts: {
    query: Joi.object().keys({
      locationId: Joi.string().guid().required(),
    }).required(),
  },

  getHighlights: {
    query: Joi.object().keys({
      locationId: Joi.string().guid().required(),
    }).required(),
  },

  create: {
    body: Joi.object().keys({
      locationId: Joi.string().guid().required(),
      content: Joi.string().required(),
      postedBy: Joi.string(),
      contactInfo: Joi.string(),
    }).required(),
  },

  reply: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
    body: Joi.object().keys({
      content: Joi.string().required(),
      postedBy: Joi.string(),
      contactInfo: Joi.string(),
    }).required(),
  },

  delete: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
  },

  setHidden: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
    body: Joi.object().keys({
      hidden: Joi.boolean().required(),
    }).required(),
  },
  setExclude: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
    body: Joi.object().keys({
      exclude: Joi.boolean().required(),
    }).required(),
  },
  report: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
  },
  like: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
  },
  setEmail: {
    params: Joi.object().keys({
      commentId: Joi.string().guid().required(),
    }).required(),
    body: Joi.object().keys({
      email: Joi.string().email().required(),
    }).required(),
  },

  editReply: {
    body: Joi.object().keys({
      content: Joi.string().required(),
    }).required(),
  },
};
