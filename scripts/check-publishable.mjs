// Refuses a dependency on a local path (file:, link:), which nobody who installs the package has. Run before every
// publish and in the pull request checks. The one exception is a development dependency of this repository only:
// the cheerio placeholder (tools/no-cheerio).
import { readFileSync } from 'node:fs';

const ALLOWED = { devDependencies: { cheerio: 'file:tools/no-cheerio' } };
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const bad = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(kind =>
  Object.entries(manifest[kind] ?? {})
    .filter(([name, version]) => /^(file|link):/.test(version) && ALLOWED[kind]?.[name] !== version)
    .map(([name, version]) => `${kind}: ${name} ${version}`));
if (bad.length > 0) {
  console.error(`Unpublishable dependencies:\n  ${bad.join('\n  ')}`);
  process.exit(1);
}
