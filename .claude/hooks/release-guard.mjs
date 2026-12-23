#!/usr/bin/env node
// release-guard.mjs — a contributor-only Claude Code PreToolUse hook. It is registered in this
// repository's .claude/settings.json and is never part of the published package. Two release rules:
//
//   1. No patch number past 9. After x.y.9 the next release is x.(y+1).0, never x.y.10.
//      A tag, `npm version`, `gh release` or a package.json / plugin.json version change that breaks it
//      is DENIED.
//   2. No release without the user's explicit approval. Creating, pushing or deleting a tag,
//      `npm version <bump>`, `npm|pnpm|yarn|bun publish`, `npm dist-tag add|rm|set`, `npm unpublish|deprecate`,
//      `npm run release|publish`, `gh release create|edit|upload|delete`, a release or tag write through
//      `gh api`, and dispatching a publish/release/deploy workflow are sent to the user as an ASK, every
//      time, whatever the session's permission mode.
//
// Only commands the shell would run count. The line is split into words and simple commands the way the
// shell reads it, so quoted text, heredoc bodies and the arguments of echo, grep, `git log -S`,
// `git commit -m` or `gh pr create --body` never fire, and a `gh api` read (no fields, or -X GET) is not a
// write. What does run is followed: `$(…)` and backticks, `bash -c '…'`, `eval`, `xargs`, and a heredoc or
// echo piped into a shell. A line it cannot split (an unbalanced quote, an unterminated heredoc) falls
// back to plain pattern matching, so it errs toward asking.
//
// Self-contained (Node built-ins only) so it can be copied between repositories unchanged.
// Reads the hook payload on stdin; prints a PreToolUse decision or nothing (no opinion). Never throws.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_PATCH = 9;
const VERSION = /(?<![\w.@/-])v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?![\w.])/g;
const VERSION_NAME = /^v?\d+\.\d+(\.\d+)?([-+.][0-9A-Za-z.+-]*)?$/;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const WORKFLOW_RELEASE = /publish|release|deploy/i;

export function versionsIn(text) {
  return [...String(text).matchAll(VERSION)].map(m => ({ text: m[0], patch: Number(m[3]) }));
}

// ── the shell model: words, simple commands, heredocs, substitutions ──

class Unparseable extends Error {}

/** The text of a `$(…)` whose body starts at i: [body, index after the closing paren]. */
function readSubstitution(s, i) {
  let depth = 1, q = '';
  const start = i;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return [s.slice(start, i), i + 1];
  }
  throw new Unparseable('unbalanced $(');
}

/**
 * Splits a command line into simple commands, each { words, heredocs, pipedFrom }: the shell words with
 * quotes removed, the heredoc bodies fed to it, and the command piped into it. `nested` collects the
 * command strings the line runs inside `$(…)` and backticks, to be judged as lines of their own.
 * Throws Unparseable on a line the shell itself would not accept.
 */
