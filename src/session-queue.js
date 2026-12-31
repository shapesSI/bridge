"use strict";

// Messages waiting for a coding session that is working, in the order they
// were sent, and which process has the session open.
//
// One folder per session: an empty file per waiting message, named by its
// place in the order and its job, and `host` for the one supervisor that
// may run the session. The Bridge's server process adds messages; a supervisor
// takes them. Both can be gone and come back, so nothing lives only in memory.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const ENTRY = /^(\d{12})-([0-9a-f-]{36})$/;
const FOLDER = /^(claude|codex)-([0-9a-f-]{36})$/;

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Written before this computer last started: whatever process it names is gone,
// also when another program has that number by now.
function beforeStart(time) { return time < Date.now() - os.uptime() * 1000 - 5000; }

function folder(directory, agent, id) { return path.join(directory, "queue", `${agent}-${id}`); }

function names(directory) {
  try { return fs.readdirSync(directory); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return []; throw error; }
}

function waiting(directory, agent, id) {
  return names(folder(directory, agent, id)).map((name) => ENTRY.exec(name)).filter(Boolean)
    .map((match) => ({ place: Number(match[1]), jobId: match[2] })).sort((a, b) => a.place - b.place);
}

// A supervisor that ends removes the empty folder, perhaps between the two steps here.
function inFolder(target, work) {
  for (let attempt = 0; ; attempt++) {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    try { return work(); }
    catch (error) { if (error.code !== "ENOENT" || attempt >= 5) throw error; }
  }
}

function add(directory, agent, id, jobId) {
  const target = folder(directory, agent, id);
  inFolder(target, () => {
    const place = (waiting(directory, agent, id).at(-1)?.place || 0) + 1;
    fs.writeFileSync(path.join(target, `${String(place).padStart(12, "0")}-${jobId}`), "", { mode: 0o600, flag: "wx" });
  });
}

function remove(directory, agent, id, jobId) {
  const target = folder(directory, agent, id);
  for (const name of names(target)) if (ENTRY.exec(name)?.[2] === jobId) fs.rmSync(path.join(target, name), { force: true });
}

// A copy of a session (the person has the original open) takes over what waits for it.
function move(directory, agent, from, to) {
  for (const { jobId } of waiting(directory, agent, from)) { add(directory, agent, to, jobId); remove(directory, agent, from, jobId); }
}

// Every session that has messages waiting.
function sessions(directory) {
  return names(path.join(directory, "queue")).map((name) => FOLDER.exec(name)).filter(Boolean)
    .map(([, agent, id]) => ({ agent, id })).filter(({ agent, id }) => waiting(directory, agent, id).length);
}

// The process that wrote this lock file, if it can still be running.
function holder(file) {
  try {
    const pid = Number(fs.readFileSync(file, "utf8")) || null;
    return pid && !beforeStart(fs.statSync(file).mtimeMs) && alive(pid) ? pid : null;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// A lock file names the process that holds it. One left by a process that is
// gone (the computer shut down) is taken over; the rename makes sure that only
// the lock that was read is removed, never one somebody took meanwhile.
function lock(file) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" }); return true; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (holder(file)) return false;
    const stale = `${file}.${crypto.randomUUID()}.stale`;
    try { fs.renameSync(file, stale); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (holder(stale)) { try { fs.linkSync(stale, file); } catch {} }
    fs.rmSync(stale, { force: true });
  }
  return false;
}

function unlock(file) { if (holder(file) === process.pid) fs.rmSync(file, { force: true }); }

// The process that has this session open right now, or null.
function host(directory, agent, id) { return holder(path.join(folder(directory, agent, id), "host")); }

function open(directory, agent, id) {
  const target = folder(directory, agent, id);
  if (!inFolder(target, () => lock(path.join(target, "host")))) return false;
  endHandled(directory, agent, id);
  return true;
}

// Stop between two messages: the session's process ends, with what it left running.
function askToEnd(directory, agent, id) {
  if (host(directory, agent, id)) fs.writeFileSync(path.join(folder(directory, agent, id), "stop"), "", { mode: 0o600 });
}

function endAsked(directory, agent, id) { return fs.existsSync(path.join(folder(directory, agent, id), "stop")); }

// That Stop was for what ran until now, not for the message that comes next.
function endHandled(directory, agent, id) { fs.rmSync(path.join(folder(directory, agent, id), "stop"), { force: true }); }

function close(directory, agent, id) {
  const target = folder(directory, agent, id);
  endHandled(directory, agent, id);
  unlock(path.join(target, "host"));
  try { fs.rmdirSync(target); } catch { /* Messages wait there, or it is already gone. */ }
}

module.exports = { waiting, add, remove, move, sessions, lock, unlock, host, open, close, askToEnd, endAsked, endHandled, alive, beforeStart };
