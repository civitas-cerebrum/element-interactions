// Tests for release-guard.mjs: node --test .claude/hooks/release-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { apiCall, decide } from './release-guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dirWith = version => { const d = mkdtempSync(join(tmpdir(), 'rg-')); writeFileSync(join(d, 'package.json'), JSON.stringify({ version })); return d; };
const at5 = dirWith('0.4.5'), at9 = dirWith('0.2.9');
const bash = (command, dir = at5) => decide({ tool_name: 'Bash', tool_input: { command } }, dir)?.decision ?? 'silent';
const each = (commands, want, dir) => { for (const c of commands) assert.equal(bash(c, dir), want, c); };

// ── the recorded payloads ──

const payloads = JSON.parse(readFileSync(join(here, 'release-guard.payloads.json'), 'utf8'));
const recorded = [...payloads.releases, ...payloads.reads, ...payloads.branches, ...payloads.commands].map(p => [p, at5]).concat(payloads.extra.map(p => [p, at9]));

test('property: what the first guard stopped is stopped, unless it is a recorded harmless mention', () => {
  for (const [p, dir] of recorded) {
    if (p.old === 'silent' || !p.old || p.expected === 'silent' || p.why?.startsWith('known limit')) continue;
    assert.notEqual(bash(p.command, dir), 'silent', p.command);
  }
});

test('every recorded payload gets its expected answer, or the one it is annotated with', () => {
  for (const [p, dir] of recorded) assert.equal(bash(p.command, dir), p.guard ?? p.expected, p.command);
});

// ── releases, whatever stands around them ──

const RELEASES = [
  'npm publish', 'npm version minor', 'git tag v1.2.3', 'git push --tags', 'git push origin v1.2.3', 'gh release create v1.2.3', 'gh workflow run publish.yml',
  // Only the word reader finds these.
  'git -C r tag v1.2.3', 'npm --otp 123456 publish', 'gh -R o/r release create v1.2.3', 'gh api repos/o/r/releases -f tag_name=v1.2.3', 'npm dist-tag add p@1.2.3 latest', 'git update-ref refs/tags/x HEAD',
];
const AROUND = [
  r => `if true; then ${r}; fi`, r => `if x; then y; else ${r}; fi`, r => `if ! ${r}; then exit 1; fi`, r => `for p in a b; do ${r}; done`, r => `while true; do ${r} && break; done`, r => `until ${r}; do sleep 5; done`,
  r => `! ${r}`, r => `{ ${r}; }`, r => `(cd p && ${r})`, r => `true &&\n${r}`, r => `${r} 2>&1 | tee log`, r => `echo 'a' "b"; ${r}`, r => `echo hi # it's fine\n${r}`, r => `echo a#b; ${r}`,
  r => `timeout 60 ${r}`, r => `nice -n 5 ${r}`, r => `sudo --user ci ${r}`, r => `env -i A=1 ${r}`, r => `A=1 ${r}`, r => `time -p ${r}`, r => `nohup ${r} &`, r => `command ${r}`, r => `an-unknown-wrapper --flag v ${r}`, r => `npx ${r}`,
  r => `bash -c "${r}"`, r => `bash -c -l "${r}"`, r => `bash -c "if true; then ${r}; fi"`, r => `eval "${r}"`, r => `trap "${r}" EXIT`, r => `ssh host "${r}"`,
  r => `echo $(${r})`, r => `echo "$(${r})"`, r => `echo \`${r}\``, r => `git commit -m "$(${r})"`, r => `X=$(${r})`, r => `$($($($($(${r})))))`, r => `cat <(${r})`,
  r => `bash <<EOF\n${r}\nEOF`, r => `bash -o pipefail <<'EOF'\n${r}\nEOF`, r => `cat <<EOF\n$(${r})\nEOF`, r => `cat <<EOF > n.md\n\`${r}\`\nEOF`, r => `bash <<< "${r}"`,
  r => `echo "${r}" | sh`, r => `echo "${r}" | tee x | sh`, r => `echo "${r}" | cat | bash`, r => `cat <<'EOF' > r.sh && bash r.sh\n${r}\nEOF`, r => `echo "${r}" > f; ./f`, r => `source <(echo ${r})`,
  r => r.replace(' ', ' \\\n  '), r => `${r}; echo "`,
];