export function parse(line, nested = []) {
  const s = String(line);
  const cmds = [];
  const fresh = pipedFrom => ({ words: [], heredocs: [], pipedFrom });
  let cur = fresh(null);
  let word = null;            // the word being built, or null between words
  let redirect = false;       // the word being built is a redirection target, not an argument
  const pending = [];         // heredocs whose bodies start after the next newline
  const endWord = () => {
    if (word === null) return;
    if (redirect) redirect = false; else cur.words.push(word);
    word = null;
  };
  const endCmd = piped => {
    endWord();
    const prev = cur;
    const any = prev.words.length > 0 || prev.heredocs.length > 0;
    if (any) cmds.push(prev);
    cur = fresh(piped && any ? prev : null);
  };
  const readBodies = i => {
    while (pending.length) {
      const h = pending.shift();
      const lines = [];
      for (;;) {
        if (i >= s.length) throw new Unparseable('unterminated heredoc');
        const nl = s.indexOf('\n', i);
        const raw = nl === -1 ? s.slice(i) : s.slice(i, nl);
        i = nl === -1 ? s.length : nl + 1;
        if ((h.strip ? raw.replace(/^\t+/, '') : raw) === h.delim) break;
        lines.push(raw);
      }
      h.cmd.heredocs.push(lines.join('\n'));
    }
    return i;
  };
  const substitution = (i, close) => {
    if (close === ')') { const [body, k] = readSubstitution(s, i); nested.push(body); return k; }
    const k = s.indexOf('`', i);
    if (k === -1) throw new Unparseable('unbalanced backtick');
    nested.push(s.slice(i, k));
    return k + 1;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      if (s[i + 1] !== '\n') word = (word ?? '') + (s[i + 1] ?? '');
      i += 2; continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) throw new Unparseable('unbalanced quote');
      word = (word ?? '') + s.slice(i + 1, end); i = end + 1; continue;
    }
    if (c === '"') {
      let j = i + 1, text = '';
      for (;;) {
        if (j >= s.length) throw new Unparseable('unbalanced quote');
        const d = s[j];
        if (d === '"') break;
        if (d === '\\' && /["\\$`\n]/.test(s[j + 1] ?? '')) { text += s[j + 1]; j += 2; continue; }
        if (d === '$' && s[j + 1] === '(' && s[j + 2] !== '(') { j = substitution(j + 2, ')'); text += '$(…)'; continue; }
        if (d === '`') { j = substitution(j + 1, '`'); text += '`…`'; continue; }
        text += d; j++;
      }
      word = (word ?? '') + text; i = j + 1; continue;
    }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') { i = substitution(i + 2, ')'); word = (word ?? '') + '$(…)'; continue; }
    if (c === '`') { i = substitution(i + 1, '`'); word = (word ?? '') + '`…`'; continue; }
    if (c === '#' && word === null) { const nl = s.indexOf('\n', i); i = nl === -1 ? s.length : nl; continue; }
    if (c === '\n') { endCmd(false); i = readBodies(i + 1); continue; }
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    // A brace is a group only as a word of its own (`{ a; }`); `{}` and `${x}` are word text.
    if (c === ';' || c === '(' || c === ')' || ((c === '{' || c === '}') && word === null && /^[\s;)]?$/.test(s[i + 1] ?? ''))) { endCmd(false); i++; continue; }
    if (c === '&') {
      if (s[i + 1] === '&') { endCmd(false); i += 2; continue; }
      if (s[i + 1] === '>') { endWord(); redirect = true; i += s[i + 2] === '>' ? 3 : 2; continue; }
      endCmd(false); i++; continue;
    }
    if (c === '|') {
      if (s[i + 1] === '|') { endCmd(false); i += 2; continue; }
      endCmd(true); i += s[i + 1] === '&' ? 2 : 1; continue;
    }
    if (c === '<' || c === '>') {
      // A file descriptor number glued to the operator (2>&1, 2>file) is not an argument.
      if (word !== null && /^\d+$/.test(word)) word = null; else endWord();
      if (s.startsWith('<<<', i)) { redirect = true; i += 3; continue; }
      if (s.startsWith('<<', i)) {
        let j = i + 2;
        const strip = s[j] === '-';
        if (strip) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        const m = /^(['"]?)([^\s'"<>;&|()]+)\1/.exec(s.slice(j));
        if (!m) throw new Unparseable('heredoc without a delimiter');
        pending.push({ delim: m[2], strip, cmd: cur });
        i = j + m[0].length; continue;
      }
      let j = i + 1;
      if (s[j] === '&') {
        j++;
        if (/[\d-]/.test(s[j] ?? '')) { while (/[\d-]/.test(s[j] ?? '')) j++; i = j; continue; }
      } else if (s[j] === '>' || s[j] === '|') j++;
      redirect = true; word = null; i = j;
      while (s[i] === ' ' || s[i] === '\t') i++;
      word = ''; continue;
    }
    word = (word ?? '') + c; i++;
  }
  endCmd(false);
  if (pending.length) throw new Unparseable('unterminated heredoc');
  return cmds;
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const base = w => w.slice(w.lastIndexOf('/') + 1);

/** The words of the program a simple command runs: assignments and wrappers (env, command, sudo, xargs…) peeled. */
export function program(words) {
  const w = [...words];
  for (let guard = 0; guard < 8 && w.length; guard++) {
    while (w.length && ASSIGN.test(w[0])) w.shift();
    const head = base(w[0] ?? '');
    if (head === 'env') {
      w.shift();
      while (w.length && (w[0].startsWith('-') || ASSIGN.test(w[0]))) {
        const o = w.shift();
        if (['-u', '--unset', '-C', '--chdir'].includes(o)) w.shift();
        if (o === '-S' || o === '--split-string') w.unshift(...String(w.shift() ?? '').split(/\s+/).filter(Boolean));
      }
    } else if (['command', 'nohup', 'time', 'exec', 'builtin', 'nice'].includes(head)) {
      w.shift();
      while (w.length && /^-[a-z]+$/.test(w[0])) w.shift();
    } else if (head === 'sudo' || head === 'doas') {
      w.shift();
      while (w.length && w[0].startsWith('-')) { const o = w.shift(); if (['-u', '-g', '-C', '-h', '-p', '-U'].includes(o)) w.shift(); }
    } else if (head === 'xargs') {
      w.shift();
      while (w.length && w[0].startsWith('-')) { const o = w.shift(); if (/^-[IdEJLnPRsS]$|^--(delimiter|eof|max-args|max-lines|max-procs|replace|arg-file|max-chars|process-slot-var)$/.test(o)) w.shift(); }
    } else break;
  }
  if (w.length) w[0] = base(w[0]);
  return w;
}

/** The positional words of an argument list, skipping the values of the options named. */
function positionals(args, valueOpts) {
  const out = [];
  for (let j = 0; j < args.length; j++) {
    if (valueOpts.has(args[j])) { j++; continue; }
    if (args[j] === '--') { out.push(...args.slice(j + 1)); break; }
    if (!args[j].startsWith('-')) out.push(args[j]);
  }
  return out;
}

// ── what each program does ──

const TAG_READ = /^(-l|--list|-v|--verify|-d|--delete|--contains|--no-contains|--points-at|--merged|--no-merged)(=|$)|^-n\d*$|^-[lvd]+n?\d*$/;
const TAG_VALUES = new Set(['-m', '--message', '-F', '--file', '-u', '--local-user', '--cleanup', '--format', '--sort', '--color', '--column', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged']);
const PUSH_VALUES = new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec']);

function gitAction(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(args[i]) ? 2 : 1;
  }
  const sub = args[i], rest = args.slice(i + 1);
  if (sub === 'tag') {
    if (rest.some(a => TAG_READ.test(a))) return null;
    const names = positionals(rest, TAG_VALUES);
    return names.length ? { action: 'git tag', args: names.join(' ') } : null;
  }
  if (sub === 'push') {
    if (rest.some(a => /^(--tags|--follow-tags|--mirror)$/.test(a))) return { action: 'git push (tags)', args: rest.join(' ') };
    const refspecs = positionals(rest, PUSH_VALUES).slice(1);
    if (refspecs[0] === 'tag' && refspecs[1]) return { action: 'git push (tag)', args: refspecs.slice(1).join(' ') };
    const tagged = refspecs.filter(r => {
      const [src, dst = src] = r.replace(/^\+/, '').split(':');
      return src.startsWith('refs/tags/') || dst.startsWith('refs/tags/') || VERSION_NAME.test(dst);
    });
    return tagged.length ? { action: 'git push (tag)', args: tagged.join(' ') } : null;
  }
  return null;
}

const NPM_GLOBAL_VALUES = new Set(['--prefix', '-C', '--dir', '--workspace', '-w', '--filter', '--registry', '--userconfig', '--cache', '--cwd']);

function npmLike(tool, args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += NPM_GLOBAL_VALUES.has(args[i]) ? 2 : 1;
  let sub = args[i];
  let rest = args.slice(i + 1);
  if (tool === 'yarn' && sub === 'npm') { sub = rest[0]; rest = rest.slice(1); }
  const named = positionals(rest, NPM_GLOBAL_VALUES);
  const say = action => ({ action, args: rest.join(' ') });
  if (sub === 'publish') return rest.includes('--dry-run') ? null : say(`${tool} publish`);
  if (tool === 'bun') return null;
  if (sub === 'version' && (named.length || (tool === 'yarn' && rest.some(a => /^--(new-version|major|minor|patch|premajor|preminor|prepatch|prerelease)\b/.test(a))))) return say(`${tool} version`);
  if ((sub === 'dist-tag' || sub === 'dist-tags') && /^(add|rm|set)$/.test(named[0] ?? '')) return say(`${tool} dist-tag ${named[0]}`);
  if (sub === 'unpublish' || sub === 'deprecate' || sub === 'undeprecate') return say(`${tool} ${sub}`);
  if ((sub === 'run' || sub === 'run-script') && /^(release|publish)([:-]|$)/.test(named[0] ?? '')) return say(`${tool} run ${named[0]}`);
  return null;
}

const API_VALUES = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview', '--hostname']);

/** `gh api`: the endpoint, the method it really uses (a field without -X makes it a POST), the fields. */
export function ghApiCall(args) {
  let method, endpoint, hasBody = false;
  const fields = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '-X' || a === '--method') { method = args[++j]; continue; }
    if (/^-X./.test(a)) { method = a.slice(2); continue; }
    if (a.startsWith('--method=')) { method = a.slice(9); continue; }
    if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') { fields.push(args[++j] ?? ''); hasBody = true; continue; }
    if (/^-[fF]./.test(a)) { fields.push(a.slice(2)); hasBody = true; continue; }
    if (/^--(raw-)?field=/.test(a)) { fields.push(a.slice(a.indexOf('=') + 1)); hasBody = true; continue; }
    if (a === '--input') { j++; hasBody = true; continue; }
    if (a.startsWith('--input=')) { hasBody = true; continue; }
    if (API_VALUES.has(a)) { j++; continue; }
    if (a.startsWith('-')) continue;
    endpoint ??= a;
  }
  return { method: String(method ?? (hasBody ? 'POST' : 'GET')).toUpperCase(), endpoint: endpoint ?? '', fields, hasBody };
}

