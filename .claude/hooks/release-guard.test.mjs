// Tests for release-guard.mjs: node --test .claude/hooks/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { decide, ghApiCall } from './release-guard.mjs';

const dirWith = version => { const d = mkdtempSync(join(tmpdir(), 'rg-')); writeFileSync(join(d, 'package.json'), JSON.stringify({ version })); return d; };
const at5 = dirWith('0.4.5'), at9 = dirWith('0.2.9');
const bash = (command, dir = at5) => decide({ tool_name: 'Bash', tool_input: { command } }, dir)?.decision ?? null;

// Reads and ordinary work: nothing here releases anything, so the guard has no opinion.
const READS = [
  // gh api reads: no fields, or fields with an explicit GET, or a graphql query.
  'gh api repos/o/r/commits',
  'gh api repos/o/r/releases',
  'gh api repos/o/r/releases/latest',
  'gh api repos/o/r/git/refs/tags',
  'gh api repos/o/r/git/refs/tags/v1.2.3',
  'gh api repos/o/r/tags',
  'gh api -X GET repos/o/r/releases -f per_page=5',
  'gh api repos/o/r/releases -X GET -F per_page=5',
  'gh api --method GET repos/o/r/git/refs/tags -f per_page=100',
  'gh api --method=GET repos/o/r/releases -F per_page=1',
  'gh api repos/o/r/commits --paginate --jq ".[].sha"',
  "gh api 'repos/o/r/releases?per_page=5' --jq '.[].tag_name'",
  'gh api graphql -f query="{ repository(owner:\\"o\\", name:\\"r\\") { releases(last:5) { nodes { tagName } } } }"',
  'gh api repos/o/r/git/refs -f ref=refs/heads/feature -f sha=abc',
  // gh reads.
  'gh pr view 12', 'gh pr list --state merged', 'gh pr diff 12', 'gh pr checks 12',
  'gh release view v1.2.3', 'gh release list', 'gh release download v1.2.3 -p "*.tgz"',
  'gh run list --workflow publish.yml', 'gh run view 123 --log', 'gh workflow view publish.yml',
  'gh workflow run ci.yml', 'gh workflow run ci.yml -f mode=release',
  // git history and tag reads.
  'git log --tags --oneline', 'git describe --tags', 'git show v1.2.3', 'git fetch --tags',
  'git tag', 'git tag -l', 'git tag --list "v1.*"', 'git tag --sort=-v:refname', 'git tag -n5', 'git tag --contains abc123',
  'git tag -d v1.2.3', 'git ls-remote --tags origin',
  'git push origin main', 'git push -u origin release/1.2.3', 'git push origin fix/v1.2.3-notes', 'git push --force-with-lease origin HEAD',
  // Release words as text: search patterns, echo, heredoc bodies, messages and bodies.
  'git log -S "npm publish"', 'git log --grep "git tag"', 'git log --oneline -G "gh release create"',
  'grep -rn "npm publish" .', 'rg "git push --tags" docs',
  'echo "npm publish"', 'echo "run git tag v1.2.3 then git push origin v1.2.3"', "printf 'npm version patch\\n'",
  'cat <<EOF > notes.md\nTo release: npm version minor && npm publish\nthen git push --tags\nEOF',
  "cat > notes.md <<'EOF'\ngh release create v1.2.3\nEOF",
  "git commit -m 'docs: explain npm publish and git tag 1.2.3'",
  'git commit -m "chore: note that gh release create needs approval"',
  "git commit -F - <<'EOF'\nfix: guard npm publish | git push --tags\nEOF",
  "gh pr create --title 'Release guard' --body 'Asks before npm publish, git tag and gh release create'",
  "gh pr comment 5 --body 'run npm version patch later'",
  'node -e "console.log(\'npm publish\')"', 'jq ".scripts.release" package.json',
  // npm reads.
  'npm view @civitas-cerebrum/achilles versions --json', 'npm pack --dry-run', 'npm dist-tag ls @civitas-cerebrum/achilles',
  'npm publish --dry-run', 'npm version', 'npm version --json', 'npm install foo@1.2.13', 'npm run test', 'npm test',
  'echo hi > /tmp/x 2>&1', 'echo ${HOME}',
];