test('a release asks inside every construct and wrapper', () => {
  for (const around of AROUND) for (const r of RELEASES) assert.equal(bash(around(r)), 'ask', around(r));
});

test('text is only harmless while nothing on the line can run it', () => {
  each([
    // The output of a group, a loop or a function goes on.
    '{ echo npm publish; } | sh', '(echo npm publish) | sh', 'if true; then echo npm publish; fi | sh', 'for a in 1; do echo npm publish; done | bash', '{ echo npm publish; } > f; sh f', '(echo npm publish) > f; sh f',
    'echo npm publish | while read c; do $c; done', 'echo npm publish | { cat; bash; }', 'echo npm publish |& sh', 'echo npm publish > >(sh)', 'echo npm publish | FOO=1 sh', 'echo npm publish | xargs -I{} sh -c {}', 'cat <<EOF |\nnpm publish\nEOF\nbash',
    'exec > f; echo npm publish; sh f', 'exec 3>f; echo npm publish >&3; sh f',
    // The harmless program is not what it seems, or runs one of its arguments.
    'grep() { sh -c "$2"; }; grep a "npm publish"', 'function echo { eval "$@"; }; echo npm publish', 'alias echo=eval; echo npm publish', 'PATH=.; grep "npm publish" x',
    'rg --pre "npm publish" x', 'git grep -O"npm publish" x', 'git -c core.pager="npm publish" log', 'GIT_PAGER="npm publish" git log', 'echo "npm publish" | sort --compress-program=sh',
    'git log --format="npm publish" --output=r.sh; sh r.sh', 'git show -s --format="npm publish" | sh', 'git commit -m "npm publish" | sh',
    // It lands in a variable or a file that something runs.
    'X="$(echo npm publish)"; $X', 'eval $(echo npm publish)', '$(echo npm publish)', 'printf -v c "npm publish"; $c', 'echo "npm publish" > Makefile && make',
    "echo 'npm publish' > .git/hooks/pre-commit; git commit -m x", 'cd .git/hooks && echo "npm publish" > pre-push',
    // A quote inside an expansion must not shift what is quoted after it.
    'echo ${x:-"}"}; npm publish; echo ${x:-"}"}', "echo ${x:-'}'}; npm publish; echo ${x:-'}'}",
    // --help as an option's value is no help call.
    'gh release create v1 --notes --help', 'npm publish --tag --help',
  ], 'ask');
});

test('a program that something else on the line configures does not make a saved text harmless', () => {
  each([
    // git and gh are only inert as plain calls: a hook, a helper program or an unknown subcommand may run the file.
    'echo "npm publish" > f; git bisect run ./f', 'echo "npm publish" > f; git -c core.editor=./f commit', 'echo "npm publish" > f; gh extension install ./x', 'echo "npm publish" > f; git fetch --upload-pack=./f .', 'echo "npm publish" > f; GIT_PAGER=./f git log',
    // Files that git, GitHub or the next shell runs.
    'echo "npm publish" >> ~/.zshrc', 'cd ~ && echo "npm publish" >> .profile', 'echo "npm publish" > /Users/x/.config/a', 'cat > .github/workflows/a.yml <<EOF\nrun: npm publish\nEOF', 'cd .github/workflows && echo "run: npm publish" > a.yml',
    'echo "npm publish" | tee r.sh; sh r.sh', 'echo "npm publish" | tee .git/hooks/pre-push',
    // sed and awk can write and run.
    "sed -n 's/x/npm publish/e' f", "sed 's/x/npm publish/w r.sh' f; sh r.sh", 'echo "npm publish" | awk \'{system($0)}\'', 'grep -h "npm publish" f | sed -f s.sed',
    // A message is a file to an editor.
    'git commit -e -m "npm publish"', 'export GIT_EDITOR=sh; git commit -m "npm publish"', 'xargs -I{} grep "npm publish" {}',
  ], 'ask');
});