const REPO = '^repos/[^/]+/[^/]+/';
const WORKFLOW_VALUES = new Set(['-f', '--raw-field', '-F', '--field', '-R', '--repo', '-r', '--ref', '--json']);

function ghAction(args) {
  const [group, sub] = args;
  if (group === 'release' && /^(create|edit|upload|delete|delete-asset)$/.test(sub ?? '')) return { action: `gh release ${sub}`, args: args.slice(2).join(' ') };
  if (group === 'workflow' && sub === 'run') {
    const name = positionals(args.slice(2), WORKFLOW_VALUES)[0];
    return name === undefined || WORKFLOW_RELEASE.test(name) ? { action: 'gh workflow run (release)', args: args.slice(2).join(' ') } : null;
  }
  if (group !== 'api') return null;
  const { method, endpoint, fields, hasBody } = ghApiCall(args.slice(1));
  const path = endpoint.replace(/^https?:\/\/[^/]+\//, '').replace(/^\//, '').replace(/\?.*$/, '');
  const say = (detail = fields.join(' ')) => ({ action: `gh api ${method} ${path}`, args: detail });
  if (path === 'graphql') {
    const q = fields.join('\n');
    return /\bmutation\b/.test(q) && /\b(createRef|updateRefs?|deleteRef|createRelease|updateRelease|deleteRelease)\b/.test(q) ? { action: 'gh api graphql (ref mutation)', args: q } : null;
  }
  if (method === 'GET' || method === 'HEAD') return null;
  if (new RegExp(`${REPO}releases(/|$)`).test(path)) return say();
  if (new RegExp(`${REPO}git/tags/?$`).test(path)) return say();
  if (new RegExp(`${REPO}git/refs/tags(/|$)`).test(path)) return say(path.replace(/^.*\/git\/refs\/tags\/?/, ''));
  if (new RegExp(`${REPO}git/refs/?$`).test(path)) {
    const ref = fields.find(f => /^ref=/.test(f));
    // A ref write whose name is not on the line (a body from --input) may be a tag: ask.
    if (ref ? /^ref=refs\/tags\//.test(ref) : hasBody) return say(ref ? ref.slice(4) : '');
    return null;
  }
  if (new RegExp(`${REPO}actions/workflows/[^/]+/dispatches/?$`).test(path) && WORKFLOW_RELEASE.test(path)) return say();
  return null;
}

/** The release action a simple command runs, or null; `inner` receives the command strings it hands a nested shell. */
function actionOf(words, inner) {
  const [cmd, ...args] = program(words);
  if (cmd === undefined) return null;
  if (SHELLS.has(cmd)) {
    const ci = args.findIndex(a => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (ci >= 0 && args[ci + 1] !== undefined) inner.push(args[ci + 1]);
    return null;
  }
  if (cmd === 'eval') { inner.push(args.join(' ')); return null; }
  if (cmd === 'git') return gitAction(args);
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') return npmLike(cmd, args);
  if (cmd === 'gh') return ghAction(args);
  return null;
}

/** A shell that reads its script from stdin: `bash`, `sh -s`, `bash -` (no -c, no script file). */
function readsStdin(words) {
  const [cmd, ...args] = program(words);
  if (!SHELLS.has(cmd ?? '')) return false;
  if (args.some(a => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))) return false;
  return args.every(a => a.startsWith('-')) || args.includes('-s') || args.includes('-');
}

// The pre-parser patterns, for a line the parser cannot split: erring toward asking.
function fallbackActions(command) {
  const found = [];
  for (const seg of String(command).split(/&&|\|\||;|\||\n/)) {
    const s = seg.trim();
    let m;
    if ((m = s.match(/\bgit\s+tag\s+(?!-l\b|--list\b|-d\b|--delete\b|-v\b|--verify\b|-n)(\S.*)$/))) found.push({ action: 'git tag', args: m[1] });
    else if ((m = s.match(/\bgit\s+push\b(.*)$/)) && (/--tags\b|--follow-tags\b|refs\/tags\//.test(m[1]) || versionsIn(m[1]).length)) found.push({ action: 'git push (tag)', args: m[1] });
    else if ((m = s.match(/\b(npm|pnpm|yarn|bun)\s+(publish|version\s+\S|dist-tags?\s+(add|rm|set)|unpublish|deprecate)(.*)$/))) found.push({ action: `${m[1]} ${m[2].split(/\s/)[0]}`, args: m[0] });
    else if ((m = s.match(/\bgh\s+release\s+(create|edit|upload|delete)\b(.*)$/))) found.push({ action: `gh release ${m[1]}`, args: m[2] });
    else if ((m = s.match(/\bgh\s+workflow\s+run\b(.*)$/)) && WORKFLOW_RELEASE.test(m[1])) found.push({ action: 'gh workflow run (release)', args: m[1] });
    else if ((m = s.match(/\bgh\s+api\b(.*)$/)) && /releases|git\/(refs|tags)/.test(m[1]) && !/(-X|--method)[\s=]*GET\b/i.test(m[1]) &&
      /(-X|--method)[\s=]*(POST|PATCH|PUT|DELETE)\b|\s-[fF]|--(raw-)?field\b|--input\b/i.test(m[1])) found.push({ action: 'gh api (write)', args: m[1] });
  }
  return found;
}

/** The release actions a shell command runs, each { action, args }. */
export function releaseActions(command, depth = 0) {
  const nested = [];
  let cmds;
  try {
    cmds = parse(command, nested);
  } catch (e) {
    if (e instanceof Unparseable) return fallbackActions(command);
    throw e;
  }
  const found = [];
  const inner = [...nested];
  for (const c of cmds) {
    const a = actionOf(c.words, inner);
    if (a) found.push(a);
    if (readsStdin(c.words)) {
      inner.push(...c.heredocs);
      const from = c.pipedFrom;
      if (from) {
        inner.push(...from.heredocs);
        const [p, ...rest] = program(from.words);
        if (p === 'echo' || p === 'printf') inner.push(rest.filter(x => !/^-[neE]+$/.test(x)).join(' ').replace(/\\n/g, '\n'));
      }
    }
  }
  if (depth < 4) for (const s of inner) found.push(...releaseActions(s, depth + 1));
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

const VERSION_FIELD = /"version"\s*:\s*"(\d+)\.(\d+)\.(\d+)/g;
const fieldVersions = t => [...String(t ?? '').matchAll(VERSION_FIELD)].map(m => ({ text: `${m[1]}.${m[2]}.${m[3]}`, patch: Number(m[3]) }));

function fileVersions(file) {
  try { return existsSync(file) ? fieldVersions(readFileSync(file, 'utf8')).map(v => v.text) : []; } catch { return []; }
}

export function decide(payload, dir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd()) {
  const tool = payload?.tool_name;
  const input = payload?.tool_input ?? {};
  const rule1 = v => `Release rule: no patch number past ${MAX_PATCH} (${v}). After x.y.${MAX_PATCH} the next release is x.(y+1).0.`;

  if (tool === 'Bash') {
    const actions = releaseActions(input.command ?? '');
    if (!actions.length) return null;
    for (const a of actions) {
      const bad = versionsIn(a.args).find(v => v.patch > MAX_PATCH);
      if (bad) return { decision: 'deny', reason: rule1(bad.text) };
      if (/ version$/.test(a.action)) {
        const next = bumpBreaksRule(a.args, dir);
        if (next) return { decision: 'deny', reason: rule1(`${a.action} ${a.args.trim()} would make ${next}`) };
      }
    }
    return {
      decision: 'ask',
      reason: `Release action (${[...new Set(actions.map(a => a.action))].join(', ')}): no release without the user's explicit approval. Approve only if the user asked for this release.`,
    };
  }

  if (['Edit', 'Write', 'MultiEdit'].includes(tool)) {
    const file = String(input.file_path ?? '');
    if (!/(^|[\\/])(package\.json|plugin\.json)$/.test(file) || /node_modules[\\/]/.test(file)) return null;
    // Only a version the change introduces counts: an edit that keeps the current version line is no release.
    const pairs = tool === 'Write'
      ? [{ had: fileVersions(file), after: input.content }]
      : [{ before: input.old_string, after: input.new_string }, ...(input.edits ?? []).map(e => ({ before: e.old_string, after: e.new_string }))];
    for (const { had, before, after } of pairs) {
      const kept = new Set(had ?? fieldVersions(before).map(v => v.text));
      const bad = fieldVersions(after).find(v => v.patch > MAX_PATCH && !kept.has(v.text));
      if (bad) return { decision: 'deny', reason: rule1(`${bad.text} in ${file}`) };
    }
  }
  return null;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let d = null;
  try { d = decide(JSON.parse(readFileSync(0, 'utf8') || '{}')); } catch { d = null; }
  if (d) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason },
    }));
  }
  process.exit(0);
}
