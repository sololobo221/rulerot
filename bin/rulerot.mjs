#!/usr/bin/env node
import fs from "node:fs";
import { parseArgs } from "node:util";
import { analyze, UsageError, DEFAULTS } from "../src/analyze.mjs";
import { formatReport } from "../src/report.mjs";

const HELP = `rulerot: find the parts of your docs that describe code which has since moved or changed.

Usage
  rulerot [files...]            check CLAUDE.md, AGENTS.md, GEMINI.md, .cursor/rules,
                                .claude/rules and copilot instructions (or the files given)
  rulerot --changed <base>      list doc sections that describe code changed since <base>

Options
  --check            exit 1 when a doc points at code that's gone
  --strict           exit 1 on dead references, drifted sections, or (with --changed)
                     sections whose code changed while the section didn't
  --changed <base>   compare against the merge base with <base> (e.g. origin/main)
  --min-lines <n>    lines changed before a reference counts as drifted (default ${DEFAULTS.minLines})
  --min-share <x>    share of the code that must be new, 0-1 (default ${DEFAULTS.minShare})
  --json             machine-readable output
  -v, --verbose      also list vague references and docs with nothing to report
  -h, --help         show this help
  --version          print the version

Files can be paths or quoted globs: rulerot README.md "docs/**/*.md"`;

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        check: { type: "boolean" },
        strict: { type: "boolean" },
        changed: { type: "string" },
        "min-lines": { type: "string" },
        "min-share": { type: "string" },
        verbose: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
      },
    });
  } catch (e) {
    process.stderr.write(`rulerot: ${e.message}\n\nRun rulerot --help for usage.\n`);
    return 2;
  }
  const { values: o, positionals } = parsed;
  if (o.help) {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  if (o.version) {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    process.stdout.write(pkg.version + "\n");
    return 0;
  }

  const num = (v, name, lo, hi) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new UsageError(`--${name} must be a number from ${lo} to ${hi}`);
    return n;
  };

  let result;
  try {
    result = analyze({
      cwd: process.cwd(),
      docs: positionals,
      changed: o.changed ?? null,
      minLines: num(o["min-lines"], "min-lines", 0, 1e9) ?? DEFAULTS.minLines,
      minShare: num(o["min-share"], "min-share", 0, 1) ?? DEFAULTS.minShare,
    });
  } catch (e) {
    process.stderr.write(`rulerot: ${e.message}\n`);
    return 2;
  }

  if (o.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    const color = !process.env.NO_COLOR && (!!process.env.FORCE_COLOR || !!process.stdout.isTTY);
    process.stdout.write(formatReport(result, { color, verbose: o.verbose }));
  }

  const s = result.summary;
  if (o.strict && (s.dead || s.drifted || s.touchedUnedited)) return 1;
  if (o.check && s.dead) return 1;
  return 0;
}

process.exitCode = main();
