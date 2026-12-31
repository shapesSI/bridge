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

// `first`: a message that was taken and not used goes back in front of the others.
// The line starts at 1001, so there is always room before it.
function add(directory, agent, id, jobId, { first = false } = {}) {
  const target = folder(directory, agent, id);
  inFolder(target, () => {
    const line = waiting(directory, agent, id);
    const place = first && line.length ? line[0].place - 1 : (line.at(-1)?.place || 1000) + 1;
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

// The lock appears together with the number of its process, so nobody reads one
// that doesn't say yet whose it is.
function claim(file) {
  const own = `${file}.${crypto.randomUUID()}.new`;
  try {
    fs.writeFileSync(own, String(process.pid), { mode: 0o600, flag: "wx" });
    fs.linkSync(own, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally { fs.rmSync(own, { force: true }); }
}

const TAKEOVER_MS = 5000;

// Removes a lock whose process is gone (the computer shut down). Only one
// process at a time may do that to a lock: the one that gave this very file a
// second name. So a lock somebody took meanwhile is never removed.
function clearStale(file) {
  const fileId = (name) => { try { return fs.statSync(name, { bigint: true }).ino; } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
  const id = fileId(file);
  if (id === null) return;
  const mark = `${file}.${id}.stale`;
  try { fs.linkSync(file, mark); }
  catch (error) {
    if (error.code === "ENOENT") return;
    if (error.code !== "EEXIST") throw error;
    // Another process is doing it right now. One that died in that moment left its mark.
    try { if (Date.now() - fs.statSync(mark).ctimeMs > TAKEOVER_MS) fs.rmSync(mark, { force: true }); } catch { /* It is gone. */ }
    return;
  }
  try { if (!holder(mark) && fileId(file) === fileId(mark)) fs.rmSync(file, { force: true }); }
  finally { fs.rmSync(mark, { force: true }); }
}

// A lock file names the process that holds it.
function lock(file) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (claim(file)) return true;
    if (holder(file)) return false;
    clearStale(file);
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
