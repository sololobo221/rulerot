// The whole check: read each doc, find what its sections point at, then ask
// git two questions. Does that code still exist? And how much of it is new
// since the section was last edited?

import fs from "node:fs";
import path from "node:path";
import {
  repoRoot, isShallow, listFiles, blameLines, fileHistory, removals,
  mergeBase, changedFiles, changedRanges,
} from "./git.mjs";
import { parseMarkdown } from "./markdown.mjs";
import { normalizeRef, makeResolver, globToRegExp } from "./resolve.mjs";

export const DEFAULTS = {
  // A section has drifted when the code it points at changed by at least
  // minLines (added + deleted) since the section was last edited, AND the
  // lines added since then are at least minShare of that code's current size.
  // The share keeps a 40-line tweak to a 3,000-line file quiet.
  minLines: 30,
  minShare: 0.25,
};

const AGENT_DOC_NAMES = new Set(["CLAUDE.md", "AGENTS.md", "GEMINI.md"]);

export function defaultDocs(files) {
  return files.filter((f) => {
    const base = f.split("/").pop();
    return AGENT_DOC_NAMES.has(base) ||
      f === ".github/copilot-instructions.md" ||
      /^\.github\/instructions\/.+\.instructions\.md$/.test(f) ||
      /(^|\/)\.cursor\/rules\/.+\.mdc?$/.test(f) ||
      /(^|\/)\.claude\/rules\/.+\.md$/.test(f);
  });
}

const posix = (p) => p.split(path.sep).join("/");

function pickDocs(root, cwd, files, args) {
  if (!args.length) return defaultDocs(files);
  const fromRoot = posix(path.relative(root, cwd));
  const out = new Set();
  for (const arg of args) {
    if (/[*?]/.test(arg)) {
      const pattern = (fromRoot ? fromRoot + "/" : "") + posix(arg).replace(/^\.\//, "");
      const re = globToRegExp(pattern);
      const hits = files.filter((f) => re.test(f));
      if (!hits.length) throw new UsageError(`no files match ${arg}`);
      hits.forEach((h) => out.add(h));
      continue;
    }
    const abs = path.resolve(cwd, arg);
    const rel = posix(path.relative(root, abs));
    if (rel.startsWith("..")) throw new UsageError(`${arg} is outside the repository`);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) throw new UsageError(`${arg} is not a file`);
    out.add(rel);
  }
  return [...out];
}

export class UsageError extends Error {}

function lineCounter(root) {
  const cache = new Map();
  return (rel) => {
    if (!cache.has(rel)) {
      let n = 0;
      try {
        const buf = fs.readFileSync(path.join(root, rel));
        for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
        if (buf.length && buf[buf.length - 1] !== 10) n++;
      } catch {}
      cache.set(rel, n);
    }
    return cache.get(rel);
  };
}

function sectionEdit(blame, section, lines) {
  if (!blame) return { time: Math.floor(Date.now() / 1000), sha: null };
  let best = null;
  for (let i = section.line - 1; i < section.endLine; i++) {
    if (!lines[i]?.trim()) continue;
    const b = blame[i];
    if (b && (!best || b.time > best.time)) best = b;
  }
  return best || { time: 0, sha: null };
}

// Another doc growing doesn't make a pointer to it wrong; only dead links to
// docs matter.
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

const isGroupRef = (r) => r.ref.isDir || r.ref.isGlob || r.target.endsWith("/");

// For a folder or glob, only files that already existed when the section was
// written count. "Migrations live in supabase/migrations/" stays true however
// many migrations get added; it's edits to what was there that can make a
// section wrong.
function driftFiles(files, since, history, isGroup) {
  return files.filter((f) => {
    if (DOC_FILE.test(f)) return false;
    if (!isGroup) return true;
    const h = history.get(f) || [];
    const first = h[h.length - 1];
    return !!first && first.time <= since;
  });
}

function measureDrift(files, since, history, countLines) {
  const commits = new Map();
  let added = 0;
  let deleted = 0;
  const perFile = [];
  if (!files.length) return null;
  for (const f of files) {
    let fa = 0;
    let fd = 0;
    for (const c of history.get(f) || []) {
      if (c.time <= since) continue;
      added += c.added;
      deleted += c.deleted;
      fa += c.added;
      fd += c.deleted;
      if (!commits.has(c.sha)) commits.set(c.sha, c);
    }
    if (fa || fd) perFile.push({ file: f, added: fa, deleted: fd });
  }
  if (!commits.size) return null;
  const currentLines = files.reduce((n, f) => n + countLines(f), 0);
  const latest = [...commits.values()].sort((a, b) => b.time - a.time)[0];
  perFile.sort((a, b) => b.added + b.deleted - (a.added + a.deleted));
  return {
    commits: commits.size,
    added,
    deleted,
    currentLines,
    share: Math.min(1, added / Math.max(currentLines, 1)),
    latest: { sha: latest.sha, time: latest.time, subject: latest.subject },
    topFiles: perFile.slice(0, 5),
  };
}