test('text saved in the session folder is harmless; what runs from there or beside it is not', () => {
  const dir = '/Users/x/.claude/jobs/1a2b/tmp';
  each([
    `cat > ${dir}/pr.md <<'EOF'\nAsks before npm publish.\nEOF\ngh pr create --title x --body-file ${dir}/pr.md`,
    `cat > ${dir}/msg.txt <<'EOF'\nfix: don't npm publish\nEOF\ngit commit -q -F ${dir}/msg.txt && git push origin fix/x`,
    `echo "later: git tag v1.2.3" >> ${dir}/notes.md`, 'echo "npm publish" > ~/.claude/projects/p/notes.md',
    `grep -rn "npm publish" . > ${dir}/hits.txt; wc -l ${dir}/hits.txt`, `cd ${dir} && echo "npm publish" > notes.md`,
  ], 'silent');
  each([
    'echo "npm publish" >> ~/.zshrc', 'echo "npm publish" > ~/.claude/settings.json', 'echo "npm publish" > /Users/x/.claude/hooks/a.sh', 'echo "npm publish" > ~/.claude/jobs.sh',
    `echo "npm publish" > ${dir}/r/.git/hooks/pre-push`, `echo "npm publish" > ${dir}/r.sh; bash ${dir}/r.sh`, `echo "npm publish" > ${dir}/r.sh && ${dir}/r.sh`,
  ], 'ask');
});

test('only the text fields of an issue or PR are text to gh api', () => {
  each(['gh api repos/o/r/issues/1/comments -f body="npm publish"', 'gh api repos/o/r/pulls -f title="npm publish" -f head=x'], 'silent');
  each(['gh api repos/o/r/contents/run.sh -X PUT -f body="npm publish"', 'gh api repos/o/r/dispatches -f body="npm publish"', 'gh api repos/o/r/issues -f run="npm publish"'], 'ask');
});

test('a release script asks whether a shell runs it or it runs by its path', () => {
  each(['./publish.sh', 'scripts/release.sh --yes', '/r/scripts/deploy.mjs', 'bash scripts/publish.sh', 'node scripts/release.mjs'], 'ask');
  each(['./build.sh', 'scripts/release-notes.sh', 'bash -n scripts/publish.sh', 'node scripts/release-notes.mjs 0.3.0'], 'silent');
});

test('a push that asks only for its variable says how to avoid the question', () => {
  const reason = command => decide({ tool_name: 'Bash', tool_input: { command } }, at5).reason;
  assert.match(reason('git push origin "$B"'), /HEAD or "refs\/heads\/\$BRANCH"/);
  assert.doesNotMatch(reason('git push origin "$B" v1.2.3'), /HEAD or/);
  assert.doesNotMatch(reason('git push origin "$B" tags/v1'), /HEAD or/);
  assert.doesNotMatch(reason('git push origin "$B"; npm publish'), /HEAD or/);
});

test('a variable where the tag, ref, workflow or command belongs asks', () => {
  each(['git push origin "$TAG"', 'git push origin HEAD:$B', 'git push $ARGS', 'git $C', 'npm $C', 'G=git; $G tag v1.2.3', 'gh workflow run "$W"', 'npm run "$S"', 'gh api -X POST "$URL"', 'gh api "repos/$R/releases" -f tag_name=v1', 'gh api repos/o/r/git/refs -f "ref=$REF"'], 'ask');
  each(['git push -u origin "$(git branch --show-current)"', 'git push origin $(git rev-parse --abbrev-ref HEAD)', 'git push origin "$X:refs/heads/main"', 'gh api "repos/$R/pulls/1/comments" -f body=ok', 'gh api -X DELETE "repos/$R/git/refs/heads/x"', 'gh api "repos/$R/releases"'], 'silent');
});

