#!/usr/bin/env node
// release-guard.mjs — Claude Code PreToolUse hook enforcing two repository rules
// (CONTRIBUTING.md §"Release rules"):
//
//   1. No patch number past 9. After x.y.9 the next release is x.(y+1).0, never x.y.10.
//      A tag, `npm version`, `gh release` or a package.json / plugin.json version that breaks it
//      is DENIED.
//   2. No release without the user's explicit approval. Creating or pushing a tag, `npm version`,
//      `npm publish`, `gh release create|edit|upload|delete` and dispatching a publish workflow
//      are sent to the user as an ASK, every time, whatever the session's permission mode.
//
// Reads the hook payload on stdin; prints a PreToolUse decision or nothing (no opinion).
// Never throws: a payload it cannot read gets no opinion.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_PATCH = 9;
const VERSION = /(?<![\w.@/-])v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?![\w.])/g;

export function versionsIn(text) {
  return [...String(text).matchAll(VERSION)].map(m => ({ text: m[0], patch: Number(m[3]) }));
}

/** The release actions in a shell command, each { action, args } (args = the rest of its segment). */
export function releaseActions(command) {
  const found = [];
  for (const seg of String(command).split(/&&|\|\||;|\||\n/)) {
    const s = seg.trim();
    let m;
    if ((m = s.match(/\bgit\s+tag\b(.*)$/))) {
      const rest = m[1].trim();
      // Listing, verifying or deleting a local tag is no release; creating one is.
      const listing = rest === '' || /^(-l|--list|-n\d*|--contains|--points-at|--merged|--no-merged|--sort|--format|-v|--verify|-d|--delete)\b/.test(rest);
      if (!listing) found.push({ action: 'git tag', args: rest });
    } else if ((m = s.match(/\bgit\s+push\b(.*)$/))) {
      const rest = m[1];
      if (/--tags\b|--follow-tags\b|refs\/tags\//.test(rest) || versionsIn(rest).length) found.push({ action: 'git push (tag)', args: rest });
    } else if ((m = s.match(/\bnpm\s+version\b(.*)$/))) {
      const rest = m[1].trim();
      if (rest && !/^--?(json|help)\b/.test(rest)) found.push({ action: 'npm version', args: rest });
    } else if ((m = s.match(/\bnpm\s+publish\b(.*)$/))) {
      if (!/--dry-run\b/.test(m[1])) found.push({ action: 'npm publish', args: m[1] });
    } else if ((m = s.match(/\bgh\s+release\s+(create|edit|upload|delete)\b(.*)$/))) {
      found.push({ action: `gh release ${m[1]}`, args: m[2] });
    } else if ((m = s.match(/\bgh\s+workflow\s+run\b(.*)$/)) && /publish|release/i.test(m[1])) {
      found.push({ action: 'gh workflow run (publish)', args: m[1] });
    }
  }
  return found;
}

function currentVersion(dir) {
  try {
    const p = join(dir, 'package.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')).version : undefined;
  } catch { return undefined; }
}

/** `npm version patch` from x.y.9 would make x.y.10. */
function bumpBreaksRule(args, dir) {
  if (!/^(patch|prepatch)\b/.test(args.trim())) return null;
  const v = currentVersion(dir);
  const m = v && v.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m && Number(m[3]) + 1 > MAX_PATCH ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : null;
}

export function decide(payload, dir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd()) {
  const tool = payload?.tool_name;
  const input = payload?.tool_input ?? {};
  const rule1 = v => `Repository rule: no patch number past ${MAX_PATCH} (${v}). After x.y.${MAX_PATCH} the next release is x.(y+1).0. See CONTRIBUTING.md §"Release rules".`;

  if (tool === 'Bash') {
    const actions = releaseActions(input.command ?? '');
    if (!actions.length) return null;
    for (const a of actions) {
      const bad = versionsIn(a.args).find(v => v.patch > MAX_PATCH);
      if (bad) return { decision: 'deny', reason: rule1(bad.text) };
      if (a.action === 'npm version') {
        const next = bumpBreaksRule(a.args, dir);
        if (next) return { decision: 'deny', reason: rule1(`npm version ${a.args.trim()} would make ${next}`) };
      }
    }
    return {
      decision: 'ask',
      reason: `Release action (${actions.map(a => a.action).join(', ')}): repository rule, no release without the user's explicit approval. Approve only if the user asked for this release. See CONTRIBUTING.md §"Release rules".`,
    };
  }

  if (['Edit', 'Write', 'MultiEdit'].includes(tool)) {
    const file = String(input.file_path ?? '');
    if (!/(^|\/)(package\.json|plugin\.json)$/.test(file) || /node_modules\//.test(file)) return null;
    const texts = [input.content, input.new_string, ...(input.edits ?? []).map(e => e.new_string)].filter(t => typeof t === 'string');
    for (const t of texts) {
      for (const m of t.matchAll(/"version"\s*:\s*"(\d+)\.(\d+)\.(\d+)/g)) {
        if (Number(m[3]) > MAX_PATCH) return { decision: 'deny', reason: rule1(`${m[1]}.${m[2]}.${m[3]} in ${file}`) };
      }
    }
  }
  return null;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let payload;
  try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
  const d = decide(payload);
  if (d) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason },
    }));
  }
  process.exit(0);
}
