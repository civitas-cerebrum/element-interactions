#!/usr/bin/env node
// release-guard.mjs — a contributor-only Claude Code PreToolUse hook. It is registered in this
// repository's .claude/settings.json and is never part of the published package. Two release rules:
//
//   1. No patch number past 9. After x.y.9 the next release is x.(y+1).0, never x.y.10. A command or a
//      package.json / plugin.json change that breaks it is DENIED.
//   2. No release without the user's explicit approval. Tags, version bumps, package publishes, GitHub
//      releases and publish workflows are sent to the user as an ASK, whatever the permission mode.
//
// How a command is judged, in this order:
//
//   a. The floor. Plain patterns (`floorActions`) find release words anywhere on the line. They run on the
//      line with only the text blanked that is proven harmless (`harmlessSpans`): comments, the arguments
//      of echo, printf, grep, rg, git log/show/diff/grep and gh search, commit messages, PR and issue
//      titles and bodies, heredocs that are only printed or saved. Text is harmless only while its output
//      goes nowhere it could run: not into an unknown program, a variable, or a file on a line that also
//      runs something unknown. Whatever is not proven stays visible, so an unknown wrapper, a keyword, a
//      deep nesting or a line that cannot be split asks.
//   b. The catches. `wordActions` reads the words and finds what the patterns miss: option values, quoted
//      or continued words, `gh api` writes, xargs, and a variable where the tag, ref or workflow belongs.
//
// The guard protects against an agent that releases without thinking, not against one that hides it on purpose.
// Known limits, accepted for that reason:
//   - Release text saved to a file that a later command, a hook manager or `rg --pre` runs; text built from pieces.
//   - A script, make target or tool that releases under a name that does not say so. In a saved text or a text for
//     another program also one whose name does (`make release`, `scripts/publish.sh`, `npx np`), and a release call
//     in separate arguments (`['npm', 'publish']` in python or node).
//   - A branch variable set after `&&` in a line whose first part fails, when the environment already holds a tag
//     under that name.
//   - A variable command with an option between its words that this file does not know (`$X --new y publish`).
//   - A tag pushed by a name that looks like a branch (`git push origin release-tag`), and `gh run rerun` of a
//     failed publish run: the line does not say what it repeats.
//   - Asks: a release call spelled out in a text for another program (a script, a test table, JSON), which could run it.
//   - Passes: a variable tag, ref or script name in a line that cannot be split, or in a text no shell is seen to run.
//   - A branch variable set in an earlier command asks (`git push origin "$BRANCH"`): push HEAD or
//     "refs/heads/$BRANCH" instead. So does `npm run "$S"` with an unknown name. So do a mention of release words inside `case`, `find -exec`, `node -e` and
//     `python -c`, or beside exec, eval, alias or a function.
//   - Only a session started in this repository's root folder has the guard. One started elsewhere or in a
//     subfolder does nothing here, on purpose: a setting of one repository must not run a file of another. A
//     user-wide gate, where the maintainer has one, covers those. Commands that a session here runs in another
//     repository are judged too.
//
// Self-contained (Node built-ins only), copied between repositories unchanged.
// Reads the hook payload on stdin; prints a PreToolUse decision or nothing (no opinion). Never throws.

import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_PATCH = 9;
const MAX_DEPTH = 6;
// A longer line is not split: only the patterns read it.
const MAX_READ = 64 * 1024;
const VERSION = /(?:(?<![\w.@/-])|(?<=\btags\/))v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?![\w.])/g;

export function versionsIn(text) {
  return [...String(text).matchAll(VERSION)].map(m => ({ text: m[0], patch: Number(m[3]) }));
}

// ── a. the floor: release words anywhere in the text ──