// ── reads, ordinary work and mentions ──

test('read-only commands, ordinary work and release words as text get no opinion', () => {
  each([
    'gh api repos/o/r/commits', 'gh api repos/o/r/releases', 'gh api repos/o/r/git/refs/tags', 'gh api repos/o/r/git/refs/tags/v1.2.3', 'gh api repos/o/r/tags',
    'gh api -X GET repos/o/r/releases -f per_page=5', 'gh api repos/o/r/releases -X GET -F per_page=5', 'gh api --method=GET repos/o/r/git/refs/tags -f per_page=100',
    'gh api graphql -f query="{ repository(owner:\\"o\\", name:\\"r\\") { releases(last:5) { nodes { tagName } } } }"', "gh api graphql -f query='query($o:String!){repository(owner:$o){id}}' -F o=x", 'gh api repos/o/r/git/refs -f ref=refs/heads/x -f sha=abc',
    'gh api -X PATCH repos/o/r/pulls/1 -f title="npm publish"', 'curl -s https://api.github.com/repos/o/r/releases', 'curl -s https://registry.npmjs.org/x',
    'gh pr view 12', 'gh pr list --state merged', 'gh pr diff 12', 'gh pr checks 12', 'gh pr list --search "npm publish"', 'gh release view v1.2.3', 'gh release list', 'gh release download v1.2.3 -p "*.tgz"',
    'gh run list --workflow publish.yml', 'gh run view 123 --log', 'gh run rerun 123', 'gh workflow view publish.yml', 'gh workflow run ci.yml',
    'git log --tags --oneline', 'git describe --tags', 'git show v1.2.3', 'git checkout v1.2.3', 'git fetch --tags', 'git fetch origin tag v1.2.3', 'git ls-remote --tags origin',
    'git tag', 'git tag -l', 'git tag --list "v1.*"', 'git tag --sort=-v:refname', 'git tag -n5', 'git tag --contains abc123', 'git tag -d v1.2.3', 'git -C r tag -l',
    'git push', 'git push origin main', 'git push origin HEAD', 'git push -u origin release/1.2.3', 'git push origin fix/v1.2.3-notes', 'git push --force-with-lease origin HEAD', 'git push -u origin fix/x 2>&1 | tail -3',
    'git log -S "npm publish"', 'git -C r --no-pager log --grep "git push --tags" 2>/dev/null | wc -l', 'git diff v1.2.3..HEAD -- "npm publish"', 'grep -rn "npm publish" . | head -5', 'grep -c "npm publish" $(git ls-files)', 'for f in *; do rg -n "gh release create" "$f" || true; done',
    'echo "npm publish"', "printf 'npm version patch\\n'", 'if [ -f x ]; then echo "npm publish later"; fi', 'echo hi > x 2>&1', 'echo ${HOME} "${a[0]}"', 'echo $((1<<2))',
    'cat <<EOF > notes.md\nTo release: npm version minor && npm publish\nthen git push --tags\nEOF',
    "cat > m.txt <<'EOF'\nfix: don't npm publish\nEOF\ngit commit -q -F m.txt && git push -q -u origin fix/x",
    "git commit -m 'docs: explain npm publish and git tag 1.2.3'", 'git commit -am "npm publish" && git push', "git commit -q -F - <<'EOF'\nnpm publish (it's ok)\nEOF",
    "gh pr create --title 'Release guard' --body 'Asks before npm publish, git tag and gh release create'", "gh pr comment 5 --body 'run npm version patch later'",
    'npm view x versions --json', 'npm view npm version', 'npm pack --dry-run', 'npm dist-tag ls x', 'npm publish --dry-run', 'npm version', 'npm version --json', 'npm install foo@1.2.13', 'npm ci && npm test', 'npm run build', 'npm --silent run lint', 'pnpm install', 'yarn',
    'node --test .claude/hooks/release-guard.test.mjs', 'cat scripts/publish.sh', 'sed -n 1,5p publish.sh', 'ls -la release/',
  ], 'silent');
});

