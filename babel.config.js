// A project-wide config rather than .babelrc. A .babelrc only covers files in
// its own package, and the prod deploy loads sequelize/config/database.js from a
// second checkout (.deploy-helpers) with its own package.json: Babel skipped
// those files, Node loaded src/utils/ssl.js as untranspiled ESM, and the
// extensionless `import './strings'` failed with ERR_MODULE_NOT_FOUND.
module.exports = {
  presets: [
    ['@babel/preset-env', {
      targets: {
        node: '8.2',
      },
    }],
    '@babel/preset-typescript',
  ],
};
