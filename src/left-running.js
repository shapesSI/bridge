"use strict";

// The commands a coding agent has running: which are servers, and their end.
//
// An agent answers and leaves a command running for one of two reasons: it
// waits for it (tests, a build) and goes on when that ends, or the command is
// meant to stay on (a page server). Claude Code doesn't say which. A server
// listens on a port, the others don't.

const { execFile } = require("node:child_process");

const SHELL = /^\S*\b(?:ba|z|da|k|fi)?sh\b.* -\w*c /;

function run(file, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => resolve({ missing: error?.code === "ENOENT", stdout: stdout || "" }));
  });
}

function seconds(elapsed) { // [[days-]hours:]minutes:seconds
  const [clock, days = 0] = elapsed.split("-").reverse();
  return clock.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86400;
}

async function listening(pids) {
  const { missing, stdout } = await run("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-Fp"]);
  if (!missing) return new Set([...stdout.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])));
  return new Set([...(await run("ss", ["-ltnpH"])).stdout.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1])));
}

// Claude Code gives each command a shell in a process group of its own. Oldest first.
async function commands(pid, timeout) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,pgid=,etime=,command="], timeout);
  const rows = stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, id, parent, group, elapsed, command]) => ({ id: Number(id), parent: Number(parent), group: Number(group), age: seconds(elapsed), command }));
  const shells = rows.filter((row) => row.parent === pid && row.group === row.id && SHELL.test(row.command))
    .sort((a, b) => b.age - a.age || a.id - b.id);
  return { rows, shells };
}

/**
 * The commands process `pid` has running, as a function that ends them. Stop
 * closes the agent's own process group, and the agent ends its commands on the
 * way out. One that is slow to react is killed before it could, and a server it
 * had started would stay on with nobody left to end it.
 */
async function commandsToEnd(pid, { platform = process.platform } = {}) {
  if (platform === "win32" || !pid) return async () => {}; // There the job object ends them all.
  const { shells } = await commands(pid, 1500);
  const signal = (name) => shells.filter(({ id }) => { try { process.kill(-id, name); return true; } catch { return false; } }).length;
  return async () => {
    if (!signal("SIGTERM")) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
    signal("SIGKILL");
  };
}

/**
 * For each of the `count` commands process `pid` left running, oldest first:
 * whether it is a server. Null when that can't be told: on Windows, or when the
 * processes don't add up, for example because another command just runs.
 */
async function servers(pid, count, { platform = process.platform } = {}) {
  if (platform === "win32" || !count) return null;
  const { rows, shells } = await commands(pid);
  if (shells.length !== count) return null;
  const members = shells.map((shell) => {
    const ids = new Set(rows.filter((row) => row.group === shell.id).map((row) => row.id));
    for (let size = 0; size !== ids.size;) { size = ids.size; for (const row of rows) if (ids.has(row.parent)) ids.add(row.id); }
    return ids;
  });
  const open = await listening(members.flatMap((ids) => [...ids]));
  return members.map((ids) => [...ids].some((id) => open.has(id)));
}

module.exports = { servers, commandsToEnd };
