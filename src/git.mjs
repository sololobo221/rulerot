// Thin wrappers over the git CLI. rulerot has no dependencies; git is the
// database.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_BUFFER = 512 * 1024 * 1024;
// Windows caps a command line near 32k characters. Paths go to git in chunks
// that stay well under it.
const MAX_ARGS_CHARS = 20000;

export function git(cwd, args) {
  // quotePath=false keeps non-ASCII paths readable instead of octal-escaped.
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

export function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export function repoRoot(cwd) {
  const out = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  return out ? out.trim() : null;
}

export function isShallow(root) {
  return (tryGit(root, ["rev-parse", "--is-shallow-repository"]) || "").trim() === "true";
}

// Tracked files plus untracked ones that aren't ignored, so a doc can point
// at a file you just created. Files deleted from the working tree but not yet
// committed are dropped: they're gone as far as a reader is concerned.
export function listFiles(root) {
  const out = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const seen = new Set();
  for (const f of out.split("\0")) {
    if (f && !seen.has(f) && fs.existsSync(path.join(root, f))) seen.add(f);
  }
  return [...seen].sort();
}

const ZERO_SHA = /^0+$/;

// Per line of the working-tree file: the commit that last changed it and
// when. Lines you haven't committed yet count as changed now. Returns null
// when git can't blame the file (untracked, or not in a repo).
export function blameLines(root, file) {
  const args = ["blame", "--line-porcelain"];
  if (fs.existsSync(path.join(root, ".git-blame-ignore-revs"))) {
    args.push("--ignore-revs-file", ".git-blame-ignore-revs");
  }
  const out = tryGit(root, [...args, "--", file]);
  if (out == null) return null;
  const now = Math.floor(Date.now() / 1000);
  const lines = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (cur === null) {
      const m = line.match(/^([0-9a-f]{40,64}) \d+ (\d+)/);
      if (m) cur = { sha: m[1], line: Number(m[2]), time: 0 };
      continue;
    }
    if (line.startsWith("\t")) {
      const uncommitted = ZERO_SHA.test(cur.sha);
      lines[cur.line - 1] = { sha: uncommitted ? null : cur.sha, time: uncommitted ? now : cur.time };
      cur = null;
    } else if (line.startsWith("committer-time ")) {
      cur.time = Number(line.slice("committer-time ".length));
    }
  }
  return lines;
}

function chunkByLength(items, max) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const item of items) {
    if (cur.length && len + item.length + 1 > max) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(item);
    len += item.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function unquote(p) {
  // git quotes paths with unusual characters even with quotePath=false.
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      return JSON.parse(p);
    } catch {
      return p.slice(1, -1);
    }
  }
  return p;
}

// Every non-merge commit that touched each path, newest first, with the
// lines it added and deleted in that path.
export function fileHistory(root, paths) {
  const byPath = new Map(paths.map((p) => [p, []]));
  if (!paths.length) return byPath;
  for (const chunk of chunkByLength(paths, MAX_ARGS_CHARS)) {
    // --literal-pathspecs: Next.js folders like app/[id]/ would otherwise be
    // read as glob character classes.
    const out = git(root, [
      "--literal-pathspecs", "log", "--no-merges", "--no-renames", "--numstat",
      "--format=%x01%H%x02%ct%x02%s", "--", ...chunk,
    ]);
    for (const block of out.split("\x01").slice(1)) {
      const [head, ...rest] = block.split("\n");
      const [sha, ct, subject] = head.split("\x02");
      for (const raw of rest) {
        const m = raw.replace(/\r$/, "").match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
        if (!m) continue;
        const list = byPath.get(unquote(m[3]));
        if (!list) continue;
        list.push({
          sha,
          time: Number(ct),
          subject: subject || "",
          added: m[1] === "-" ? 0 : Number(m[1]),
          deleted: m[2] === "-" ? 0 : Number(m[2]),
        });
      }
    }
  }
  return byPath;
}

// Renames and deletions across history, newest first. Used to say where a
// dead reference went.
export function removals(root) {
  const out = tryGit(root, ["log", "-M", "--diff-filter=RD", "--name-status", "--format=%x01%H%x02%ct%x02%s"]);
  if (!out) return [];
  const events = [];
  for (const block of out.split("\x01").slice(1)) {
    const [head, ...rest] = block.split("\n");
    const [sha, ct, subject] = head.split("\x02");
    for (const raw of rest) {
      const line = raw.replace(/\r$/, "");
      const r = line.match(/^R\d*\t(.+?)\t(.+)$/);
      if (r) {
        events.push({ from: unquote(r[1]), to: unquote(r[2]), sha, time: Number(ct), subject: subject || "" });
        continue;
      }
      const d = line.match(/^D\t(.+)$/);
      if (d) events.push({ from: unquote(d[1]), to: null, sha, time: Number(ct), subject: subject || "" });
    }
  }
  return events;
}

export function mergeBase(root, base) {
  const out = tryGit(root, ["merge-base", base, "HEAD"]);
  if (!out) throw new Error(`can't find a merge base between ${base} and HEAD (is ${base} fetched?)`);
  return out.trim();
}

// Files that differ between rev and the working tree: committed, staged and
// unstaged changes alike, so it works in CI and before you commit.
export function changedFiles(root, rev) {
  return git(root, ["diff", "--name-only", "-z", "--no-renames", rev]).split("\0").filter(Boolean);
}

// Line ranges of the working-tree file that differ from rev.
export function changedRanges(root, rev, file) {
  const out = tryGit(root, ["diff", "-U0", "--no-renames", rev, "--", file]);
  if (!out) return [];
  const ranges = [];
  for (const m of out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    // A pure deletion (count 0) sits between lines; treat it as touching the
    // line after it.
    ranges.push([start, start + Math.max(count, 1) - 1]);
  }
  return ranges;
}

export function shortSha(sha) {
  return sha ? sha.slice(0, 7) : "uncommitted";
}
