/* eslint-disable import/no-extraneous-dependencies */
require('@babel/register')({ extensions: ['.js', '.ts'] });

const { sslDialectOptions } = require('../../src/utils/ssl');

const env = process.env.NODE_ENV || 'development';

module.exports = {
  [env]: {
    database: process.env.DATABASE_NAME || 'streetlives',
    username: process.env.DATABASE_USER,
    password: process.env.DATABASE_PASSWORD,
    host: process.env.DATABASE_HOST || 'localhost',
    port: process.env.DATABASE_PORT || 5432,
    dialect: 'postgres',
    operatorsAliases: false,
    // The CLI opens its own connection (SequelizeMeta, queryInterface), so it
    // needs these settings independently of src/config.js - and shares them
    // with it, so the two can never drift apart.
    dialectOptions: sslDialectOptions(env),
  },
};
