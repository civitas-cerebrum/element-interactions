// Stands in for cheerio (package.json#overrides) in this repository only; it is not published and does not
// reach the people who install the package.
//
// WebdriverIO, a development dependency here, loads cheerio for one command, getHTML(), which neither the source
// nor the tests use. cheerio 1.2.0 brings versions of domutils, css-what and parse5 with open advisories, and no
// combination of fixed versions works with it. Its main branch has the fixed versions. check.mjs, run by the
// weekly audit, fails once the newest cheerio is clean: then remove this folder, its test and the override.
exports.load = () => {
  throw new Error('cheerio is replaced by tools/no-cheerio in this repository, so WebdriverIO\'s getHTML() does not work here. See tools/no-cheerio/index.js.');
};
