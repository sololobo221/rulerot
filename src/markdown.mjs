// Splits a markdown file into sections (one per heading) and pulls out every
// place a section points at code: inline `code`, [links](path), and
// brain-map style `on:` / `steps:` pin lines. Fenced code blocks are skipped;
// they hold commands and examples, not claims about where code lives.

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/;
const PIN = /^\s*(on|steps):\s*(.+)$/i;
const CODE_SPAN = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;
const LINK = /!?\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

export function parseMarkdown(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let cur = { title: "(top of file)", level: 0, line: 1, endLine: 0, refs: [] };
  let fence = null;

  const close = (end) => {
    cur.endLine = end;
    sections.push(cur);
  };

  lines.forEach((line, i) => {
    const n = i + 1;
    if (fence) {
      const f = line.match(FENCE);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
      return;
    }
    const f = line.match(FENCE);
    if (f) {
      fence = f[1];
      return;
    }
    const h = line.match(HEADING);
    if (h) {
      close(n - 1);
      cur = { title: (h[2] || "").trim() || "(untitled)", level: h[1].length, line: n, endLine: n, refs: [] };
    }
    extractRefs(line, n, cur.refs);
  });
  close(lines.length);

  // Drop an empty preamble (a file that starts with its first heading).
  return sections.filter((s) => s.level > 0 || s.endLine >= s.line && s.refs.length + countText(lines, s) > 0);
}

function countText(lines, s) {
  let n = 0;
  for (let i = s.line - 1; i < s.endLine; i++) if (lines[i]?.trim()) n++;
  return n;
}

export function extractRefs(line, n, out) {
  const pin = line.match(PIN);
  if (pin) {
    for (const raw of pin[2].split(/\s*(?:,|→|->)\s*/)) {
      if (raw.trim()) out.push({ raw: raw.trim(), line: n, source: "pin" });
    }
    return;
  }
  let rest = line;
  for (const m of line.matchAll(CODE_SPAN)) {
    out.push({ raw: m[2].trim(), line: n, source: "code" });
    rest = rest.replace(m[0], " ".repeat(m[0].length));
  }
  // Links inside code spans aren't links, so scan what's left.
  for (const m of rest.matchAll(LINK)) {
    out.push({ raw: m[1], line: n, source: "link" });
  }
}