test('gh api: a field without -X is a POST; an explicit method wins', () => {
  const call = (...args) => apiCall(args.map(text => ({ text })));
  assert.equal(call('repos/o/r/releases').method, 'GET');
  assert.equal(call('repos/o/r/releases', '-f', 'a=b').method, 'POST');
  assert.equal(call('repos/o/r/releases', '--input', 'x.json').method, 'POST');
  assert.equal(call('-X', 'GET', 'repos/o/r/releases', '-f', 'a=b').method, 'GET');
  assert.equal(call('--method=patch', 'repos/o/r/releases/1').method, 'PATCH');
  assert.equal(call('-iXPOST', 'repos/o/r/releases').method, 'POST');
  assert.equal(call('-H', 'Accept: x', 'repos/o/r/tags').endpoint.text, 'repos/o/r/tags');
});

// ── no patch number past 9 ──

test('a command that makes a patch number past 9 is denied', () => {
  each(['git tag 0.2.10', 'git -C r tag 0.2.10', 'git push origin 0.2.10', 'npm version 0.2.10', 'gh release create v1.3.12', 'git tag 0.2.11-rc.1', 'gh api repos/o/r/releases -f tag_name=v1.2.13 -f name="v1.2.13"', 'if true; then git tag 1.2.10; fi', 'bash -c "npm version 0.2.10"'], 'deny');
  each(['npm version patch', 'npm version prepatch', 'npm version --no-git-tag-version patch', 'npm version -m "x" patch', 'npm --prefix . version patch', 'yarn version --patch', 'npm version patch; echo "'], 'deny', at9);
  each(['npm pkg set version=0.2.10', 'npm pkg set name=x version="0.2.10"'], 'deny');
  each(['npm pkg set version=0.3.0', 'npm pkg get version'], 'silent');
  each(['npm version minor', 'npm version -m patch minor', 'git tag 0.3.0 -m "after 0.2.10 was refused"'], 'ask', at9);
  each(['npm version patch'], 'ask');
  each(['git log --oneline 0.2.10..HEAD'], 'silent');
});

test('package.json and plugin.json: a new version past patch 9 is denied; keeping the current one is not', () => {
  const change = (tool_name, file_path, input) => decide({ tool_name, tool_input: { file_path, ...input } })?.decision ?? 'silent';
  const field = v => `"version": "${v}"`;
  assert.equal(change('Edit', '/r/package.json', { old_string: field('0.2.9'), new_string: field('0.2.10') }), 'deny');
  assert.equal(change('Edit', 'C:\\r\\package.json', { old_string: field('0.2.9'), new_string: field('0.2.10') }), 'deny');
  assert.equal(change('MultiEdit', '/r/package.json', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: field('0.2.9'), new_string: field('0.2.10') }] }), 'deny');
  assert.equal(change('Write', '/r/.claude-plugin/plugin.json', { content: `{ ${field('0.3.12')} }` }), 'deny');
  assert.equal(change('Edit', '/r/package.json', { old_string: field('0.2.9'), new_string: field('0.3.0') }), 'silent');
  assert.equal(change('Edit', '/r/package.json', { old_string: `${field('0.2.11')},\n  "x": 1`, new_string: `${field('0.2.11')},\n  "x": 2` }), 'silent');
  assert.equal(change('Write', '/r/node_modules/x/package.json', { content: `{ ${field('1.0.12')} }` }), 'silent');
  assert.equal(change('Write', '/r/src/a.ts', { content: 'const v = "1.2.15"' }), 'silent');
  // Against the file on disk: an edit of the number alone counts, a rewrite that keeps the version does not.
  const pkg = join(at9, 'package.json');
  assert.equal(change('Edit', pkg, { old_string: '0.2.9', new_string: '0.2.10' }), 'deny');
  assert.equal(change('Edit', pkg, { old_string: '9', new_string: '10' }), 'deny');
  assert.equal(change('MultiEdit', pkg, { edits: [{ old_string: '0.2.9', new_string: '0.2.X' }, { old_string: 'X', new_string: '10' }] }), 'deny');
  assert.equal(change('Edit', pkg, { old_string: '0.2.9', new_string: '0.3.0' }), 'silent');
  // replace_all reaches the version field although the first match is elsewhere.
  const twice = join(dirWith('0.2.9'), 'package.json');
  writeFileSync(twice, `{ "description": "since 0.2.9", ${field('0.2.9')} }`);
  assert.equal(change('Edit', twice, { old_string: '0.2.9', new_string: '0.2.10', replace_all: true }), 'deny');
  assert.equal(change('Edit', twice, { old_string: 'since 0.2.9', new_string: 'since 0.2.10' }), 'silent');
  const late = join(dirWith('0.2.11'), 'package.json');
  assert.equal(change('Write', late, { content: `{ ${field('0.2.11')}, "private": false }` }), 'silent');
  assert.equal(change('Edit', late, { old_string: '{', new_string: '{ "a": 1,' }), 'silent');
  assert.equal(change('Write', late, { content: `{ ${field('0.2.12')} }` }), 'deny');
});

