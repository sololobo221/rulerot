// Throwaway git repos with a fake clock, so tests control which commit came
// first. Git runs with an empty global config: tests mustn't depend on (or
// trip over) whatever the machine running them has set.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const emptyConfig = path.join(os.tmpdir(), `rulerot-test-gitconfig-${process.pid}`);
fs.writeFileSync(emptyConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

export function makeRepo() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rulerot-")));
  let clock = Date.UTC(2026, 0, 1) / 1000;
  const git = (...args) => execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: `@${clock} +0000`, GIT_COMMITTER_DATE: `@${clock} +0000`,
    },
  });
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  return {
    dir,
    git,
    write(rel, text) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    },
    append(rel, text) {
      fs.appendFileSync(path.join(dir, rel), text);
    },
    commit(message) {
      clock += 86400;
      git("add", "-A");
      git("commit", "-q", "-m", message);
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const lines = (n, word = "line") => Array.from({ length: n }, (_, i) => `${word} ${i}`).join("\n") + "\n";

export function findRef(result, target) {
  for (const doc of result.docs) {
    for (const s of doc.sections) {
      for (const r of s.refs) if (r.target === target) return { doc, section: s, ref: r };
    }
  }
  return null;
}

export function findSection(result, title) {
  for (const doc of result.docs) for (const s of doc.sections) if (s.title === title) return s;
  return null;
}
