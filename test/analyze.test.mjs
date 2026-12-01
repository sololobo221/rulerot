import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo, lines, findRef, findSection } from "./helpers.mjs";
import { analyze } from "../src/analyze.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "rulerot.mjs");

function withRepo(fn) {
  return () => {
    const repo = makeRepo();
    try {
      fn(repo);
    } finally {
      repo.cleanup();
    }
  };
}

test("finds CLAUDE.md and AGENTS.md by default", withRepo((repo) => {
  repo.write("CLAUDE.md", "# A\n`src/a.ts`\n");
  repo.write("pkg/AGENTS.md", "# B\n`src/a.ts`\n");
  repo.write("README.md", "# C\n`src/a.ts`\n");
  repo.write("src/a.ts", lines(3));
  repo.commit("init");
  const r = analyze({ cwd: repo.dir });
  assert.deepEqual(r.docs.map((d) => d.path).sort(), ["CLAUDE.md", "pkg/AGENTS.md"]);
}));

test("a renamed file is dead, with where it went", withRepo((repo) => {
  repo.write("src/lib/old.ts", lines(20, "old"));
  repo.write("CLAUDE.md", "# Rules\nSee `src/lib/old.ts` and its shorthand `lib/old.ts`.\n");
  repo.commit("init");
  repo.git("mv", "src/lib/old.ts", "src/lib/new.ts");
  repo.commit("rename");
  const r = analyze({ cwd: repo.dir });
  const full = findRef(r, "src/lib/old.ts").ref;
  assert.equal(full.status, "dead");
  assert.equal(full.suggestion.kind, "renamed");
  assert.equal(full.suggestion.to, "src/lib/new.ts");
  assert.equal(findRef(r, "lib/old.ts").ref.suggestion.to, "src/lib/new.ts");
  assert.equal(r.summary.dead, 2);
}));

test("a deleted file is dead, with the commit that deleted it", withRepo((repo) => {
  repo.write("src/gone.ts", lines(5));
  repo.write("CLAUDE.md", "# Rules\n`src/gone.ts`\n");
  repo.commit("init");
  repo.git("rm", "-q", "src/gone.ts");
  repo.commit("remove gone");
  const ref = findRef(analyze({ cwd: repo.dir }), "src/gone.ts").ref;
  assert.equal(ref.suggestion.kind, "deleted");
  assert.equal(ref.suggestion.subject, "remove gone");
}));

test("drift: code that changed a lot since the section was edited", withRepo((repo) => {
  repo.write("src/a.ts", lines(20, "a"));
  repo.write("src/b.ts", lines(20, "b"));
  repo.write("CLAUDE.md", "# About A\nSee `src/a.ts`.\n\n# About B\nSee `src/b.ts`.\n");
  repo.commit("init");
  repo.append("src/a.ts", lines(60, "more"));
  repo.commit("grow a");
  repo.append("src/b.ts", "one more\n");
  repo.commit("touch b");

  let r = analyze({ cwd: repo.dir });
  const a = findRef(r, "src/a.ts").ref;
  assert.equal(a.drifted, true);
  assert.equal(a.drift.commits, 1);
  assert.equal(a.drift.added, 60);
  assert.equal(a.drift.latest.subject, "grow a");
  assert.equal(findRef(r, "src/b.ts").ref.drifted, false); // 1 line: below the thresholds
  assert.equal(r.summary.drifted, 1);

  // Editing the section resets its clock.
  repo.write("CLAUDE.md", "# About A\nSee `src/a.ts`, which now has more.\n\n# About B\nSee `src/b.ts`.\n");
  repo.commit("update doc");
  r = analyze({ cwd: repo.dir });
  assert.equal(findRef(r, "src/a.ts").ref.drift, undefined);
}));

test("drift: an uncommitted edit to the section counts as fresh", withRepo((repo) => {
  repo.write("src/a.ts", lines(20));
  repo.write("CLAUDE.md", "# A\n`src/a.ts`\n");
  repo.commit("init");
  repo.append("src/a.ts", lines(80, "new"));
  repo.commit("grow");
  repo.write("CLAUDE.md", "# A\n`src/a.ts` (updated)\n");
  assert.equal(findRef(analyze({ cwd: repo.dir }), "src/a.ts").ref.drift, undefined);
}));

