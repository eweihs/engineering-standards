import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const hook = join(import.meta.dirname, "check-on-stop.js");

// A check that fails when another one is running, and logs each run. Its
// files live outside the repository, so they do not change the working tree.
const CHECK = `node -e '
const fs = require("node:fs");
const { join } = require("node:path");
const busy = join(process.env.RUNS, "busy");
try { fs.writeFileSync(busy, "", { flag: "wx" }); } catch { console.log("overlap"); process.exit(1); }
fs.appendFileSync(join(process.env.RUNS, "log"), "run\\n");
setTimeout(() => { fs.unlinkSync(busy); process.exit(Number(process.env.EXIT ?? 0)); }, 1000);
'`;

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "check-on-stop-"));
  const repo = join(root, "repo");
  const runs = join(root, "runs");
  execFileSync("git", ["init", "--quiet", repo]);
  execFileSync("mkdir", [runs]);
  writeFileSync(join(repo, "file.txt"), "content\n");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "add", "--all");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "-m",
    "init",
  );
  const runCount = () =>
    existsSync(join(runs, "log"))
      ? readFileSync(join(runs, "log"), "utf8").split("\n").filter(Boolean).length
      : 0;
  return { root, repo, runs, git, runCount };
};

const runHook = (dir, runs, env = {}) =>
  new Promise((resolve) => {
    const child = spawn("node", [hook, CHECK], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, RUNS: runs, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end("{}");
  });

test("a stop in the same checkout waits for the running check and skips the tree it passed", async () => {
  const { repo, runs, runCount } = setup();

  const results = await Promise.all([runHook(repo, runs), runHook(repo, runs)]);

  assert.deepEqual(
    results.map((result) => result.status),
    [0, 0],
  );
  assert.equal(runCount(), 1);
});

test("checks in two worktrees of one repository run one after the other", async () => {
  const { root, repo, runs, git, runCount } = setup();
  const other = join(root, "other");
  git("worktree", "add", "--quiet", other);

  const results = await Promise.all([runHook(repo, runs), runHook(other, runs)]);

  assert.deepEqual(
    results.map((result) => result.status),
    [0, 0],
  );
  assert.equal(runCount(), 2);
});

test("a lock left by a process that is gone is taken over", async () => {
  const { repo, runs, git, runCount } = setup();
  const deadPid = spawnSync("node", ["-e", ""]).pid;
  writeFileSync(
    join(repo, git("rev-parse", "--git-common-dir"), "engineering-standards-check.lock"),
    String(deadPid),
  );

  const result = await runHook(repo, runs);

  assert.equal(result.status, 0);
  assert.equal(runCount(), 1);
});

test("a stop lets the agent stop unchecked when another check outlasts the wait", async () => {
  const { repo, runs, git, runCount } = setup();
  writeFileSync(
    join(repo, git("rev-parse", "--git-common-dir"), "engineering-standards-check.lock"),
    String(process.pid),
  );

  const result = await runHook(repo, runs, { CHECK_ON_STOP_WAIT_SECONDS: "1" });

  assert.equal(result.status, 0);
  assert.match(
    JSON.parse(result.stdout).systemMessage,
    new RegExp(`Another check \\(pid ${process.pid}\\)`),
  );
  assert.equal(runCount(), 0);
});

test("a failing check releases the lock for the next stop", async () => {
  const { repo, runs, git } = setup();
  const lock = join(repo, git("rev-parse", "--git-common-dir"), "engineering-standards-check.lock");

  const result = await runHook(repo, runs, { EXIT: "1" });

  assert.equal(result.status, 2);
  assert.equal(existsSync(lock), false);
});
