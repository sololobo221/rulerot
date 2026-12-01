import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown } from "../src/markdown.mjs";

test("splits sections at headings and keeps a preamble with text", () => {
  const s = parseMarkdown("Intro with `src/a.ts`.\n\n# One\ntext\n## Two\nmore\n");
  assert.deepEqual(s.map((x) => [x.title, x.line, x.endLine]), [
    ["(top of file)", 1, 2],
    ["One", 3, 4],
    ["Two", 5, 7],
  ]);
});

test("drops an empty preamble", () => {
  const s = parseMarkdown("# Only\nbody\n");
  assert.deepEqual(s.map((x) => x.title), ["Only"]);
});

test("ignores fenced code blocks, including headings inside them", () => {
  const md = "# A\n```sh\n# not a heading\nnpm run `src/x.ts`\n```\nsee `src/y.ts`\n~~~\n`src/z.ts`\n~~~\n";
  const s = parseMarkdown(md);
  assert.equal(s.length, 1);
  assert.deepEqual(s[0].refs.map((r) => r.raw), ["src/y.ts"]);
});

test("collects inline code, links and pin lines", () => {
  const md = [
    "## Note",
    "on: src/lib/a.ts, table:reviews, src/lib/b-*.ts",
    "steps: cron:x → /api/y -> src/z.ts",
    "Read `lib/c.ts` and [the guide](docs/guide.md#setup) or ![img](img/a.png \"title\").",
    "A link in code is not a link: `[x](src/nope.ts)`.",
  ].join("\n");
  const [s] = parseMarkdown(md);
  assert.deepEqual(s.refs.map((r) => [r.raw, r.source]), [
    ["src/lib/a.ts", "pin"], ["table:reviews", "pin"], ["src/lib/b-*.ts", "pin"],
    ["cron:x", "pin"], ["/api/y", "pin"], ["src/z.ts", "pin"],
    ["lib/c.ts", "code"], ["docs/guide.md#setup", "link"], ["img/a.png", "link"],
    ["[x](src/nope.ts)", "code"],
  ]);
});

test("handles CRLF line endings", () => {
  const s = parseMarkdown("# A\r\nsee `src/a.ts`\r\n# B\r\n");
  assert.deepEqual(s.map((x) => [x.title, x.line]), [["A", 1], ["B", 3]]);
  assert.equal(s[0].refs[0].raw, "src/a.ts");
});
