// Tests for release-guard.mjs: node --test .claude/hooks/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { decide } from './release-guard.mjs';

const dirWith = version => { const d = mkdtempSync(join(tmpdir(), 'rg-')); writeFileSync(join(d, 'package.json'), JSON.stringify({ version })); return d; };
const at5 = dirWith('0.4.5'), at9 = dirWith('0.2.9');
const bash = (command, dir = at5) => decide({ tool_name: 'Bash', tool_input: { command } }, dir)?.decision ?? null;

test('release actions ask for approval', () => {
  for (const c of ['git tag 0.4.1', 'git tag -a 0.4.1 -m x', 'git push origin 0.4.1', 'git push --tags', 'git push origin refs/tags/0.4.1',
    'npm version 0.4.2 --no-git-tag-version', 'npm version minor', 'npm publish --access public', 'gh release create 0.4.1 --notes x',
    'gh release edit 0.4.1 --notes-file n.md', 'gh workflow run publish.yml', 'git fetch && git tag 0.4.1 abc && git push -q origin 0.4.1'])
    assert.equal(bash(c), 'ask', c);
});

test('ordinary commands get no opinion', () => {
  for (const c of ['git tag', 'git tag -l', 'git tag --list "0.*"', 'git tag -d 0.4.1', 'git push origin main', 'git push -u origin release/0.4.1',
    'npm publish --dry-run', 'npm version', 'npm install foo@1.2.13', 'gh release view 0.4.0', 'gh release list', 'gh workflow run ci.yml', 'npm test'])
    assert.equal(bash(c), null, c);
});

test('a patch number past 9 is denied', () => {
  for (const c of ['git tag 0.2.10', 'git push origin 0.2.10', 'npm version 0.2.10', 'gh release create v1.3.12', 'git tag 0.2.11-rc.1'])
    assert.equal(bash(c), 'deny', c);
  assert.equal(bash('npm version patch', at9), 'deny');
  assert.equal(bash('npm version patch', at5), 'ask');
  assert.equal(bash('npm version minor', at9), 'ask');
});

test('package.json and plugin.json versions past patch 9 are denied', () => {
  const edit = (file_path, input) => decide({ tool_name: input.content ? 'Write' : 'Edit', tool_input: { file_path, ...input } })?.decision ?? null;
  assert.equal(edit('/r/package.json', { old_string: '"version": "0.2.9"', new_string: '"version": "0.2.10"' }), 'deny');
  assert.equal(edit('/r/.claude-plugin/plugin.json', { content: '{ "version": "0.3.12" }' }), 'deny');
  assert.equal(edit('/r/package.json', { old_string: '"version": "0.2.9"', new_string: '"version": "0.3.0"' }), null);
  assert.equal(edit('/r/node_modules/x/package.json', { content: '{ "version": "1.0.12" }' }), null);
  assert.equal(edit('/r/src/a.ts', { content: 'const v = "1.2.15"' }), null);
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
  assert.equal(execFileSync('node', [hook], { input: 'not json' }).toString(), '');
});
