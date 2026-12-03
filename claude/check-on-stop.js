#!/usr/bin/env node
// Claude Code Stop hook. Blocks the agent from finishing while the project's
// check fails, and feeds the failure back to it.
//
// Usage in .claude/settings.json: node <this file> [command]
// The command defaults to `npm run check`.
//
// One check runs at a time per repository, worktrees included: a stop that
// finds another check running waits for it, then checks the tree again.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// After this many failed attempts in a row the agent may stop, so a check it
// cannot fix does not loop forever.
const MAX_ATTEMPTS = 3;
const OUTPUT_LINES = 80;
// How long a stop waits for another check before it lets the agent stop
// unchecked. The hook's timeout must cover this wait plus one check.
const WAIT_SECONDS = Number(process.env.CHECK_ON_STOP_WAIT_SECONDS ?? 300);
const POLL_MS = 1000;

const command = process.argv.slice(2).join(" ") || "npm run check";

const readInput = () => {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    // No input, such as a manual run: treat it as a fresh stop.
    return {};
  }
};

const git = (args, env = {}) =>
  execFileSync("git", args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

const gitPath = (name) => {
  try {
    return git(["rev-parse", "--git-path", name]);
  } catch {
    // Not a git repository: run the check every time.
    return null;
  }
};

// One hash for everything in the working tree that git does not ignore,
// taken through a scratch index so the real index stays untouched.
const hashWorkingTree = () => {
  const index = gitPath("index");
  const scratch = gitPath("engineering-standards-check.index");
  if (!index || !scratch) return null;

  try {
    if (existsSync(index)) copyFileSync(index, scratch);
    git(["add", "--all"], { GIT_INDEX_FILE: scratch });
    return git(["write-tree"], { GIT_INDEX_FILE: scratch });
  } catch {
    return null;
  }
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
};

const readLock = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

// The lock lives in the repository's common git directory, so worktrees of
// one repository share it: their checks can still collide on fixed ports or
// other resources outside the worktree. It holds the holder's pid, so a lock
// left by a killed hook is taken over.
const acquireLock = async () => {
  let commonDir;
  try {
    commonDir = git(["rev-parse", "--git-common-dir"]);
  } catch {
    // Not a git repository: nothing to share a lock through.
    return { acquired: true };
  }
  const file = join(commonDir, "engineering-standards-check.lock");
  const deadline = Date.now() + WAIT_SECONDS * 1000;

  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      process.on("exit", () => {
        if (readLock(file) === String(process.pid)) unlinkSync(file);
      });
      return { acquired: true };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }

    const holder = readLock(file);
    if (holder !== null && !isAlive(Number(holder))) {
      // Only remove the lock that was read, not one another stop just took.
      if (readLock(file) === holder) unlinkSync(file);
      continue;
    }
    if (Date.now() >= deadline) return { acquired: false, holder };
    await sleep(POLL_MS);
  }
};

const readState = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // No state yet, or an unreadable file: start over.
    return {};
  }
};

const input = readInput();
process.chdir(process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd());

const lock = await acquireLock();
if (!lock.acquired) {
  const message = `Another check (pid ${lock.holder}) was still running after ${WAIT_SECONDS} seconds, so \`${command}\` did not run. The agent stopped unchecked.`;
  process.stdout.write(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}

const stateFile = gitPath("engineering-standards-check.json");
const state = stateFile ? readState(stateFile) : {};
const saveState = (next) => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(next));
};

const tree = hashWorkingTree();

// Nothing changed since the last passing check.
if (tree && state.passed === tree) process.exit(0);

// `stop_hook_active` is true when the agent is continuing because this hook
// blocked it; otherwise this is a new stop and the count starts again.
const attempts = input.stop_hook_active ? (state.attempts ?? 0) : 0;

if (attempts >= MAX_ATTEMPTS) {
  saveState({ ...state, attempts: 0 });
  const message = `\`${command}\` still fails after ${MAX_ATTEMPTS} attempts. The agent stopped with a failing check.`;
  process.stdout.write(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}

const result = spawnSync(command, { shell: true, encoding: "utf8" });

if (result.status === 0) {
  saveState({ passed: tree, attempts: 0 });
  process.exit(0);
}

saveState({ ...state, attempts: attempts + 1 });

const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd().split("\n");
console.error(
  [
    `\`${command}\` failed. Fix the cause, then finish. Do not weaken or skip a check to make it pass.`,
    "",
    ...output.slice(-OUTPUT_LINES),
  ].join("\n"),
);
process.exit(2);