export function floorActions(text) {
  const found = [];
  for (const seg of String(text).split(/&&|\|\||;|\||\n/)) {
    const s = seg.trim();
    let m;
    if ((m = s.match(/\bgit\s+tag\b(.*)$/))) {
      const rest = m[1].trim();
      const listing = rest === '' || /^(-l|--list|-n\d*|--contains|--points-at|--merged|--no-merged|--sort|--format|-v|--verify|-d|--delete)\b/.test(rest);
      if (!listing) found.push({ action: 'git tag', args: rest });
    } else if ((m = s.match(/\bgit\s+push\b(.*)$/))) {
      if (/--tags\b|--follow-tags\b|refs\/tags\//.test(m[1]) || versionsIn(m[1]).length) found.push({ action: 'git push (tag)', args: m[1] });
    } else if ((m = s.match(/\bnpm\s+version\b(.*)$/))) {
      const rest = m[1].trim();
      if (rest && !/^--?(json|help)\b/.test(rest)) found.push({ action: 'npm version', args: rest, bump: rest.split(/\s/)[0] });
    } else if ((m = s.match(/\bnpm\s+publish\b(.*)$/))) {
      if (!/--dry-run\b/.test(m[1])) found.push({ action: 'npm publish', args: m[1] });
    } else if ((m = s.match(/\bgh\s+release\s+(create|edit|upload|delete)\b(.*)$/))) {
      found.push({ action: `gh release ${m[1]}`, args: m[2] });
    } else if ((m = s.match(/\bgh\s+workflow\s+run\b(.*)$/)) && /publish|release/i.test(m[1])) {
      found.push({ action: 'gh workflow run (release)', args: m[1] });
    }
  }
  return found;
}

// ── the shell reader: simple commands, their words, redirections and heredocs, with offsets ──

/** The line has a form this reader does not follow. The caller then blanks nothing. */
class Unreadable extends Error {}

const CLOSERS = new Set(['fi', 'done', 'esac', '}']);
const LEADS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time', 'command']);
const UNREADABLE_WORDS = new Set(['case', 'function', 'coproc', 'alias', 'select', 'enable']);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/**
 * A line as { cmds, comments }. A command is { words, redirs, heredocs, here, next }: `next` is the command
 * its output is piped into. A word is { text, start, end, dyn, quoted, holes }: `dyn` when the shell would
 * expand it, `holes` its substitutions, each { start, end, line } (no `line`: not followed).
 */
export function read(s) {
  let i = 0;
  let depth = 0;
  const comments = [];
  const fail = why => { throw new Unreadable(why); };

  const backtickEnd = from => {
    let k = from;
    while (k < s.length && s[k] !== '`') k += s[k] === '\\' ? 2 : 1;
    return k < s.length ? k + 1 : fail('open backtick');
  };
  const balancedEnd = (from, open, close) => {
    let d = 0;
    for (let k = from; k < s.length; k++) {
      // A quote in here could hold the closing character, and everything after it would be read wrong.
      if (/['"\\]/.test(s[k])) fail('quote in an expansion');
      if (s[k] === open) d++;
      else if (s[k] === close && --d === 0) return k + 1;
    }
    return fail(`open ${open}`);
  };
  /** The expansion at i, added to the word (or heredoc) `w`; moves i past it. False when `$` is literal. */
  const expansion = w => {
    const start = i;
    let line;
    if (s[i] === '`') i = backtickEnd(i + 1);
    else if (s.startsWith('$((', i)) i = balancedEnd(i + 1, '(', ')');
    else if (s.startsWith('$(', i)) { i += 2; line = list(true); }
    else if (s.startsWith('${', i)) i = balancedEnd(i + 1, '{', '}');
    else if (/[A-Za-z0-9_@*#?!$-]/.test(s[i + 1] ?? '')) { w.dyn = true; w.text += '$'; i++; return true; }
    else return false;
    w.dyn = true;
    w.text += '$_';
    w.holes.push({ start, end: i, line });
    return true;
  };
  const heredocBody = h => {
    h.start = i;
    for (;;) {
      if (i >= s.length) fail('open heredoc');
      const nl = s.indexOf('\n', i);
      const end = nl === -1 ? s.length : nl;
      let text = s.slice(i, end);
      const lineStart = i;
      if (h.strip) text = text.replace(/^\t+/, '');
      if (text === h.delim) { h.end = lineStart; i = end; break; }
      // `EO\⏎F` is the delimiter to the shell: not followed.
      if (!h.quoted && text.endsWith('\\')) fail('continued heredoc line');
      i = end + 1;
    }
    const after = i;
    h.text = s.slice(h.start, h.end);
    if (!h.quoted) {
      for (i = h.start; i < h.end;) {
        if (s[i] === '\\') i += 2;
        else if ((s[i] === '$' || s[i] === '`') && expansion(h)) { if (i > h.end) fail('expansion past the heredoc'); }
        else i++;
      }
    }
    i = after;
  };

  /** Commands up to the end of the text, or to the `)` that closes a substitution or subshell. */
  function list(closed) {
    if (++depth > 40) fail('too deep');
    let separator = '';
    let groupEnded = false;
    const cmds = [];
    const pending = [];
    let cur = null, word = null, redir = null, pipeFrom = null;
    const cmd = () => {
      if (!cur) {
        cur = { words: [], redirs: [], heredocs: [], here: [], next: null, before: separator, after: '', sub: closed };
        if (pipeFrom) { pipeFrom.next = cur; pipeFrom = null; }
      }
      return cur;
    };
    const begin = () => (word ??= { text: '', start: i, end: i, dyn: false, quoted: false, holes: [], bare: '' });
    const endWord = () => {
      if (!word) return;
      word.end = i;
      if (/\{[^}]*,/.test(word.bare) || (/[*?[]/.test(word.bare) && !/^\[\[?$/.test(word.bare))) word.dyn = true;
      if (redir) {
        if (redir.op === '<<<') cmd().here.push(word);
        else cmd().redirs.push({ ...redir, word });
        redir = null;
      } else cmd().words.push(word);
      word = null;
    };
    const endCmd = (piped, by = '') => {
      endWord();
      if (redir) fail('redirection without a target');
      if (cur) {
        const first = cur.words[0];
        const bare = first && !first.quoted ? first.text : '';
        if (UNREADABLE_WORDS.has(bare)) fail(bare);
        // The output of a whole group: not followed.
        if (CLOSERS.has(bare) && (piped || cur.next || cur.words.length > 1 || cur.redirs.length || cur.here.length || cur.heredocs.length)) fail('group output');
        if (cur.words.some(w => /^PATH=/.test(w.text)) || (bare === 'exec' && cur.words.length === 1)) fail('changed environment');
        cmds.push(cur);
        if (piped) pipeFrom = cur;
        cur.after = by;
      } else if (piped) fail('pipe without a command');
      // A newline after `&&` does not end the chain.
      if (cur || groupEnded) separator = by;
      groupEnded = false;
      cur = null;
    };
    for (;;) {
      if (i >= s.length) {
        if (closed) fail('open (');
        endCmd(false);
        if (pending.length) fail('open heredoc');
        if (pipeFrom) fail('open pipe');
        depth--;
        return { cmds, comments };
      }
      const c = s[i];
      if (c === '\\') {
        if (s[i + 1] === '\n') { i += 2; continue; }
        const w = begin(); w.quoted = true; w.text += s[i + 1] ?? ''; i += 2;
      } else if (c === "'" || (c === '$' && s[i + 1] === "'")) {
        const w = begin(); w.quoted = true;
        if (c === '$') {
          let k = i + 2;
          while (k < s.length && s[k] !== "'") k += s[k] === '\\' ? 2 : 1;
          if (k >= s.length) fail('open quote');
          const body = s.slice(i + 2, k);
          if (/\\[^'"\\nt]/.test(body)) w.dyn = true;
          w.text += body.replace(/\\(.)/g, (_, x) => (x === 'n' ? '\n' : x === 't' ? '\t' : x));
          i = k + 1;
        } else {
          const k = s.indexOf("'", i + 1);
          if (k === -1) fail('open quote');
          w.text += s.slice(i + 1, k); i = k + 1;
        }
      } else if (c === '"' || (c === '$' && s[i + 1] === '"')) {
        const w = begin(); w.quoted = true;
        i += c === '$' ? 2 : 1;
        for (;;) {
          if (i >= s.length) fail('open quote');
          const d = s[i];
          if (d === '"') { i++; break; }
          if (d === '\\') {
            const n = s[i + 1] ?? '';
            if (n !== '\n') w.text += /["\\$`]/.test(n) ? n : `\\${n}`;
            i += 2;
          } else if (!((d === '$' || d === '`') && expansion(w))) { w.text += d; i++; }
        }
      } else if (c === '`' || c === '$') {
        const w = begin();
        if (!expansion(w)) { w.text += c; i++; }
      } else if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; }
      else if (c === '#' && !word) {
        const nl = s.indexOf('\n', i);
        const end = nl === -1 ? s.length : nl;
        comments.push({ start: i, end }); i = end;
      } else if (c === '\n') {
        endWord();
        if (cur || groupEnded) endCmd(false, '\n');
        i++;
        while (pending.length) { heredocBody(pending.shift()); if (s[i] === '\n') i++; }
      } else if (c === ';') { endCmd(false, ';'); i++; }
      else if (c === '&' && s[i + 1] !== '>') { const and = s[i + 1] === '&'; endCmd(false, and ? '&&' : '&'); i += and ? 2 : 1; }
      else if (c === '|') {
        const or = s[i + 1] === '|';
        endCmd(!or, or ? '||' : '|'); i += or || s[i + 1] === '&' ? 2 : 1;
      } else if (c === '(') {
        if (word || cur || pipeFrom) fail('( in a command');
        i++;
        cmds.push(...list(true).cmds);
        groupEnded = true;
        if (/^[ \t]*(\|(?!\|)|\d*[<>]|&>)/.test(s.slice(i, i + 80))) fail('group output');
      } else if (c === ')') {
        if (!closed) fail('stray )');
        endCmd(false);
        if (pending.length || pipeFrom) fail('open command at )');
        i++; depth--;
        return { cmds, comments };
      } else if (c === '<' || c === '>' || c === '&') {
        if (s[i + 1] === '(') fail('process substitution');
        let fd = '';
        if (word && !word.quoted && /^\d+$/.test(word.text)) { fd = word.text; word = null; } else endWord();
        const op = ['<<<', '<<-', '&>>', '<<', '&>', '>>', '>|', '>&', '<&', '<>', '<', '>'].find(o => s.startsWith(o, i));
        i += op.length;
        if (op === '<<' || op === '<<-') {
          const m = /^[ \t]*(?:'([^'\n]+)'|"([^"\n$`\\]+)"|\\?([\w.-]+))(?=[\s;&|<>)]|$)/.exec(s.slice(i, i + 200));
          if (!m) fail('heredoc delimiter');
          const h = { delim: m[1] ?? m[2] ?? m[3], quoted: m[1] !== undefined || m[2] !== undefined || m[0].includes('\\'), strip: op === '<<-', text: '', holes: [], dyn: false };
          i += m[0].length;
          cmd().heredocs.push(h); pending.push(h);
        } else redir = { op, fd };
      } else { const w = begin(); w.text += c; w.bare += c; i++; }
    }
  }
  return list(false);
}

// ── what is proven harmless ──

const SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg']);
// Programs that only read their input and print: text piped into them stays text.
const FILTERS = new Set([...SEARCH, 'cat', 'head', 'tail', 'wc', 'cut', 'tr', 'jq', 'sort', 'uniq', 'nl', 'column', 'sed', 'awk', 'tee']);
// Programs that run no file: beside them, a saved text is not run.
const INERT = new Set([...FILTERS, 'echo', 'printf', 'ls', 'cd', 'mkdir', 'touch', 'rm', 'true', 'false', ':', 'test', '[', 'pwd', 'date', 'diff', 'sleep', 'for', ...CLOSERS]);
const INERT_GIT = new Set(['add', 'commit', 'status', 'diff', 'log', 'show', 'push', 'pull', 'fetch', 'checkout', 'switch', 'branch', 'rev-parse', 'stash', 'merge', 'tag', 'symbolic-ref', 'describe', 'ls-files', 'ls-remote', 'for-each-ref']);
const INERT_GH = new Set(['pr', 'issue', 'api', 'run', 'release', 'repo', 'search', 'workflow']);
const RUNS_A_PROGRAM = /^--(upload-pack|receive-pack|exec|ext|op|pre|hostname-bin|compress-program)/;
// Files that git, GitHub or the next shell runs: hooks, workflows, dotfiles, anything in a dot directory of the home
// but a session's own folder, where agents keep PR texts and commit messages.
const RUN_BY_OTHERS = /(^|\/)(\.git|\.github|\.husky|\.?git-?hooks|hooks)(\/|$)|(^|\/)\.[^/.][^/]*$|^(~|\/(Users|home)\/[^/]+|\/root)\/\.(?!claude\/(jobs|projects)\/)/;
// With one of these visible on the line, a harmless text can be run after all, or a program is not what its name says.
const GIVE_UP = /\$_\b|\$\{_\b|\b(alias|exec|eval)\b|\bfunctions?\s*[\w[]|[\w-]\s*\(\)/;

/** The words of a command after its keywords and assignments. */
function body(cmd) {
  let k = 0;
  while (k < cmd.words.length && ((!cmd.words[k].quoted && LEADS.has(cmd.words[k].text)) || ASSIGN.test(cmd.words[k].text))) k++;
  return cmd.words.slice(k);
}
const programOf = words => (words[0] && !words[0].dyn ? words[0].text.replace(/^\/(usr\/)?bin\//, '') : '');
const hasAssignment = cmd => cmd.words.length > body(cmd).length && cmd.words.some(w => ASSIGN.test(w.text)) && ASSIGN.test(cmd.words[cmd.words.length - body(cmd).length - 1].text);

/** Whether a sed or awk call only selects or rewrites lines: no file written, nothing run. */
function onlyPrints(name, args) {
  if (args.some(w => w.dyn)) return false;
  const [script, ...rest] = positionals(args, new Set(name === 'awk' ? ['-F'] : []));
  if (!script || rest.some(w => w.text.startsWith('-'))) return false;
  if (name === 'awk') return !args.some(w => /^-[^F]/.test(w.text)) && !/[|>]|system|getline/.test(script.text);
  return args.every(w => !w.text.startsWith('-') || /^-[nEru]+$/.test(w.text)) && /^((\d+|\$|\/[^/]*\/)(,(\d+|\$|\/[^/]*\/))?)?([pdq]|s\/[^/]*\/[^/]*\/[gp\d]*)$/.test(script.text);
}

/** `git [-C dir] [--no-pager] <sub>`; undefined with any other global option. */
function plainGit(words) {
  let k = 1;
  while (words[k]?.text.startsWith('-')) {
    if (words[k].text === '-C') k += 2;
    else if (words[k].text === '--no-pager' || words[k].text === '-P') k++;
    else return undefined;
  }
  return words[k] && !words[k].dyn ? { sub: words[k].text, args: words.slice(k + 1) } : undefined;
}

/** `gh [-R repo] <group> [-R repo] <sub>` and the other words. */
function ghCall(words) {
  const names = [];
  let k = 1;
  for (; k < words.length && names.length < 2; k++) {
    const t = words[k].text;
    if (t === '-R' || t === '--repo') k++;
    else if (!t.startsWith('-')) { names.push(words[k]); if (t === 'api') { k++; break; } }
  }
  return { group: names[0], sub: names[1], args: words.slice(k) };
}

function allCommands(line, out = []) {
  for (const c of line.cmds) {
    out.push(c);
    for (const w of [...c.words, ...c.here, ...c.redirs.map(r => r.word), ...c.heredocs]) for (const h of w.holes) if (h.line) allCommands(h.line, out);
  }
  return out;
}

function isInert(cmd) {
  const words = body(cmd);
  if (words.length === 0) return true;
  const name = programOf(words);
  if (name === 'cd' && words.some(w => w.dyn || RUN_BY_OTHERS.test(w.text) || /^(~|\/(Users|home)\/[^/]+)\/?$/.test(w.text))) return false;
  if (words.some(w => RUNS_A_PROGRAM.test(w.text)) || (/^(git|gh)$/.test(name) && hasAssignment(cmd))) return false;
  if (name === 'sed' || name === 'awk') return onlyPrints(name, words.slice(1));
  if (name === 'git') return INERT_GIT.has(plainGit(words)?.sub);
  if (name === 'gh') { const { group } = ghCall(words); return !!group && !group.dyn && INERT_GH.has(group.text); }
  return INERT.has(name);
}

/** The values of the options named (`-m x`, `-mx`, `-am x`, `--message x`, `--message=x`). */
function optionValues(args, long, short) {
  const out = [];
  const cluster = new RegExp(`^-[a-zA-Z]*[${short}]`);
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') break;
    if (long.includes(t)) { if (args[++k]) out.push(args[k]); }
    else if (long.some(l => t.startsWith(`${l}=`))) out.push(args[k]);
    else if (short && !t.startsWith('--') && cluster.test(t)) {
      if (t.length === cluster.exec(t)[0].length) { if (args[++k]) out.push(args[k]); } else out.push(args[k]);
    }
  }
  return out;
}
const readsStdin = (args, long, short) => optionValues(args, long, short).some(w => /^(-|-[a-zA-Z]*F-|--[a-z-]+=-)$/.test(w.text));

/** The words of a command that are only text, and whether its heredoc and here-string are; its output is judged apart. */
function textOf(cmd) {
  let words = body(cmd);
  // `xargs grep …` is a grep with more files.
  if (programOf(words) === 'xargs') {
    const k = words.findIndex((w, n) => n > 0 && !/^-(0|r|[nP]\d*)$/.test(w.text));
    if (SEARCH.has(words[k]?.text)) words = words.slice(k);
  }
  const name = programOf(words);
  const args = words.slice(1);
  const none = { words: [], stdin: false };
  if (name === 'echo') return { words: args, stdin: false };
  if (name === 'printf') return args[0]?.text.startsWith('-v') || args[0]?.dyn ? none : { words: args, stdin: false };
  if (SEARCH.has(name)) return args.some(w => /^--(pre|hostname-bin)/.test(w.text)) ? none : { words: args, stdin: true };
  if (name === 'sed' || name === 'awk') return onlyPrints(name, args) ? { words: args, stdin: true } : none;
  if (FILTERS.has(name)) return { words: [], stdin: true };
  if (/^(git|gh)$/.test(name) && hasAssignment(cmd)) return none;
  if (name === 'git') {
    const git = plainGit(words);
    if (!git) return none;
    if (['log', 'show', 'diff', 'grep', 'shortlog'].includes(git.sub))
      return git.args.some(w => /^--(ou|ext|op)|^-[a-zA-Z]*O/.test(w.text)) ? none : { words: git.args, stdin: false };
    if (['commit', 'merge', 'tag'].includes(git.sub)) {
      // An editor gets the message as a file.
      if (git.args.some(w => /^--edit$|^-[a-zA-Z]*e/.test(w.text))) return none;
      const message = optionValues(git.args, ['--message'], 'm');
      // A bare `git tag` lists; `git tag --help` prints.
      const lists = git.sub === 'tag' && (git.args.length === 0 || (git.args.length === 1 && git.args[0].text === '--help'));
      return { words: lists ? words : message, stdin: readsStdin(git.args, ['--file'], 'F') };
    }
    return none;
  }
  if (name === 'npm') return words.length === 3 && words[2].text === '--help' ? { words, stdin: false } : none;
  if (name === 'gh') {
    const { group, sub, args: rest } = ghCall(words);
    if (!group || group.dyn || sub?.dyn) return none;
    if (group.text === 'search') return { words: rest, stdin: false };
    if (group.text === 'release') return words.length === 4 && words[3].text === '--help' ? { words, stdin: false } : none;
    if (group.text === 'pr' || group.text === 'issue') {
      if (sub?.text === 'list') return { words: optionValues(rest, ['--search'], 'S'), stdin: false };
      if (!['create', 'edit', 'comment', 'review', 'merge', 'close'].includes(sub?.text)) return none;
      return { words: optionValues(rest, ['--body', '--title', '--subject', '--comment'], 'bt'), stdin: readsStdin(rest, ['--body-file'], 'F') };
    }
    if (group.text === 'api') {
      const { endpoint } = apiCall(rest);
      if (!endpoint || endpoint.dyn || !/^\/?repos\/[^/]+\/[^/]+\/(issues|pulls)(\/|$)/.test(endpoint.text)) return none;
      return { words: optionValues(rest, ['--field', '--raw-field'], 'fF').filter(w => /^(-[fF]|--(raw-)?field=)?(body|title)=/.test(w.text)), stdin: readsStdin(rest, ['--input'], '') };
    }
  }
  return none;
}

/**
 * The stretches of the line that are only text, as [start, end], and the word objects they cover.
 * `line` is the result of read().
 */
function harmlessSpans(line) {
  const spans = line.comments.map(c => [c.start, c.end]);
  const covered = new Set();
  const every = allCommands(line);
  const inert = every.every(isInert);
  const editor = every.some(c => c.words.some(w => /^\w*EDITOR=/.test(w.text)));
  const savedTo = w => !w.dyn && (/^\/dev\/(null|stdout|stderr)$/.test(w.text) || (inert && !/^\/dev\//.test(w.text) && !RUN_BY_OTHERS.test(w.text)));
  const savedOnly = r => {
    if (r.op === '<' || r.op === '<&') return true;
    return r.op !== '<>' && ((r.op === '>&' && /^([12]|-)$/.test(r.word.text)) || savedTo(r.word));
  };
  const isFilter = cmd => {
    const words = cmd.words;
    const name = programOf(words);
    if (!FILTERS.has(name)) return false;
    if (name === 'sed' || name === 'awk') return onlyPrints(name, words.slice(1));
    if (name === 'tee') return words.slice(1).every(w => w.text === '-a' || savedTo(w));
    if (name === 'uniq' || name === 'sort') return words.slice(1).every(w => /^-[a-zA-Z0-9,.]+$/.test(w.text) && !/o/.test(w.text));
    return !(SEARCH.has(name) && textOf(cmd).words.length === 0);
  };
  // grep -c, -l and -q print a count, file names or nothing, never what they look for.
  const printsNoText = cmd => { const words = body(cmd); return SEARCH.has(programOf(words)) && words.slice(1).some(w => /^-[rRnihwsvEFPHoaI]*[clq]/.test(w.text)); };
  const outputStaysText = (cmd, context) => printsNoText(cmd) || (cmd.redirs.every(savedOnly) && (cmd.next ? isFilter(cmd.next) && outputStaysText(cmd.next, context) : context));
  const cover = (item, isText, compared = false) => {
    let at = item.start;
    for (const h of item.holes) {
      if (isText) spans.push([at, h.start]);
      at = h.end;
      if (h.line) visit(h.line, isText || compared);
    }
    if (isText) { spans.push([at, item.end]); covered.add(item); }
  };
  const visit = (l, context) => {
    for (const cmd of l.cmds) {
      const safe = outputStaysText(cmd, context);
      const text = safe && !(editor && programOf(body(cmd)) === 'git') ? textOf(cmd) : { words: [], stdin: false };
      // `[ -n "$(grep …)" ]` compares the output and does not run it.
      const compares = /^(\[|test)$/.test(programOf(body(cmd)));
      const only = new Set(text.words);
      for (const w of cmd.words) cover(w, only.has(w), compares);
      for (const r of cmd.redirs) cover(r.word, false);
      for (const h of [...cmd.heredocs, ...cmd.here]) cover(h, text.stdin);
    }
  };
  visit(line, true);
  return { spans, covered };
}

function blank(s, spans) {
  let out = '';
  let at = 0;
  for (const [from, to] of spans.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0])) {
    if (from < at) continue;
    out += s.slice(at, from) + '_'.repeat(to - from);
    at = to;
  }
  return out + s.slice(at);
}

// ── b. the catches: what the words of a command run ──

const RELEASE_NAME = /publish|release|deploy/i;
const VERSION_TAG = /^v?\d+\.\d+(\.\d+)*([-+.][\w.+-]*)?$|^v\d+$|^[^/]*[-_]v?\d+\.\d+\.\d+([-+][\w.+-]*)?$|@v?\d+\.\d+/;
const joined = words => words.map(w => w.text).join(' ');

/** A script or file named for a release (`release`, `ci:publish`, `publish.sh`), not for a part of it (`release:notes`). */
function namesRelease(name) {
  const parts = name.toLowerCase().split(/[:_.\-/]/);
  return parts.some(p => /^(release|publish|deploy)$/.test(p)) && !parts.some(p => /^(notes|dry|dryrun|check|test|spec|preview|changelog|lint|guard|status|validate)$/.test(p));
}

function positionals(args, valueOpts) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') { out.push(...args.slice(k + 1)); break; }
    if (valueOpts.has(t)) k++;
    else if (!t.startsWith('-')) out.push(args[k]);
  }
  return out;
}
const flagsOf = (args, valueOpts) => args.filter((w, k) => w.text.startsWith('-') && !valueOpts.has(args[k - 1]?.text));

const GIT_VALUES = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const TAG_VALUES = new Set(['-m', '-am', '--message', '-F', '--file', '-u', '--local-user', '--cleanup', '--format', '--sort', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged', '--trailer']);
const TAG_READ = /^(-l|--list|-v|--verify|-d|--delete|--contains|--no-contains|--points-at|--merged|--no-merged)(=|$)|^-n\d*$|^-[lvd]+n?\d*$/;
const PUSH_VALUES = new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec']);
const CURRENT_BRANCH = /^\$\(\s*git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)\s*\)$/;

const PUSH_HINT = 'To push a branch without this question, name it HEAD or "refs/heads/$BRANCH".';

/**
 * Fills in the variables of the words of line.cmds[at] whose value the line itself proves: `B=fix/x; … "$B"`,
 * `B=$(git branch --show-current) && … "$B"`, or `git checkout -b "$B" && … "$B"`. Anything that could give the
 * variable another value leaves the word as it is, and a variable then asks.
 */
function variableFiller(line, visible, src) {
  const risky = /\b(eval|source|trap|alias|functions?|IFS)\b|[\w-]\s*\(\)|(^|[;&|\n])\s*\.\s/.test(visible) || allCommands(line).some(c => {
    const words = body(c);
    return words[0]?.dyn || (/^(read|printf|export|declare|typeset|local|readonly|mapfile|readarray|unset|let|getopts)$/.test(programOf(words)) &&
      (programOf(words) !== 'printf' || words[1]?.text.startsWith('-v')) && words.slice(1).some(w => w.dyn));
  });
  if (risky) return () => w => w;
  let open = 0;
  const top = line.cmds.map(c => {
    for (const w of c.words) {
      if (w.quoted || !(LEADS.has(w.text) || w.text === 'for')) break;
      if (/^(if|while|until|for|\{)$/.test(w.text)) open++;
    }
    const isTop = open === 0 && !c.sub;
    if (c.words[0] && !c.words[0].quoted && CLOSERS.has(c.words[0].text)) open--;
    return isTop;
  });
  const chained = (from, to) => { for (let k = from + 1; k <= to; k++) if (!top[k] || line.cmds[k].before !== '&&') return false; return true; };
  /** Where the name stands on the line as a word or an assignment, so other than as $NAME or ${NAME}. */
  const named = name => (new RegExp(`\\$\\{${name}:?=`).test(visible) ? undefined : [...visible.matchAll(new RegExp(`(?<=^|[\\s;&|("'])${name}(?=$|[\\s;&|)"']|\\+?=)`, 'g'))].map(m => m.index));

  // An assignment after `&&` may not run. The variable is then empty: `$B` pushes the current branch, "$B" is refused by git.
  const valueOf = (name, at) => {
    const places = named(name);
    if (!places) return undefined;
    for (let k = 0; k < at; k++) {
      const c = line.cmds[k];
      if (!top[k] || c.before === '|' || c.after === '|' || c.after === '&') continue;
      const words = body(c);
      const git = programOf(words) === 'git' ? plainGit(words) : undefined;
      const makes = (git?.sub === 'checkout' && /^-[bB]$/.test(git.args[0]?.text ?? '')) || (git?.sub === 'switch' && /^-[cC]$/.test(git.args[0]?.text ?? ''));
      if (makes && src.slice(git.args[1]?.start, git.args[1]?.end) === `"$${name}"` && chained(k, at) && places.every(p => p < c.words[0].start)) return 'HEAD';
      if (words.length || c.before === '||' || c.after === '||' || c.redirs.length || places.length !== 1) continue;
      const w = c.words.find(x => x.text.startsWith(`${name}=`));
      if (!w) continue;
      const value = w.text.slice(name.length + 1);
      const isBranch = value === '$_' && w.holes.length === 1 && CURRENT_BRANCH.test(src.slice(w.holes[0].start, w.holes[0].end));
      if (isBranch) return 'HEAD';
      if (!w.dyn && /^[\w./-]+$/.test(value)) return value;
    }
    return undefined;
  };
  /** `for x in a b; do … $x`: the word of the list that matters most, when all are literal. */
  const loopValue = name => {
    if (named(name)?.length !== 1) return undefined;
    const loop = line.cmds.map(c => body(c)).find(ws => ws[0]?.text === 'for' && ws[1]?.text === name && ws[2]?.text === 'in');
    const list = loop?.slice(3);
    if (!list?.length || list.some(w => w.dyn || !/^[\w./@:+-]+$/.test(w.text))) return undefined;
    return (list.find(w => /^[-+]|:|tags\//.test(w.text) || VERSION_TAG.test(w.text) || namesRelease(w.text)) ?? list[0]).text;
  };
  return at => w => {
    if (!w.dyn) return w;
    const raw = src.slice(w.start, w.end).replace(/"/g, '');
    if (/['\\`*?[]|\$\(/.test(raw)) return w;
    let known = true;
    const text = raw.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, a, b) => valueOf(a ?? b, at) ?? loopValue(a ?? b) ?? ((known = false), ''));
    return known && !text.includes('$') ? { ...w, text, dyn: false, holes: [] } : w;
  };
}

function gitAction(args, src) {
  let k = 0;
  while (args[k]?.text.startsWith('-')) {
    if (args[k].text === '-c' && /^(push\.followtags|alias\.|remote\..*\.push)/i.test(args[k + 1]?.text ?? '')) return { action: 'git with a tag-pushing or alias setting', args: '' };
    k += GIT_VALUES.has(args[k].text) ? 2 : 1;
  }
  const sub = args[k];
  if (!sub) return null;
  if (sub.dyn) return { action: 'git with a variable command', args: '' };
  const rest = args.slice(k + 1);
  if (sub.text === 'tag') {
    if (flagsOf(rest, TAG_VALUES).some(w => TAG_READ.test(w.text))) return null;
    const names = positionals(rest, TAG_VALUES);
    return names.length ? { action: 'git tag', args: joined(names) } : null;
  }
  if (sub.text === 'update-ref') return rest.some(w => (w.dyn && !/^refs\/heads\//.test(w.text)) || w.text === '--stdin' || /^refs\/tags\//.test(w.text)) ? { action: 'git update-ref (tag)', args: joined(rest) } : null;
  if (sub.text === 'fetch') return rest.some(w => w.text === '.') && rest.some(w => /:(refs\/)?tags\//.test(w.text)) ? { action: 'git fetch into a tag', args: joined(rest) } : null;
  if (sub.text !== 'push') return null;
  // git accepts shortened long options: --tag, --follow-tag, --mir.
  if (rest.some(w => /^--(tags?|fol[a-z-]*|mir[a-z]*)$/.test(w.text))) return { action: 'git push (tags)', args: joined(rest) };
  const named = positionals(rest, PUSH_VALUES);
  if (named[0]?.dyn && !named[0].quoted) return { action: 'git push with variable arguments', args: '', hint: PUSH_HINT };
  const refs = rest.some(w => /^--repo(=|$)/.test(w.text)) ? named : named.slice(1);
  if (refs[0]?.text === 'tag' && refs[1]) return { action: 'git push (tag)', args: joined(refs.slice(1)) };
  const tags = refs.filter(w => {
    const [from, to = from] = w.text.replace(/^\+/, '').split(':');
    if (/^(refs\/)?tags\/|^refs\/\*/.test(from) || /^(refs\/)?tags\/|^refs\/\*/.test(to) || VERSION_TAG.test(to)) return true;
    if (/[*?[]/.test(to) && !/^refs\/heads\//.test(to)) return true;
    if (!w.dyn || /^refs\/heads\//.test(to)) return false;
    if (w.text.includes(':') && !/[$*?[{]/.test(to)) return false;
    // The current branch, asked of git itself, is a branch.
    const hole = w.holes.length === 1 ? src.slice(w.holes[0].start, w.holes[0].end) : '';
    return !(to === '$_' && CURRENT_BRANCH.test(hole));
  });
  return tags.length ? { action: 'git push (tag)', args: joined(tags), hint: tags.every(w => w.dyn) ? PUSH_HINT : undefined } : null;
}

const NPM_VALUES = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-w', '--filter', '-F', '--registry', '--userconfig', '--globalconfig', '--cache', '--otp', '--access', '--tag', '--loglevel', '--scope', '--message', '-m', '--preid', '--provenance-file', '--script-shell', '--before']);
const NPM_FLAGS = /^(--(silent|dry-run|json|yes|global|workspaces|verbose|recursive|quiet|parallel|no-.*|.*=.*)|-[sygrdqpA]|-ws)$/;
const RELEASE_TOOLS = new Set(['np', 'semantic-release', 'release-it', 'standard-version']);
const BUMP = /^(major|minor|patch|premajor|preminor|prepatch|prerelease|from-git)$/;

function isDryRun(args) {
  let dry = false;
  for (let k = 0; k < args.length && args[k].text !== '--'; k++) {
    const t = args[k].text;
    if (t === '--dry-run') dry = args[k + 1]?.text !== 'false';
    else if (/^--dry-run=/.test(t)) dry = t === '--dry-run=true';
    else if (t === '--no-dry-run') dry = false;
  }
  return dry;
}

function npmAction(tool, args) {
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (NPM_VALUES.has(t)) { k++; continue; }
    if (t.startsWith('-')) continue;
    const found = npmCommand(tool, args[k], args.slice(k + 1), args);
    if (found) return found;
    // After an option this list does not know, the word may be its value: look at the next one too.
    const before = args[k - 1]?.text ?? '';
    if (!before.startsWith('-') || NPM_FLAGS.test(before)) return null;
  }
  return null;
}

function npmCommand(tool, word, rest, all) {
  if (word.dyn) return { action: `${tool} with a variable command`, args: '' };
  const sub = word.text;
  const named = positionals(rest, NPM_VALUES);
  const say = (what, extra) => ({ action: `${tool} ${what}`, args: joined(rest), ...extra });
  const short = (full, min) => sub.length >= min && full.startsWith(sub);
  if (short('publish', 3)) return isDryRun(all) ? null : say('publish');
  if (tool === 'yarn' && sub === 'npm') return npmAction(tool, rest);
  if (tool === 'yarn' && sub === 'workspace') return npmAction(tool, rest.slice(1));
  if (tool === 'yarn' && sub === 'workspaces' && named[0]?.text === 'foreach') return npmAction(tool, rest.slice(rest.indexOf(named[0]) + 1));
  if (tool === 'bun' && sub === 'pm') return named[0]?.text === 'version' ? npmCommand('npm', named[0], rest.slice(rest.indexOf(named[0]) + 1), all) : null;
  if (tool !== 'bun' && (short('version', 3) || sub === 'verison')) {
    const flag = tool === 'yarn' ? rest.map(w => /^--(new-version|major|minor|patch|pre\w+)\b/.exec(w.text)?.[1]).find(Boolean) : undefined;
    return named.length || flag ? say('version', { args: joined(named), bump: named.find(w => BUMP.test(w.text))?.text ?? flag }) : null;
  }
  if (short('dist-tags', 5)) return named[0] && (named[0].dyn || /^(add|rm|set|remove)$/.test(named[0].text)) ? say('dist-tag') : null;
  if (short('unpublish', 4) || short('deprecate', 3) || short('undeprecate', 4)) return say(sub, { args: joined(named.slice(0, 1)) });
  // Like an edit of package.json: only a patch number past 9 matters.
  if (sub === 'pkg' && named[0]?.text === 'set') return rest.some(w => /^version=/.test(w.text)) ? say('pkg set', { onlyVersion: true, args: joined(rest.filter(w => /^version=/.test(w.text))) }) : null;
  if (/^(run|run-script|rum|urn)$/.test(sub)) return named[0] && (named[0].dyn || namesRelease(named[0].text)) ? say(`run ${named[0].text}`) : null;
  return tool !== 'npm' && namesRelease(sub) ? say(sub) : null;
}

const API_VALUES = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview', '--hostname']);

/** `gh api`: the endpoint word, the method it really uses (a field without -X makes it a POST), its fields. */
export function apiCall(args) {
  let method, endpoint, writes = false;
  const fields = [];
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    let m;
    if (API_VALUES.has(t)) k++;
    else if ((m = /^(?:-i*X|--method)=?(.*)$/.exec(t))) method = m[1] || args[++k]?.text || '$';
    else if ((m = /^(?:-i*[fF]|--(?:raw-)?field(?:=|$))(.*)$/.exec(t))) { writes = true; const w = m[1] ? { ...args[k], text: m[1].replace(/^=/, '') } : args[++k]; if (w) fields.push(w); }
    else if (/^--input(=|$)/.test(t)) { writes = true; if (t === '--input') k++; }
    else if (!t.startsWith('-')) endpoint ??= args[k];
  }
  method = (method ?? (writes ? 'POST' : 'GET')).toUpperCase();
  return { method, endpoint, fields, writes };
}

const REF_MUTATION = /\b(createRef|updateRefs?|deleteRef|createRelease|updateRelease|deleteRelease)\b/;
const OTHER_RESOURCE = /\/(issues|pulls|comments|contents|labels|milestones|statuses|check-runs|merges|branches|collaborators|hooks|reactions|reviews|commits)(\/|$)/;

/** A field that holds a tag or version, not a text that mentions one. */
const namesVersion = w => /^(tag_name|tag|version|ref)=/.test(w.text);
const RELEASE_VALUES = new Set(['-R', '--repo', '-t', '--title', '-n', '--notes', '-F', '--notes-file', '--target', '--discussion-category', '--notes-start-tag']);

/** A write to releases, tags, refs or a release workflow at a GitHub API path; `fields` may be unknown. */
function apiWrite(method, path, dyn, fields, say) {
  if (/\/releases\/generate-notes$/.test(path)) return null;
  if (/(^|\/)releases(\/|$)/.test(path) || /\/git\/tags\/?$/.test(path)) return say(method === 'DELETE' ? '' : joined(fields.filter(namesVersion)));
  if (/\/git\/refs\/heads\//.test(path)) return null;
  if (/\/git\/refs\/?$/.test(path)) {
    const ref = fields.find(w => /^ref=/.test(w.text));
    return ref && !ref.dyn && /^ref=refs\/heads\//.test(ref.text) ? null : say(ref ? ref.text.slice(4) : '');
  }
  if (/\/git\/refs\//.test(path)) return say(method === 'DELETE' ? '' : path.replace(/^.*\/refs\/(tags\/)?/, ''));
  const workflow = /\/actions\/workflows\/([^/]+)\/dispatches\/?$/.exec(path);
  if (workflow) return RELEASE_NAME.test(workflow[1]) || /^\d+$|\$/.test(workflow[1]) ? say('') : null;
  return dyn && !OTHER_RESOURCE.test(path) ? say('') : null;
}

function ghAction(words) {
  const { group, sub, args } = ghCall(words);
  if (!group) return null;
  if (group.dyn || (sub?.dyn && /^(release|workflow)$/.test(group.text))) return { action: 'gh with a variable command', args: '' };
  if (group.text === 'release' && /^(create|new|edit|upload|delete|delete-asset)$/.test(sub?.text ?? '')) return { action: `gh release ${sub.text}`, args: joined(positionals(args, RELEASE_VALUES)) };
  if (group.text === 'workflow' && sub?.text === 'run') {
    const name = positionals(args, new Set(['-f', '--raw-field', '-F', '--field', '-R', '--repo', '-r', '--ref']))[0];
    return !name || name.dyn || /^\d+$/.test(name.text) || RELEASE_NAME.test(name.text) ? { action: 'gh workflow run (release)', args: joined(args.filter(namesVersion)) } : null;
  }
  if (group.text !== 'api') return null;
  const { method, endpoint, fields, writes } = apiCall(args);
  const path = (endpoint?.text ?? '').replace(/^https?:\/\/[^/]+\//, '').replace(/^\//, '').replace(/\?.*$/, '');
  const say = detail => ({ action: `gh api ${method} ${path}`, args: detail });
  if (path === 'graphql') {
    const query = fields.find(w => /^query=/.test(w.text));
    if (!query) return writes ? say('') : null;
    return /^query=(@|\$\w*$)/.test(query.text) || (/\bmutation\b/.test(query.text) && REF_MUTATION.test(query.text)) ? say('') : null;
  }
  return method === 'GET' || method === 'HEAD' ? null : apiWrite(method, path, !!endpoint?.dyn, fields, say);
}

function curlAction(args) {
  const all = joined(args);
  const url = args.find(w => /api\.github\.com|registry\.npmjs\.org/.test(w.text));
  const method = /(?:^|\s)(?:-[a-zA-Z]*X|--request|--method)[\s=]*([A-Za-z$]\w*)/.exec(all)?.[1]?.toUpperCase();
  const sends = args.some(w => /^(-[a-zA-Z]*[dFT]|--(data|form|json|upload-file|post))/.test(w.text)) && !args.some(w => /^(-G|--get)$/.test(w.text));
  if (!url || !(method ? !/^(GET|HEAD)$/.test(method) : sends)) return null;
  const path = url.text.replace(/^(https?:\/\/)?[^/]+\//, '').replace(/\?.*$/, '');
  const say = () => ({ action: `curl ${method ?? 'POST'} ${path}`, args: '' });
  if (/registry\.npmjs\.org/.test(url.text) || (path === 'graphql' && REF_MUTATION.test(all))) return say();
  return apiWrite(method ?? 'POST', path, url.dyn, [], say);
}

const TOOL = /^(?:(?:~|\.{1,2})?\/(?:\S*\/)?)?(git|gh|npm|pnpm|yarn|bun|curl|wget)(?:@[\w.^~-]+)?$/;
const RUNNERS = new Set(['npx', 'bunx']);
const PACKAGE_EXEC = new Set(['exec', 'x', 'dlx']);
const SCRIPT_HOSTS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'source', '.', 'node', 'tsx', 'python', 'python3']);

function toolAction(tool, args, src) {
  if (tool === 'git') return gitAction(args, src);
  if (tool === 'gh') return ghAction([null, ...args]);
  if (tool === 'curl' || tool === 'wget') return curlAction(args);
  return npmAction(tool, args);
}

/**
 * `$X …`: the program is unknown, so only words that spell out a whole release call count (`$X publish`,
 * `$X tag 0.5.0`, `$X release create …`). A variable, flag or file further on says nothing about it.
 */
const LEADING_VALUES = new Set([...GIT_VALUES, ...NPM_VALUES, '-R', '--repo']);
function variableAction(words, src) {
  let k = 0;
  while (words[k]?.text.startsWith('-')) k += LEADING_VALUES.has(words[k].text) ? 2 : 1;
  const args = words.slice(k);
  const [sub, next] = args.map(w => (w.dyn ? undefined : w.text));
  const rest = args.slice(1).filter(w => !w.dyn);
  const say = () => ({ action: `a variable command with ${sub}`, args: joined(positionals(rest, TAG_VALUES)) });
  const version = w => VERSION_TAG.test(w.text.replace(/^.*tags\//, ''));
  if (sub === 'publish') return isDryRun(args) ? null : say();
  if (sub === 'tag' && rest.some(version)) return gitAction(args, src);
  if (sub === 'push' && (rest.some(w => /^--(tags|follow-tags|mirror)$/.test(w.text)) || rest.slice(1).some(version))) return say();
  if (sub === 'version' && next && (BUMP.test(next) || version(rest[0]))) return { ...say(), bump: next };
  if (/^(run|run-script)$/.test(sub ?? '') && next && namesRelease(next)) return say();
  if (sub === 'api' && /(^|\/)(releases|git\/(refs|tags)|dispatches)(\/|$)/.test(apiCall(args.slice(1)).endpoint?.text ?? '')) return toolAction('gh', args, src);
  if (sub === 'release' && args[1]?.text.startsWith('-')) return toolAction('gh', args.filter(w => !w.dyn), src);
  if ((sub === 'release' && /^(create|new|edit|upload|delete)$/.test(next ?? '')) || (sub === 'workflow' && next === 'run') || (sub === 'dist-tag' && /^(add|rm|set)$/.test(next ?? ''))) return toolAction(sub === 'dist-tag' ? 'npm' : 'gh', args, src);
  return null;
}

/**
 * The release actions the words of one command run, whatever wrapper stands before them. With `literal` the words
 * are from a text no shell is known to run (a script, JSON, a document): a variable, a `*` or a file name in it
 * says nothing, only a release call that is spelled out counts.
 */
function wordsActions(words, src, literal) {
  if (literal) words = words.map(w => (/[*?[]/.test(w.text) ? { ...w, text: '_', dyn: false } : w.dyn ? { ...w, dyn: false } : w));
  const found = [];
  const add = a => { if (a) found.push(a); };
  words.forEach((w, k) => {
    const tool = w.dyn ? undefined : TOOL.exec(w.text)?.[1];
    if (!tool) return;
    // xargs adds words from its input.
    const more = words.slice(0, k).some(x => /(^|\/)(xargs|parallel)$/.test(x.text)) ? [{ text: '$_', dyn: true, quoted: false, holes: [] }] : [];
    add(toolAction(tool, [...words.slice(k + 1), ...more], src));
  });
  const [first, ...rest] = words;
  if (!first || literal) return found;
  if (first.dyn) add(variableAction(rest, src));
  const runner = words.findIndex((w, k) => RUNNERS.has(w.text) || (PACKAGE_EXEC.has(w.text) && /^(npm|pnpm|yarn|bun)$/.test(words[k - 1]?.text)));
  const ran = (runner >= 0 ? words.slice(runner + 1) : words).find(w => !w.text.startsWith('-'));
  const name = ran?.text.replace(/(.)@.*$/, '$1') ?? '';
  const after = ran ? words[words.indexOf(ran) + 1]?.text : undefined;
  const publishes = words.some((w, k) => /^(changeset|@changesets\/cli|lerna)(@.*)?$/.test(w.text) && words[k + 1]?.text === 'publish');
  if ((RELEASE_TOOLS.has(name) || publishes || (name === 'nx' && after === 'release')) && !isDryRun(words)) add({ action: publishes ? 'a publish tool' : name, args: '' });
  if (/^(make|just|task)$/.test(first.text) && rest.some(w => namesRelease(w.text))) add({ action: `${first.text} ${joined(rest)}`, args: '' });
  const script = SCRIPT_HOSTS.has(first.text) ? (rest.some(w => /^(-n|--check|--test|-c|-e)$/.test(w.text)) ? undefined : rest.find(w => !w.text.startsWith('-'))) : first.text.includes('/') ? first : undefined;
  if (script && namesRelease(base(script.text))) add({ action: `the script ${script.text}`, args: '' });
  return found;
}
const base = t => t.slice(t.lastIndexOf('/') + 1);

// Programs that run a text they are given.
const RUNS_TEXT = /^(\S*\/)?(bash|sh|zsh|dash|ksh|eval|ssh|trap|source|\.|su|watch)$/;
const runsText = cmd => !!cmd && (cmd.words.some(w => RUNS_TEXT.test(w.text)) || runsText(cmd.next));

function lineActions(line, covered, src, depth, filler = () => w => w, literal = false) {
  const found = [];
  const inner = (text, asData) => found.push(...wordActions(text, depth + 1, asData));
  for (const [at, cmd] of line.cmds.entries()) {
    const words = body(cmd);
    const fill = filler(at);
    found.push(...wordsActions(words.map(w => (covered.has(w) ? { text: '_', dyn: false, quoted: true, holes: [] } : fill(w))), src, literal));
    for (const w of [...cmd.words, ...cmd.here, ...cmd.redirs.map(r => r.word), ...cmd.heredocs]) {
      for (const h of w.holes) {
        if (h.line) found.push(...lineActions(h.line, covered, src, depth, undefined, literal));
        else inner(src.slice(h.start, h.end).replace(/^(\$\(\(|\$\{|`)/, '').replace(/(\)\)|\}|`)$/, ''), literal);
      }
      // A text that is not proven harmless may be run by whatever receives it.
      if (!covered.has(w) && /\s/.test(w.text)) inner(w.text, literal || !runsText(cmd));
    }
  }
  return found;
}

/** The words of a text that cannot be split: quotes dropped, cut at every separator. */
function looseActions(text, literal) {
  const plain = text.replace(/\\\n/g, ' ').replace(/\$?['"]|\\/g, '');
  const found = floorActions(plain);
  for (const seg of plain.split(/&&|\|\||[;|\n()`]/)) {
    const words = seg.split(/\s+/).filter(Boolean).map(t => ({ text: t, dyn: t.includes('$'), quoted: false, holes: [] }));
    const run = body({ words });
    // Where the words were cut is a guess, so a variable only counts right after the tool that starts them.
    found.push(...wordsActions(run, plain, literal || !TOOL.test(run[0]?.text ?? '')));
  }
  return found;
}

function wordActions(text, depth, literal) {
  if (depth > MAX_DEPTH) return /\b(git|gh|npm|pnpm|yarn|bun)\b/.test(text) ? [{ action: 'a command nested too deep to read', args: '' }] : [];
  const line = tryRead(text);
  return line ? lineActions(line, new Set(), text, depth, undefined, literal) : looseActions(text, literal);
}

/** read(), or undefined for a line it does not follow (a RangeError is a nesting past the stack). */
function tryRead(text) {
  if (text.length > MAX_READ) return undefined;
  try { return read(text); } catch (e) {
    if (e instanceof Unreadable || e instanceof RangeError) return undefined;
    throw e;
  }
}

const patterns = text => floorActions(text).map(a => ({ ...a, pattern: true }));

/** The release actions of a Bash command, each { action, args, bump? }. */
export function releaseActions(command) {
  const s = String(command);
  const line = tryRead(s);
  if (!line) return [...floorActions(s), ...looseActions(s)];
  const { spans, covered } = harmlessSpans(line);
  const visible = blank(s, spans);
  const filler = variableFiller(line, visible, s);
  if (GIVE_UP.test(visible)) return [...patterns(s), ...lineActions(line, new Set(), s, 0, filler)];
  return [...patterns(visible), ...lineActions(line, covered, s, 0, filler)];
}

// ── the decision ──

const VERSION_FIELD = /"version"\s*:\s*"(\d+)\.(\d+)\.(\d+)/g;
const fieldVersions = t => [...String(t ?? '').matchAll(VERSION_FIELD)].map(m => ({ text: `${m[1]}.${m[2]}.${m[3]}`, patch: Number(m[3]) }));

function readOr(file, otherwise) {
  try { return readFileSync(file, 'utf8'); } catch { return otherwise; }
}

/** `npm version patch` from x.y.9 would make x.y.10. */
function bumpPastMax(bump, dir) {
  if (!/^(patch|prepatch)$/.test(bump ?? '')) return undefined;
  const v = fieldVersions(readOr(join(dir, 'package.json'), ''))[0];
  return v && v.patch + 1 > MAX_PATCH ? v.text.replace(/\d+$/, String(v.patch + 1)) : undefined;
}

/** The text of a manifest before and after a Write, Edit or MultiEdit. */
function manifestChange(tool, input, file) {
  const before = readOr(file, undefined);
  if (tool === 'Write') return { before, after: input.content };
  const edits = tool === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input];
  const olds = edits.map(e => String(e?.old_string ?? ''));
  const news = edits.map(e => String(e?.new_string ?? ''));
  // The whole file is compared, so an edit of the number alone is seen.
  let after = before;
  if (after !== undefined) olds.forEach((o, k) => { if (o) after = edits[k].replace_all ? after.split(o).join(news[k]) : after.replace(o, () => news[k]); });
  return { before: `${before ?? ''}\n${olds.join('\n')}`, after: `${after ?? ''}\n${news.join('\n')}` };
}

export function decide(payload, dir = process.env.CLAUDE_PROJECT_DIR || payload?.cwd || process.cwd()) {
  const tool = payload?.tool_name;
  const input = payload?.tool_input ?? {};
  const pastMax = v => ({ decision: 'deny', reason: `Release rule: no patch number past ${MAX_PATCH} (${v}). After x.y.${MAX_PATCH} the next release is x.(y+1).0.` });

  if (tool === 'Bash') {
    const actions = releaseActions(input.command ?? '');
    if (!actions.length) return null;
    // The patterns' rest of the line can hold a message; the words name the version. Without words, the patterns decide.
    const precise = actions.filter(a => !a.pattern);
    for (const a of precise.length ? precise : actions) {
      const bad = versionsIn(a.args).find(v => v.patch > MAX_PATCH);
      if (bad) return pastMax(bad.text);
      const next = bumpPastMax(a.bump, dir);
      if (next) return pastMax(`${a.action} ${a.bump} would make ${next}`);
    }
    const asks = actions.filter(a => !a.onlyVersion);
    if (!asks.length) return null;
    const hint = asks.every(a => a.hint) ? ` ${asks[0].hint}` : '';
    return {
      decision: 'ask',
      reason: `Release action (${[...new Set(asks.map(a => a.action))].join(', ')}): no release without the user's explicit approval. Approve only if the user asked for this release.${hint}`,
    };
  }

  if (['Edit', 'Write', 'MultiEdit'].includes(tool)) {
    const file = String(input.file_path ?? '');
    if (!/(^|[\\/])(package\.json|plugin\.json)$/.test(file) || /node_modules[\\/]/.test(file)) return null;
    const { before, after } = manifestChange(tool, input, file);
    const kept = new Set(fieldVersions(before).map(v => v.text));
    const bad = fieldVersions(after).find(v => v.patch > MAX_PATCH && !kept.has(v.text));
    if (bad) return pastMax(`${bad.text} in ${file}`);
  }
  return null;
}

/** Whether this file was started itself; the path may lead through a symlink, which import.meta.url resolves. */
function startedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (startedDirectly()) {
  let d = null;
  try { d = decide(JSON.parse(readFileSync(0, 'utf8') || '{}')); } catch { d = null; }
  if (d) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason },
    }));
  }
  process.exit(0);
}
