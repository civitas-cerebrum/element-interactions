// Stands in for cheerio (package.json#overrides) in this repository only; it is not published and does not
// reach the people who install the package.
//
// WebdriverIO, a development dependency here, loads cheerio for one command, getHTML(), which neither the source
// nor the tests use. cheerio 1.2.0 brings versions of domutils, css-what and parse5 with open advisories, and no
// combination of fixed versions works with it. A fix needs new releases of both cheerio and cheerio-select.
//
// What this hides: `npm audit` here no longer sees any package that comes with cheerio, so also cheerio-select,
// css-select, htmlparser2, undici and iconv-lite. People who install webdriverio still have them.
//
// check.mjs, run by the weekly audit, fails once the newest cheerio that webdriverio accepts is clean: then remove
// this folder, its test and the override.
exports.load = () => {
  throw new Error('cheerio is replaced by tools/no-cheerio in this repository, so WebdriverIO\'s getHTML() does not work here. See tools/no-cheerio/index.js.');
};
