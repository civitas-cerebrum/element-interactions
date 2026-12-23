// Is the placeholder still needed? Audits a fresh install of the newest cheerio (lockfile only, in a temporary
// folder). Exits 1 once that is clean: the placeholder has to go. A registry that does not answer is a warning.
// Usage: node tools/no-cheerio/check.mjs [package, default cheerio@latest]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const name = process.argv[2] ?? 'cheerio@latest';
const dir = mkdtempSync(join(tmpdir(), 'no-cheerio-'));
const npm = (...args) => spawnSync('npm', args, { cwd: dir, encoding: 'utf8', shell: process.platform === 'win32' });
let found;
try {
  writeFileSync(join(dir, 'package.json'), '{"private":true}');
  if (npm('install', name, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund').status === 0)
    found = JSON.parse(npm('audit', '--json').stdout).metadata?.vulnerabilities?.total;
} catch {
  found = undefined;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (found === undefined) console.log(`::warning::could not audit ${name}, so it is unknown whether tools/no-cheerio is still needed`);
else if (found > 0) console.log(`${name} still has ${found} finding(s): tools/no-cheerio stays.`);
else {
  console.log(`::error::${name} has no findings any more. Remove tools/no-cheerio, tests/no-cheerio.spec.ts, the "cheerio" devDependency and override in package.json, the notes in README.md and this step.`);
  process.exitCode = 1;
}