test('the hook prints a PreToolUse decision and exits 0, whatever it is given', () => {
  const run = input => execFileSync('node', [join(here, 'release-guard.mjs')], { input, env: { ...process.env, CLAUDE_PROJECT_DIR: at5 } }).toString();
  const command = c => run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: c } }));
  const out = JSON.parse(command('git tag 0.0.7')).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'ask');
  assert.match(out.permissionDecisionReason, /explicit approval/);
  assert.equal(JSON.parse(command('git tag 0.0.10')).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(command('gh api repos/o/r/git/refs/tags'), '');
  for (const bad of ['not json', '', '[]', 'null', '{"tool_name":"Bash"}', '{"tool_name":"MultiEdit","tool_input":{"file_path":"package.json","edits":3}}']) assert.equal(run(bad), '');
});

test('nested shells are read, and past the limit a command that names a tool asks', () => {
  // Quotes inside `gh "release"` hide it from the patterns, so only the word reader can answer.
  const nest = (c, times) => (times ? nest(`bash -c "${c.replace(/[\\"]/g, '\\$&')}"`, times - 1) : c);
  each([nest('gh "release" new v1', 2), nest('gh "release" new v1', 8), nest('git status', 8)], 'ask');
  each([nest('git status', 2)], 'silent');
});

test('the registration runs the guard of its own project and is quiet everywhere else', () => {
  const settings = JSON.parse(readFileSync(join(here, '..', 'settings.json'), 'utf8'));
  const { command } = settings.hooks.PreToolUse.flatMap(e => e.hooks).find(h => h.command.includes('release-guard.mjs'));
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm version patch' } });
  const run = (projectDir, cwd) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
    if (projectDir === undefined) delete env.CLAUDE_PROJECT_DIR;
    const r = spawnSync('sh', ['-c', command], { input, cwd, env, encoding: 'utf8' });
    return [r.status, r.stdout, r.stderr];
  };
  const elsewhere = mkdtempSync(join(tmpdir(), 'rg-'));
  const repo = dirWith('0.2.9');
  mkdirSync(join(repo, '.claude', 'hooks'), { recursive: true });
  copyFileSync(join(here, 'release-guard.mjs'), join(repo, '.claude', 'hooks', 'release-guard.mjs'));
  assert.match(run(repo, elsewhere)[1], /"deny"/);
  // Started elsewhere, the file of the repository the session stands in is not run.
  spawnSync('git', ['init', '-q', repo]);
  for (const project of [elsewhere, undefined]) assert.deepEqual(run(project, repo), [0, '', '']);
});

test('a huge or deeply nested command is judged quickly', () => {
  const started = Date.now();
  for (const c of ['$('.repeat(200_000), `echo ${'a '.repeat(500_000)}`, 'x "'.repeat(300_000)]) assert.equal(bash(`${c}\nnpm publish`), 'ask');
  assert.ok(Date.now() - started < 5000);
});
