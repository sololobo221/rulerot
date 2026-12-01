// Decides whether a piece of inline code or a link is a path into the repo,
// and if so which files it means.
//
// The hard part is not flagging things that were never paths. A reference is
// only reported dead when it clearly meant a file here: it has a slash and
// either starts at a real top-level folder, has a file extension, or ends in
// a slash. So `and/or`, `@scope/pkg`, `owner/repo` and `example.com/x` stay
// quiet, while `src/lib/gone.ts` and `lib/old.ts` don't.

import fs from "node:fs";
import path from "node:path";

const EXT = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i; // table:x, service:x, mailto:, C:\
const NOT_A_PATH = /[\s<>{}$|;=,"'`!^%\\]/;
const HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,12}$/i;
const PLACEHOLDER = /(^|\/)(path\/to|foo|bar|baz|example|your[-_][^/]*|my[-_][^/]*)(\/|\.|$)/i;
// How many files a shorthand like `lib/plans.ts` may match before it's too
// vague to check. A bare filename must match exactly one.
const MAX_SUFFIX_MATCHES = 3;
// Import specifiers leave the extension off: `@/lib/plans` is src/lib/plans.ts.
const IMPORT_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

export function normalizeRef(raw) {
  let s = String(raw).trim().replace(/^`+|`+$/g, "").trim();
  if (!s || NOT_A_PATH.test(s) || s.includes("://")) return null;
  let alias = false;
  if (s.startsWith("@/")) {
    s = s.slice(2);
    alias = true;
  }
  if (SCHEME.test(s)) return null;
  if (s.startsWith("/") || s.startsWith("-") || s.startsWith("#") || s.startsWith("~")) return null;
  s = s.replace(/#.*$/, ""); // #L12, #heading
  s = s.replace(/:\d+(?::\d+)?(?:-\d+)?$/, ""); // file.ts:42, file.ts:42-60
  s = s.replace(/[.,:;]+$/, "");
  const open = (s.match(/\(/g) || []).length;
  const shut = (s.match(/\)/g) || []).length;
  if (shut > open) s = s.replace(/\)+$/, "");
  if (s.endsWith("()")) return null; // fetchAllRows()
  s = s.replace(/^(\.\/)+/, "");
  if (!s || s === "." || s === "..") return null;
  const isDir = s.endsWith("/");
  const isGlob = /[*?]/.test(s);
  const bare = s.replace(/\/$/, "");
  if (!s.includes("/") && !EXT.test(bare)) return null;
  return { path: s, isDir, isGlob, alias, hasExt: EXT.test(bare) };
}

export function globToRegExp(glob, { anyPrefix = false } = {}) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") i++;
        re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  if (glob.endsWith("/")) re += ".*";
  return new RegExp(`^${anyPrefix ? "(?:.*/)?" : ""}${re}$`);
}

export function makeResolver(root, files) {
  const fileSet = new Set(files);
  const topLevel = new Set(files.map((f) => f.split("/")[0]));
  try {
    for (const e of fs.readdirSync(root)) topLevel.add(e);
  } catch {}

  const under = (dir) => {
    const prefix = dir + "/";
    return files.filter((f) => f.startsWith(prefix));
  };
  const existsOnDisk = (rel) => {
    try {
      return fs.existsSync(path.join(root, rel));
    } catch {
      return false;
    }
  };

  const tryBase = (base, ref) => {
    if (ref.isGlob) {
      const re = globToRegExp(base);
      const hits = files.filter((f) => re.test(f));
      return hits.length ? { target: base, files: hits } : null;
    }
    const plain = base.replace(/\/$/, "");
    if (!ref.isDir && fileSet.has(plain)) return { target: plain, files: [plain] };
    if (!ref.isDir && !ref.hasExt) {
      for (const ext of IMPORT_EXTS) {
        if (fileSet.has(plain + ext)) return { target: plain + ext, files: [plain + ext] };
      }
    }
    const inside = under(plain);
    if (inside.length) return { target: plain + "/", files: inside };
    // Exists but git doesn't track it (.env.local, a build folder): it's
    // there, so not dead, and it has no history to drift against.
    if (existsOnDisk(plain)) return { target: base, files: [] };
    return null;
  };

  // `lib/plans.ts` written for `src/lib/plans.ts`, which docs do constantly.
  const trySuffix = (ref) => {
    const s = ref.path.replace(/\/$/, "");
    if (ref.isGlob) {
      const re = globToRegExp(ref.path, { anyPrefix: true });
      const hits = files.filter((f) => re.test(f));
      return hits.length ? { target: ref.path, files: hits } : null;
    }
    const limit = s.includes("/") ? MAX_SUFFIX_MATCHES : 1;
    if (!ref.isDir) {
      const hits = files.filter((f) => f.endsWith("/" + s) ||
        (!ref.hasExt && IMPORT_EXTS.some((ext) => f.endsWith("/" + s + ext))));
      if (hits.length && hits.length <= limit) {
        return { target: hits.length === 1 ? hits[0] : ref.path, files: hits };
      }
      if (hits.length > limit) return { ambiguous: hits.length };
    }
    const dirs = new Set();
    for (const f of files) {
      const at = f.indexOf("/" + s + "/");
      if (at >= 0) dirs.add(f.slice(0, at + 1 + s.length));
    }
    if (dirs.size && dirs.size <= limit) {
      const hits = [...dirs].flatMap((d) => under(d));
      return { target: dirs.size === 1 ? [...dirs][0] + "/" : ref.path, files: hits };
    }
    if (dirs.size > limit) return { ambiguous: dirs.size };
    return null;
  };

  const looksDead = (ref) => {
    const p = ref.path.replace(/^(\.\.\/)+/, "");
    if (!p.includes("/")) return false; // a bare `name.ts` may just be an example
    const first = p.split("/")[0];
    if (!first.startsWith(".") && HOSTNAME.test(first)) return false;
    if (PLACEHOLDER.test(p)) return false;
    return topLevel.has(first) || ref.hasExt || ref.isDir || ref.alias;
  };

  return function resolve(ref, docDir, source) {
    const bases = [];
    const joined = docDir ? path.posix.normalize(path.posix.join(docDir, ref.path)) + (ref.isDir ? "/" : "") : null;
    const asIs = path.posix.normalize(ref.path) + (ref.isDir && !ref.path.endsWith("/") ? "/" : "");
    // Links are relative to the doc; inline code is usually relative to the
    // repo root. Try the likelier one first.
    if (source === "link") bases.push(joined, asIs);
    else bases.push(asIs, joined);
    const seen = new Set();
    for (const b of bases) {
      if (!b || seen.has(b) || b.startsWith("../") || b === "..") continue;
      seen.add(b);
      const hit = tryBase(b, ref);
      if (hit) return { status: "ok", ...hit };
    }
    const suffix = trySuffix(ref);
    if (suffix?.ambiguous) return { status: "ambiguous", target: ref.path, files: [], matches: suffix.ambiguous };
    if (suffix) return { status: "ok", ...suffix };
    if (looksDead(ref)) return { status: "dead", target: ref.path, files: [] };
    return { status: "skip", target: ref.path, files: [] };
  };
}