// Real releases: each one asks.
const RELEASES = [
  'git tag v1.2.3', 'git tag -a v1.2.3 -m "release"', 'git tag -f v1.2.3 abc123', 'git -C repo tag v1.2.3',
  'git push origin v1.2.3', 'git push --tags', 'git push --follow-tags origin main', 'git push --mirror',
  'git push origin refs/tags/v1.2.3', 'git push origin HEAD:refs/tags/v1.2.3', 'git push origin :v1.2.3', 'git push origin --delete v1.2.3', 'git push origin tag v1.2.3',
  'npm version minor', 'npm version 1.2.4 --no-git-tag-version', 'npm --prefix pkg version minor',
  'npm publish', 'npm publish --access public', 'cd pkg && npm publish', 'npm run build && npm publish --access public', 'FOO=1 npm publish',
  'pnpm publish', 'yarn npm publish', 'yarn publish', 'bun publish',
  'npm dist-tag add pkg@1.2.3 latest', 'npm dist-tag rm pkg beta', 'npm unpublish pkg@1.2.3', 'npm deprecate pkg@1.2.3 "old"',
  'npm run release', 'npm run publish:npm',
  'gh release create v1.2.3 --notes x', 'gh release edit v1.2.3 --draft=false', 'gh release upload v1.2.3 a.tgz', 'gh release delete v1.2.3 -y',
  'gh workflow run publish.yml', 'gh workflow run release.yml -f version=1.2.3', 'gh workflow run',
  'gh api -X POST repos/o/r/releases -f tag_name=v1.2.3', 'gh api -XPOST repos/o/r/releases', 'gh api repos/o/r/releases -f tag_name=v1.2.3',
  'gh api repos/o/r/releases/123 -X PATCH -f draft=false', 'gh api --method DELETE repos/o/r/releases/123',
  'gh api repos/o/r/git/refs -f ref=refs/tags/v1.2.3 -f sha=abc', 'gh api repos/o/r/git/refs --input body.json',
  'gh api -X DELETE repos/o/r/git/refs/tags/v1.2.3', 'gh api repos/o/r/git/tags -f tag=v1.2.3 -f message=x -f object=abc -f type=commit',
  'gh api graphql -f query="mutation { createRef(input:{}) { ref { name } } }"',
  'gh api -X POST repos/o/r/actions/workflows/publish.yml/dispatches -f ref=main',
  // What the shell runs, wherever it sits on the line.
  'echo $(npm publish)', 'echo "tagged: $(git tag v1.2.3)"', 'echo `npm publish`',
  'bash -c "npm publish"', "sh -lc 'git push --tags'", 'eval "npm publish"', 'env -i PATH=/usr/bin npm publish', 'sudo -u ci npm publish',
  'bash <<EOF\nnpm publish\nEOF', 'echo "npm publish" | sh', 'cat <<EOF | bash\ngit push --tags\nEOF',
  'ls | xargs -I {} git tag {}', '{ npm publish; }', '(cd pkg && npm publish)',
  'git fetch && git tag 0.4.1 abc && git push -q origin 0.4.1',
  // A line the parser cannot split falls back to the patterns.
  'echo "npm publish',
];

test('read-only and ordinary commands get no opinion', () => {
  for (const c of READS) assert.equal(bash(c), null, c);
});

test('every real release action asks for approval', () => {
  for (const c of RELEASES) assert.equal(bash(c), 'ask', c);
});

test('gh api: a field without -X is a POST; an explicit method wins', () => {
  assert.equal(ghApiCall(['repos/o/r/releases']).method, 'GET');
  assert.equal(ghApiCall(['repos/o/r/releases', '-f', 'a=b']).method, 'POST');
  assert.equal(ghApiCall(['-X', 'GET', 'repos/o/r/releases', '-f', 'a=b']).method, 'GET');
  assert.equal(ghApiCall(['--method=patch', 'repos/o/r/releases/1']).method, 'PATCH');
  assert.equal(ghApiCall(['-H', 'Accept: x', 'repos/o/r/tags']).endpoint, 'repos/o/r/tags');
});

test('a patch number past 9 is denied', () => {
  for (const c of ['git tag 0.2.10', 'git push origin 0.2.10', 'npm version 0.2.10', 'gh release create v1.3.12', 'git tag 0.2.11-rc.1', 'gh api repos/o/r/releases -f tag_name=v1.2.13'])
    assert.equal(bash(c), 'deny', c);
  assert.equal(bash('npm version patch', at9), 'deny');
  assert.equal(bash('npm version patch', at5), 'ask');
  assert.equal(bash('npm version minor', at9), 'ask');
  assert.equal(bash('git log --oneline 0.2.10..HEAD'), null);
});

test('package.json and plugin.json: a new version past patch 9 is denied; keeping the current one is not', () => {
  const edit = (file_path, input) => decide({ tool_name: input.content !== undefined ? 'Write' : 'Edit', tool_input: { file_path, ...input } })?.decision ?? null;
  assert.equal(edit('/r/package.json', { old_string: '"version": "0.2.9"', new_string: '"version": "0.2.10"' }), 'deny');
  assert.equal(edit('/r/.claude-plugin/plugin.json', { content: '{ "version": "0.3.12" }' }), 'deny');
  assert.equal(edit('/r/package.json', { old_string: '"version": "0.2.9"', new_string: '"version": "0.3.0"' }), null);
  assert.equal(edit('/r/package.json', { old_string: '"version": "0.2.11",\n  "x": 1', new_string: '"version": "0.2.11",\n  "x": 2' }), null);
  assert.equal(edit('/r/node_modules/x/package.json', { content: '{ "version": "1.0.12" }' }), null);
  assert.equal(edit('/r/src/a.ts', { content: 'const v = "1.2.15"' }), null);
  const pkg = join(dirWith('0.2.11'), 'package.json');
  writeFileSync(pkg, '{ "version": "0.2.11" }');
  assert.equal(edit(pkg, { content: '{ "version": "0.2.11", "private": false }' }), null);
  assert.equal(edit(pkg, { content: '{ "version": "0.2.12" }' }), 'deny');
});

test('the hook prints a PreToolUse decision and exits 0', () => {
  const hook = join(dirname(fileURLToPath(import.meta.url)), 'release-guard.mjs');
  const run = payload => execFileSync('node', [hook], { input: JSON.stringify(payload), env: { ...process.env, CLAUDE_PROJECT_DIR: at5 } }).toString();
  const out = JSON.parse(run({ tool_name: 'Bash', tool_input: { command: 'git tag 0.0.7' } }));
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /explicit approval/);
  assert.equal(JSON.parse(run({ tool_name: 'Bash', tool_input: { command: 'git tag 0.0.10' } })).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'ls' } }), '');
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'gh api repos/o/r/git/refs/tags' } }), '');
  assert.equal(execFileSync('node', [hook], { input: 'not json' }).toString(), '');
});