test("drift: new files in a referenced folder don't count, edits to old ones do", withRepo((repo) => {
  repo.write("src/feature/one.ts", lines(20));
  repo.write("CLAUDE.md", "# Feature\nLives in `src/feature/`.\n");
  repo.commit("init");
  repo.write("src/feature/two.ts", lines(200));
  repo.commit("add two");
  let ref = findRef(analyze({ cwd: repo.dir }), "src/feature/").ref;
  assert.equal(ref.drift, undefined);

  repo.append("src/feature/one.ts", lines(40, "edit"));
  repo.commit("edit one");
  ref = findRef(analyze({ cwd: repo.dir }), "src/feature/").ref;
  assert.equal(ref.drifted, true);
  assert.deepEqual(ref.drift.topFiles.map((f) => f.file), ["src/feature/one.ts"]);
}));

test("drift: other docs growing isn't drift", withRepo((repo) => {
  repo.write("docs/guide.md", lines(10));
  repo.write("CLAUDE.md", "# Docs\nSee [the guide](docs/guide.md).\n");
  repo.commit("init");
  repo.append("docs/guide.md", lines(200, "more"));
  repo.commit("grow guide");
  const ref = findRef(analyze({ cwd: repo.dir }), "docs/guide.md").ref;
  assert.equal(ref.status, "ok");
  assert.equal(ref.drift, undefined);
}));

test("brain-map style pins resolve and skip non-file targets", withRepo((repo) => {
  repo.write("src/lib/geocoder.ts", lines(10));
  repo.write("docs/notes.md", "## The geocoder bills per lookup\non: service:geocoder, src/lib/geocoder.ts, /api/places\n\nBody.\n");
  repo.commit("init");
  const r = analyze({ cwd: repo.dir, docs: ["docs/notes.md"] });
  const s = findSection(r, "The geocoder bills per lookup");
  assert.deepEqual(s.refs.map((x) => [x.target, x.status]), [["src/lib/geocoder.ts", "ok"]]);
}));

test("--changed: sections that describe code changed on a branch", withRepo((repo) => {
  repo.write("src/a.ts", lines(10));
  repo.write("src/b.ts", lines(10));
  repo.write("src/feature/x.ts", lines(10));
  repo.write("CLAUDE.md", "# About A\n`src/a.ts`\n\n# About B\n`src/b.ts`\n\n# Feature\n`src/feature/`\n");
  repo.commit("init");
  repo.git("checkout", "-q", "-b", "work");
  repo.append("src/a.ts", "change\n");
  repo.append("src/feature/x.ts", "change\n");
  repo.commit("change a and the feature");

  let r = analyze({ cwd: repo.dir, changed: "main" });
  const a = findSection(r, "About A");
  assert.equal(a.touched, true);
  assert.equal(a.editedInChange, false);
  assert.deepEqual(a.refs[0].changed, ["src/a.ts"]);
  assert.equal(findSection(r, "About B").touched, false);
  // Folder mentions are shown but not counted.
  const feature = findSection(r, "Feature");
  assert.equal(feature.touched, false);
  assert.deepEqual(feature.refs[0].changedInGroup, ["src/feature/x.ts"]);
  assert.equal(r.summary.touchedUnedited, 1);

  // Uncommitted work counts too, and editing the section marks it handled.
  repo.write("CLAUDE.md", "# About A\n`src/a.ts` changed.\n\n# About B\n`src/b.ts`\n\n# Feature\n`src/feature/`\n");
  r = analyze({ cwd: repo.dir, changed: "main" });
  assert.equal(findSection(r, "About A").editedInChange, true);
  assert.equal(r.summary.touchedUnedited, 0);
}));

function cli(repo, args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [BIN, ...args], { cwd: repo.dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } }) };
  } catch (e) {
    return { code: e.status, out: String(e.stdout) + String(e.stderr) };
  }
}

test("cli: exit codes and json", withRepo((repo) => {
  repo.write("src/a.ts", lines(5));
  repo.write("CLAUDE.md", "# A\n`src/a.ts` and `src/missing.ts`\n");
  repo.commit("init");
  assert.equal(cli(repo, []).code, 0);
  const check = cli(repo, ["--check"]);
  assert.equal(check.code, 1);
  assert.match(check.out, /dead\s+src\/missing\.ts/);
  assert.equal(JSON.parse(cli(repo, ["--json"]).out).summary.dead, 1);
  assert.equal(cli(repo, ["nope.md"]).code, 2);
  assert.equal(cli(repo, ["--min-share", "2"]).code, 2);
}));

test("cli: a clean repo says so", withRepo((repo) => {
  repo.write("src/a.ts", lines(5));
  repo.write("CLAUDE.md", "# A\n`src/a.ts`\n");
  repo.commit("init");
  const { code, out } = cli(repo, ["--strict"]);
  assert.equal(code, 0);
  assert.match(out, /Nothing to report/);
}));
