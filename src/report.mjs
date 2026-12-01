// Text output. Only sections with something to say get printed.

import { shortSha } from "./git.mjs";

const ANSI = {
  red: (s) => `\x1b[31m${s}\x1b[39m`,
  yellow: (s) => `\x1b[33m${s}\x1b[39m`,
  green: (s) => `\x1b[32m${s}\x1b[39m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
};
const PLAIN = Object.fromEntries(Object.keys(ANSI).map((k) => [k, (s) => s]));

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const day = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "never");

function deadLine(r, c) {
  let line = `    ${c.red("dead   ")} ${r.target}`;
  const s = r.suggestion;
  if (s?.kind === "renamed") line += ` ${c.dim("->")} moved to ${c.bold(s.to)} in ${shortSha(s.sha)} (${day(s.time)})`;
  else if (s?.kind === "deleted") line += ` ${c.dim("->")} deleted in ${shortSha(s.sha)} (${day(s.time)}): ${s.subject}`;
  else line += c.dim("  (no file or folder by that name, and no rename in history)");
  return line;
}

function driftLines(r, c) {
  const d = r.drift;
  const pct = Math.round(d.share * 100);
  const lines = [
    `    ${c.yellow("drift  ")} ${r.target} ${c.dim("->")} ${pct}% new since then: ` +
      `${plural(d.commits, "commit")}, +${d.added} -${d.deleted}` +
      (r.fileCount > 1 ? ` across ${plural(r.fileCount, "file")}` : ""),
    c.dim(`            latest ${day(d.latest.time)} ${shortSha(d.latest.sha)} ${d.latest.subject}`),
  ];
  if (r.fileCount > 1 && d.topFiles.length) {
    const top = d.topFiles.slice(0, 3).map((f) => `${f.file} (+${f.added} -${f.deleted})`).join(", ");
    lines.push(c.dim(`            most changed: ${top}`));
  }
  return lines;
}

export function formatReport(result, { color = false, verbose = false } = {}) {
  const c = color ? ANSI : PLAIN;
  const out = [];
  const sum = result.summary;
  const changedMode = result.mode === "changed";

  if (changedMode) {
    out.push(c.bold(`rulerot · code changed since ${result.base} (merge base ${shortSha(result.mergeBase)})`));
  } else {
    out.push(c.bold(`rulerot · ${plural(sum.docs, "doc")} · ${plural(sum.sections, "section")} · ${plural(sum.refs, "code reference")}`));
  }
  if (result.shallow) {
    out.push(c.yellow("warning: this is a shallow clone, so history is cut short and drift will read low. In CI, fetch with fetch-depth: 0."));
  }
  if (!sum.docs) {
    out.push("");
    out.push("No agent docs found (CLAUDE.md, AGENTS.md, GEMINI.md, .cursor/rules, .claude/rules,");
    out.push(".github/copilot-instructions.md). Name the files to check instead:");
    out.push("  rulerot README.md \"docs/**/*.md\"");
    return out.join("\n") + "\n";
  }

  for (const doc of result.docs) {
    const blocks = [];
    for (const s of doc.sections) {
      const lines = [];
      for (const r of s.refs) {
        if (r.status === "dead") lines.push(deadLine(r, c));
        else if (!changedMode && r.drifted) lines.push(...driftLines(r, c));
        else if (changedMode && r.changed) {
          lines.push(`    ${c.yellow("changed")} ${r.changed.join(", ")}${r.changed.length === 1 && r.changed[0] === r.target ? "" : c.dim(`  (via ${r.target})`)}`);
        } else if (changedMode && verbose && r.changedInGroup) {
          lines.push(c.dim(`    folder  ${plural(r.changedInGroup.length, "file")} changed under ${r.target}; not counted`));
        } else if (verbose && r.status === "ambiguous") {
          lines.push(c.dim(`    vague   ${r.target} matches ${r.matches} files; not checked`));
        }
      }
      if (!lines.length) continue;
      // In --changed mode a section is only worth a header if something in it
      // counts, or -v asked for the rest.
      if (changedMode && !verbose && !s.touched && !s.refs.some((r) => r.status === "dead")) continue;
      let meta = `line ${s.line}`;
      if (changedMode) meta += s.editedInChange ? " · you edited this section" : " · not edited in this change";
      else meta += ` · last edited ${day(s.editedAt)} (${shortSha(s.editedIn)})`;
      blocks.push(`  § ${s.title}  ${c.dim(meta)}`, ...lines);
    }
    if (!blocks.length) {
      if (verbose) out.push("", `${doc.path}  ${c.green("nothing to report")}`);
      continue;
    }
    out.push("", c.bold(doc.path), ...blocks);
  }

  out.push("");
  if (changedMode) {
    if (!sum.touched && !sum.dead) {
      out.push(c.green("No doc section describes the code in this change."));
    } else {
      if (sum.touched) {
        out.push(`${plural(sum.touched, "section")} describe code you changed; ${sum.touchedUnedited} of them ${sum.touchedUnedited === 1 ? "wasn't" : "weren't"} edited.`);
        out.push(c.dim("Reread those sections and update anything this change made untrue."));
      }
      if (sum.dead) out.push(`${plural(sum.dead, "dead reference")}: the doc points at code that's gone.`);
    }
  } else if (!sum.dead && !sum.drifted) {
    out.push(c.green("Nothing to report: every code reference resolves and nothing drifted past the thresholds."));
  } else {
    out.push(`${plural(sum.dead, "dead reference")} · ${plural(sum.drifted, "section")} may be out of date (of ${sum.sections})`);
    if (sum.dead) out.push(c.dim("dead:  the doc points at code that's gone. Fix the path or the rule."));
    if (sum.drifted) out.push(c.dim(`drift: the code changed a lot since the section was last edited (at least ${result.options.minLines} lines, ${Math.round(result.options.minShare * 100)}% of it new). Reread it.`));
  }
  return out.join("\n") + "\n";
}