// Where a dead reference went: the newest rename or delete of that path,
// followed through later renames.
function whereDidItGo(ref, target, events, exists) {
  const p = target.replace(/\/$/, "");
  const matches = ref.isDir
    ? (from) => from.startsWith(p + "/") || from.includes("/" + p + "/")
    : (from) => from === p || from.endsWith("/" + p);
  let ev = events.find((e) => matches(e.from));
  if (!ev) return null;
  if (!ev.to) return { kind: "deleted", sha: ev.sha, time: ev.time, subject: ev.subject };
  let to = ev.to;
  if (ref.isDir) {
    const at = ev.from.startsWith(p + "/") ? 0 : ev.from.indexOf("/" + p + "/") + 1;
    const rest = ev.from.slice(at + p.length + 1);
    to = ev.to.endsWith("/" + rest) ? ev.to.slice(0, -rest.length) : path.posix.dirname(ev.to) + "/";
  }
  for (let hop = 0; hop < 10 && !exists(to); hop++) {
    const plain = to.replace(/\/$/, "");
    const next = events.find((e) => e.time >= ev.time && e !== ev &&
      (ref.isDir ? e.from.startsWith(plain + "/") : e.from === plain));
    if (!next) break;
    if (!next.to) return { kind: "deleted", sha: next.sha, time: next.time, subject: next.subject, via: to };
    ev = next;
    to = ref.isDir ? path.posix.dirname(next.to) + "/" : next.to;
  }
  return { kind: "renamed", to, sha: ev.sha, time: ev.time, subject: ev.subject };
}

export function analyze({
  cwd = process.cwd(),
  docs: docArgs = [],
  changed = null,
  minLines = DEFAULTS.minLines,
  minShare = DEFAULTS.minShare,
} = {}) {
  const root = repoRoot(cwd);
  if (!root) throw new UsageError("not inside a git repository");
  const files = listFiles(root);
  const fileSet = new Set(files);
  const docPaths = pickDocs(root, cwd, files, docArgs);
  const resolve = makeResolver(root, files);
  const countLines = lineCounter(root);

  const result = {
    root,
    mode: changed ? "changed" : "drift",
    shallow: isShallow(root),
    options: { minLines, minShare },
    docs: [],
    summary: { docs: docPaths.length, sections: 0, refs: 0, skipped: 0, ambiguous: 0, dead: 0, drifted: 0, touched: 0, touchedUnedited: 0 },
  };

  const wanted = new Set();
  for (const docPath of docPaths) {
    const text = fs.readFileSync(path.join(root, docPath), "utf8");
    const lines = text.split(/\r?\n/);
    const blame = blameLines(root, docPath);
    const docDir = path.posix.dirname(docPath) === "." ? "" : path.posix.dirname(docPath);
    const doc = { path: docPath, tracked: !!blame, sections: [] };

    for (const s of parseMarkdown(text)) {
      const edit = sectionEdit(blame, s, lines);
      const section = {
        title: s.title, level: s.level, line: s.line, endLine: s.endLine,
        editedAt: edit.time, editedIn: edit.sha, refs: [],
      };
      const byTarget = new Map();
      for (const r of s.refs) {
        const ref = normalizeRef(r.raw);
        if (!ref) continue;
        const res = resolve(ref, docDir, r.source);
        if (res.status === "skip") {
          result.summary.skipped++;
          continue;
        }
        const key = res.target;
        if (byTarget.has(key)) continue;
        const entry = { raw: r.raw, target: res.target, line: r.line, source: r.source, status: res.status, files: res.files, ref };
        if (res.status === "ambiguous") entry.matches = res.matches;
        byTarget.set(key, entry);
        if (res.status === "ok") res.files.forEach((f) => wanted.add(f));
      }
      section.refs = [...byTarget.values()];
      doc.sections.push(section);
    }
    result.docs.push(doc);
  }

  const allRefs = result.docs.flatMap((d) => d.sections.flatMap((s) => s.refs));
  const dead = allRefs.filter((r) => r.status === "dead");
  if (dead.length) {
    const events = removals(root);
    const exists = (p) => (p.endsWith("/") ? files.some((f) => f.startsWith(p)) : fileSet.has(p));
    for (const r of dead) r.suggestion = whereDidItGo(r.ref, r.target, events, exists);
  }

  if (changed) {
    const base = mergeBase(root, changed);
    result.base = changed;
    result.mergeBase = base;
    const changedSet = new Set(changedFiles(root, base));
    for (const doc of result.docs) {
      const ranges = changedRanges(root, base, doc.path);
      for (const s of doc.sections) {
        s.editedInChange = ranges.some(([a, b]) => a <= s.endLine && b >= s.line);
        for (const r of s.refs) {
          if (r.status !== "ok") continue;
          const hit = r.files.filter((f) => changedSet.has(f) && f !== doc.path && !DOC_FILE.test(f));
          if (!hit.length) continue;
          // A section that names the file is a claim about that file. One
          // that names a whole folder is usually a rule for everything in it,
          // which a single edit rarely makes untrue: show it, don't count it.
          if (isGroupRef(r)) r.changedInGroup = hit;
          else r.changed = hit;
        }
        s.touched = s.refs.some((r) => r.changed);
      }
    }
  } else {
    const history = fileHistory(root, [...wanted]);
    for (const doc of result.docs) {
      for (const s of doc.sections) {
        for (const r of s.refs) {
          if (r.status !== "ok" || !r.files.length) continue;
          const files = driftFiles(r.files, s.editedAt, history, isGroupRef(r));
          const d = measureDrift(files, s.editedAt, history, countLines);
          if (!d) continue;
          r.drift = d;
          r.drifted = d.added + d.deleted >= minLines && d.share >= minShare;
        }
        s.drifted = s.refs.some((r) => r.drifted);
      }
    }
  }

  for (const doc of result.docs) {
    for (const s of doc.sections) {
      result.summary.sections++;
      result.summary.refs += s.refs.length;
      result.summary.ambiguous += s.refs.filter((r) => r.status === "ambiguous").length;
      result.summary.dead += s.refs.filter((r) => r.status === "dead").length;
      if (s.drifted) result.summary.drifted++;
      if (s.touched) {
        result.summary.touched++;
        if (!s.editedInChange) result.summary.touchedUnedited++;
      }
      // The parsed ref and full file lists were working state; keep the
      // output small.
      for (const r of s.refs) {
        delete r.ref;
        r.fileCount = r.files.length;
        delete r.files;
      }
    }
  }
  return result;
}
