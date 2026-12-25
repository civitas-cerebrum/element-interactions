import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { join } from 'path';

// cheerio is replaced in this repository's own tree (tools/no-cheerio), because its released version brings
// packages with open advisories that this repository never runs.
test.describe('the cheerio placeholder', () => {
    test('webdriverio still loads, and a use of cheerio says what is wrong', async () => {
        expect(typeof (await import('webdriverio')).remote).toBe('function');
        const cheerio = require('cheerio') as { load: (html: string) => unknown };
        expect(() => cheerio.load('<p>x</p>')).toThrow(/tools\/no-cheerio/);
    });

    test('none of the packages it keeps out are installed', () => {
        const lock = JSON.parse(readFileSync(join(__dirname, '..', 'package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };
        const installed = Object.keys(lock.packages).map(p => p.replace(/^.*node_modules\//, ''));
        for (const name of ['css-what', 'css-select', 'parse5', 'domutils', 'htmlparser2']) expect(installed).not.toContain(name);
    });
});
