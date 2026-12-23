// Is the placeholder still needed? Audits a fresh install of the newest cheerio that webdriverio accepts (lockfile
// only, in a temporary folder). Exits 1 once that is clean: the placeholder has to go. Anything but a real audit
// result, such as a registry that does not answer, is a warning and never counts as clean.
// Usage: node tools/no-cheerio/check.mjs [package, default cheerio@^1]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const name = process.argv[2] ?? 'cheerio@^1';
const dir = mkdtempSync(join(tmpdir(), 'no-cheerio-'));
const npm = (...args) => spawnSync('npm', args, { cwd: dir, encoding: 'utf8' });
let findings;
try {
  writeFileSync(join(dir, 'package.json'), '{"private":true}');
  if (npm('install', name, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund').status === 0) {
    const report = JSON.parse(npm('audit', '--json').stdout);
    if (typeof report.metadata?.vulnerabilities?.total === 'number' && report.metadata.dependencies?.total > 0 && report.vulnerabilities)
      findings = Object.values(report.vulnerabilities);
  }
} catch {
  findings = undefined;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (!findings) console.log(`::warning::could not audit ${name}, so it is unknown whether tools/no-cheerio is still needed`);
else if (findings.length > 0) console.log(`${name} still has findings, tools/no-cheerio stays: ${findings.map(f => `${f.name} (${f.severity})`).join(', ')}`);
else {
  console.log(`::error::${name} has no findings any more. Remove tools/no-cheerio, tests/no-cheerio.spec.ts, the "cheerio" devDependency and override in package.json, the notes in the documents and this step.`);
  process.exitCode = 1;
}
