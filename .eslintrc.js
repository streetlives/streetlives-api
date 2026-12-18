module.exports = {
  extends: 'airbnb-base',

  env: {
    node: true,
    jest: true,
  },

  // STREET-29: the two .mjs CLI scripts are ESM, which this eslint 4 setup -
  // from before .mjs existed - cannot parse as modules on its own. Scoped to
  // those files only; every existing rule still applies to them.
  // import/extensions is off for them because ESM resolution *requires* the
  // .js extension on the relative import - the airbnb 'never' default is a
  // CJS/bundler-era convention that is simply wrong for ESM.
  overrides: [
    {
      files: ['scripts/*.mjs'],
      parserOptions: {
        ecmaVersion: 2018,
        sourceType: 'module',
      },
      rules: {
        'import/extensions': 'off',
      },
    },
  ],

  rules: {
    'max-len': [2, 100],
    'no-console': 2,
    'no-multiple-empty-lines': [2, { max: 1, maxBOF: 1, maxEOF: 1 }],
    'no-unused-vars': [2, { args: 'none' }],
    'no-restricted-syntax': ['off', 'ForOfStatement'],
    'no-await-in-loop': ['off'],
  },
};
