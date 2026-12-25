# Contributing

## Release rules

Two rules for every release of this package. People keep them by hand; Claude Code enforces them through the project hook `.claude/hooks/release-guard.mjs` (registered in `.claude/settings.json`, tests: `node --test .claude/hooks/release-guard.test.mjs`). It only loads when Claude Code is started in the repository's root folder, not in a subfolder.

1. **No patch number past 9.** After `x.y.9` the next release is `x.(y+1).0`, never `x.y.10`. The hook refuses a tag, `npm version`, `gh release` or a `package.json` / `plugin.json` version that breaks it, and `npm version patch` from an `x.y.9`.
2. **No release without the maintainer's explicit approval.** Creating or pushing a tag, `npm version`, `npm publish`, `gh release create|edit|upload|delete` and dispatching a publish workflow happen only when the maintainer asked for that release. The hook asks the maintainer every time, whatever the session's permission mode; a session that cannot ask (headless) is refused.
