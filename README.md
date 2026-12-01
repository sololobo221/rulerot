# rulerot

Your CLAUDE.md says rate limits live in `src/lib/limits.ts`. Three refactors
later that file is `src/server/quota.ts`, and every agent session that reads
CLAUDE.md is being sent to a file that isn't there. Or the file is still
there, but most of it was rewritten after the rule about it was written, and
nobody went back to the rule.

rulerot finds both:

- **dead**: a doc points at a file or folder that's gone. rulerot says where
  it went: renamed to what, or deleted in which commit.
- **drift**: the code a section points at has changed a lot since that
  section was last edited. The section may still be right, but it's the one to
  reread.

No config and no dependencies. It reads your markdown and asks git.

```
npx rulerot
```

```
rulerot · 2 docs · 41 sections · 96 code references

CLAUDE.md
  § Rate limits  line 52 · last edited 2026-03-02 (a1b2c3d)
    dead    src/lib/limits.ts -> moved to src/server/quota.ts in 9f8e7d6 (2026-05-14)
  § Database rules  line 64 · last edited 2026-01-20 (4d5e6f7)
    drift   src/db/fetch-all.ts -> 64% new since then: 6 commits, +140 -38
            latest 2026-06-02 0a1b2c3 fix(db): page past 1,000 rows

1 dead reference · 1 section may be out of date (of 41)
```

## What it checks

With no arguments rulerot reads the agent instruction files in your repo:
`CLAUDE.md`, `AGENTS.md` and `GEMINI.md` (at any depth), `.cursor/rules/`,
`.claude/rules/` and `.github/copilot-instructions.md`. Name files or quoted
globs to check others:

```
npx rulerot README.md "docs/**/*.md"
```

Each heading starts a section. In each section rulerot looks at:

- inline code that looks like a path: `src/lib/plans.ts`, `scripts/build/`,
  `src/app/api/cron/**`, `src/lib/plans.ts:42`
- markdown links to files in the repo (relative to the doc)
- pinned-note lines, `on: src/lib/a.ts, src/lib/b-*.ts` and
  `steps: a → b → c`, for docs that pin notes to code

It resolves the way people write paths in docs: from the repo root, from the
doc's folder for links, shorthand (`lib/plans.ts` for `src/lib/plans.ts`),
import specifiers without an extension (`@/lib/plans`), folders and globs.

Things that aren't paths are left alone: `and/or`, `@scope/package`,
`owner/repo`, `fetchRows()`, URLs, `example.com/x`, `path/to/file.ts`,
`table:users`. A reference is only reported dead when it clearly meant a file
in this repo: it starts at a real top-level folder, has a file extension, or
ends in a slash. Fenced code blocks are skipped.

## How drift is measured

1. `git blame` on the doc gives, for each section, the newest commit among its
   lines: when the section was last edited. Edits you haven't committed count
   as now.
2. For every file the section points at, rulerot adds up the lines added and
   deleted in commits after that.
3. The reference has drifted when at least **30 lines** changed **and** the
   lines added since are at least **25%** of the code's current size. The
   share keeps a small tweak to a big file quiet.

For a folder or glob, only files that already existed when the section was
written count: "migrations live in `db/migrations/`" stays true however many
migrations get added. Links to other docs never drift; only code does.

Tune it with `--min-lines <n>` and `--min-share <0-1>`.

## In a pull request

```
npx rulerot --changed origin/main
```

lists every section that names a file your branch changed (committed, staged
or not), and whether you edited that section in the same change. That's the
list to reread before merging. A section that only names a whole folder is a
rule for everything in it, which one edit rarely makes untrue, so it isn't
counted (`-v` shows it).

In GitHub Actions, fetch full history or drift reads low:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- run: npx rulerot --check
```

## Exit codes

| code | when |
|------|------|
| 0 | done (findings alone don't fail the run) |
| 1 | `--check` and a dead reference; or `--strict` and a dead reference, a drifted section, or (with `--changed`) a section whose code changed while the section didn't |
| 2 | bad arguments, a file that doesn't exist, or not a git repository |

`--json` prints everything rulerot found, for scripts and bots.

## Limits

- It checks where docs point, not what they say. Drift means "the code moved
  on since this was written", not "this is wrong".
- Commit times decide what came after a section's last edit, so a rebase that
  rewrites dates can shift results.
- Renames are followed with git's rename detection, so a file that was
  renamed and heavily rewritten in one commit shows as deleted.
- Shallow clones cut history short; rulerot warns when it's in one.

## License

MIT
