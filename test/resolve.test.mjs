import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeRef, makeResolver, globToRegExp } from "../src/resolve.mjs";

test("normalizeRef keeps paths and strips line numbers and anchors", () => {
  const cases = {
    "src/lib/a.ts": "src/lib/a.ts",
    "src/lib/a.ts:42": "src/lib/a.ts",
    "src/lib/a.ts:42-60": "src/lib/a.ts",
    "docs/guide.md#setup": "docs/guide.md",
    "./scripts/run.mjs": "scripts/run.mjs",
    "lib/a.ts": "lib/a.ts",
    ".env.local": ".env.local",
    "src/app/(marketing)/audit/": "src/app/(marketing)/audit/",
    "src/app/[id]/page.tsx": "src/app/[id]/page.tsx",
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(normalizeRef(raw)?.path, want, raw);
  assert.equal(normalizeRef("@/lib/a").alias, true);
  assert.equal(normalizeRef("@/lib/a").path, "lib/a");
  assert.equal(normalizeRef("src/lib/beacon-*.ts").isGlob, true);
  assert.equal(normalizeRef("scripts/brain/").isDir, true);
});

test("normalizeRef rejects things that aren't paths", () => {
  for (const raw of [
    "fetchAllRows()", "table:reviews", "service:openai", "/api/cron/x", "/demo", "npm run build",
    "https://example.com/a", "core.autocrlf=true", "gpt-4o-mini", "--evergreen", "{ error }",
    "<thing>", "$HOME/x", "C:\\Users\\x", "#anchor", "zinc-*", ".from()", "",
  ]) {
    assert.equal(normalizeRef(raw), null, raw);
  }
});

test("globToRegExp", () => {
  assert.ok(globToRegExp("src/lib/beacon-*.ts").test("src/lib/beacon-rank.ts"));
  assert.ok(!globToRegExp("src/lib/beacon-*.ts").test("src/lib/x/beacon-rank.ts"));
  assert.ok(globToRegExp("src/app/api/cron/**").test("src/app/api/cron/a/route.ts"));
  assert.ok(globToRegExp("lib/*.ts", { anyPrefix: true }).test("src/lib/a.ts"));
});

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rulerot-resolve-"));
  for (const f of files) {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), "x\n");
  }
  return { dir, resolve: makeResolver(dir, files), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("resolver: exact, shorthand, folders, globs, links relative to the doc", () => {
  const fx = fixture([
    "src/lib/plans.ts", "src/lib/beacon-a.ts", "src/lib/beacon-b.ts",
    "src/app/(marketing)/audit/page.tsx", "docs/guide.md", "docs/sub/other.md",
  ]);
  try {
    const r = (raw, source = "code", docDir = "") => fx.resolve(normalizeRef(raw), docDir, source);
    assert.deepEqual(r("src/lib/plans.ts"), { status: "ok", target: "src/lib/plans.ts", files: ["src/lib/plans.ts"] });
    assert.equal(r("lib/plans.ts").target, "src/lib/plans.ts");
    assert.equal(r("plans.ts").target, "src/lib/plans.ts");
    assert.equal(r("@/lib/plans").target, "src/lib/plans.ts"); // import specifiers leave off the extension
    assert.equal(r("src/lib/plans").target, "src/lib/plans.ts");
    assert.equal(r("@/lib/gone").status, "dead");
    assert.deepEqual(r("src/lib/beacon-*.ts").files, ["src/lib/beacon-a.ts", "src/lib/beacon-b.ts"]);
    assert.deepEqual(r("src/app/(marketing)/audit/").files, ["src/app/(marketing)/audit/page.tsx"]);
    assert.equal(r("src/lib").target, "src/lib/");
    assert.equal(r("sub/other.md", "link", "docs").target, "docs/sub/other.md");
    assert.equal(r("../src/lib/plans.ts", "link", "docs").target, "src/lib/plans.ts");
  } finally {
    fx.done();
  }
});

test("resolver: reports dead paths but stays quiet about non-paths", () => {
  const fx = fixture(["src/lib/plans.ts", "src/a/index.ts", "src/b/index.ts"]);
  try {
    const r = (raw) => fx.resolve(normalizeRef(raw), "", "code").status;
    assert.equal(r("src/lib/gone.ts"), "dead");
    assert.equal(r("lib/gone.ts"), "dead"); // has an extension: clearly meant a file
    assert.equal(r("src/gone/"), "dead");
    assert.equal(r("and/or"), "skip");
    assert.equal(r("owner/repo"), "skip");
    assert.equal(r("www.example.com/pricing"), "skip");
    assert.equal(r("path/to/file.ts"), "skip");
    assert.equal(r("nothing.ts"), "skip");
    assert.equal(r("index.ts"), "ambiguous");
  } finally {
    fx.done();
  }
});
