"use strict";

// What an agent does in a session, step by step, for the person who watches it.
//
// One file per session. The process that runs the agent appends changes to
// steps; the Bridge's server reads them from a position on. A line is
//   {"id": "…", …fields}          a new step, or new values for its fields
//   {"id": "…", "add": {"text"}}  more text for a step that is being written
// and a step looks like
//   id, kind, state (running, done, failed, stopped, denied), at, ended_at,
//   parent (the helper that did it), and by kind:
//   message  text, job: what the agent was asked
//   text     text (Markdown), as it is written
//   thinking (that it thinks, never what)
//   command  title, command, output, background
//   edit     file, path, change, added, removed, patch [{old, new, lines}]
//   read, search, web, tool   title, detail, output
//   helper   title, now (its current step)
//   todo     items [{text, state}]
//   ask      request (as in `pending_requests`), job, step
//   end      job, error
//
// Commands, output and file contents are in here. They are for the computer's
// owner alone: never part of a status, an activity line or a log.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const FLUSH_MS = 100;
const MAX_FILE = 4 * 1024 * 1024; // Then it starts over with its last steps.
const MAX_STEPS = 200, MAX_SNAPSHOT = 400 * 1024, MAX_PAGE = 512 * 1024;
const MAX_TEXT = 40000, MAX_OUTPUT = 8000, MAX_COMMAND = 4000, MAX_PATCH_LINES = 400, MAX_LINE = 500;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000; // After its last step.
const HEAD = 46; // {"feed":"<uuid>"}\n

const start = (value, limit) => { const text = String(value ?? ""); return text.length > limit ? `${text.slice(0, limit)}…` : text; };
const tail = (value, limit) => { const text = String(value ?? ""); return text.length > limit ? `…${text.slice(-limit)}` : text; };
const now = () => new Date().toISOString();
const fileOf = (directory, agent, id) => path.join(directory, "live", `${agent}-${id}.jsonl`);

function apply(steps, change) {
  const { add, ...fields } = change;
  const step = { ...steps.get(change.id), ...fields };
  for (const [key, more] of Object.entries(add || {})) step[key] = start((step[key] || "") + more, MAX_TEXT);
  steps.set(change.id, step);
}

function fold(text) {
  const steps = new Map();
  for (const line of text.split("\n")) {
    let change;
    try { change = JSON.parse(line); } catch { continue; }
    if (typeof change?.id === "string") apply(steps, change);
  }
  return steps;
}

// The newest steps that fit.
function newest(steps) {
  const kept = [];
  let size = 0;
  for (const step of [...steps.values()].reverse()) {
    size += JSON.stringify(step).length;
    if (kept.length && (size > MAX_SNAPSHOT || kept.length >= MAX_STEPS)) break;
    kept.push(step);
  }
  return kept.reverse();
}

// --- Writing ----------------------------------------------------------------

function record(directory, agent, id) {
  const file = fileOf(directory, agent, id);
  let queued = [], timer = null, size = 0, broken = false;
  const write = () => {
    clearTimeout(timer);
    timer = null;
    if (!queued.length || broken) return;
    const lines = queued.map((change) => JSON.stringify(change)).join("\n") + "\n";
    queued = [];
    try {
      if (!size || size > MAX_FILE) begin();
      fs.appendFileSync(file, lines);
      size += Buffer.byteLength(lines);
    } catch { broken = true; } // A full disk, say. The work itself goes on.
  };
  function begin() {
    let before = "";
    try { before = fs.readFileSync(file, "utf8"); } catch { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); }
    if (before && before.length <= MAX_FILE) { size = Buffer.byteLength(before); return; }
    if (!before) prune(path.dirname(file));
    // A new feed: whoever reads the old one gets these steps as a fresh start.
    const text = [JSON.stringify({ feed: crypto.randomUUID() }), ...newest(fold(before)).map((step) => JSON.stringify(step))].join("\n") + "\n";
    fs.writeFileSync(`${file}.new`, text, { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
    size = Buffer.byteLength(text);
  }
  return {
    put(change) {
      const last = queued.at(-1);
      if (change.add && last?.id === change.id && last.add) for (const key of Object.keys(change.add)) last.add[key] = (last.add[key] || "") + change.add[key];
      else queued.push(change);
      timer ||= setTimeout(write, FLUSH_MS);
    },
    close: write,
  };
}

function prune(directory) {
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    try { if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true }); } catch { /* Another one's turn. */ }
  }
}

/** The session goes on in a copy, and whoever watches it goes on reading there. */
function copy(directory, agent, from, to) {
  try { fs.copyFileSync(fileOf(directory, agent, from), fileOf(directory, agent, to), fs.constants.COPYFILE_EXCL); } catch { /* Nothing to see yet. */ }
}

// --- Reading ----------------------------------------------------------------

/**
 * What changed since `after`, a cursor from an earlier read; without one, or
 * when that feed has started over, the newest steps (`reset`). Changes come
 * folded: one entry a step, with `add` only for text that goes on.
 */
function read(directory, agent, id, after) {
  let handle;
  try { handle = fs.openSync(fileOf(directory, agent, id), "r"); }
  catch (error) { if (error.code === "ENOENT") return { steps: [], cursor: null, reset: true }; throw error; }
  try {
    const { size } = fs.fstatSync(handle);
    const slice = (from, to) => { const bytes = Buffer.alloc(Math.max(0, to - from)); return bytes.subarray(0, fs.readSync(handle, bytes, 0, bytes.length, from)); };
    const feed = slice(0, HEAD).toString("utf8").slice(9, 45);
    const [, known, from] = /^([0-9a-f-]{36}):(\d{1,12})$/.exec(after || "") || [];
    const goesOn = known === feed && Number(from) >= HEAD && Number(from) <= size;
    const begin = goesOn ? Number(from) : HEAD;
    let bytes = slice(begin, goesOn ? Math.min(size, begin + MAX_PAGE) : size);
    bytes = bytes.subarray(0, bytes.lastIndexOf(10) + 1); // A line may be half written.
    const cursor = `${feed}:${begin + bytes.length}`;
    if (!goesOn) return { steps: newest(fold(bytes.toString("utf8"))), cursor, reset: true };
    const changes = new Map();
    for (const line of bytes.toString("utf8").split("\n")) {
      let change;
      try { change = JSON.parse(line); } catch { continue; }
      const before = changes.get(change.id);
      if (!before) { changes.set(change.id, change); continue; }
      const { add, ...fields } = change;
      Object.assign(before, fields);
      for (const [key, more] of Object.entries(add || {})) {
        if (key in before) before[key] += more; else before.add = { ...before.add, [key]: (before.add?.[key] || "") + more };
      }
      for (const key of Object.keys(before.add || {})) if (key in fields) delete before.add[key];
    }
    return { steps: [...changes.values()], cursor, reset: false };
  } finally { fs.closeSync(handle); }
}

// --- Claude Code --------------------------------------------------------------

const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCHES = new Set(["Grep", "Glob", "ToolSearch"]);
const HELPERS = new Set(["Agent", "Task"]);
const kindOf = (name) => (name === "Bash" ? "command" : EDITS.has(name) ? "edit" : name === "Read" ? "read" : SEARCHES.has(name) ? "search"
  : ["WebFetch", "WebSearch"].includes(name) ? "web" : HELPERS.has(name) ? "helper" : "tool");
const LISTS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
const TODO = { pending: "waiting", in_progress: "running", completed: "done" };

function patchOf(hunks, limit = MAX_PATCH_LINES) {
  const patch = [];
  let added = 0, removed = 0, left = limit;
  for (const hunk of Array.isArray(hunks) ? hunks : []) {
    const lines = Array.isArray(hunk?.lines) ? hunk.lines.map(String) : [];
    added += lines.filter((line) => line[0] === "+").length;
    removed += lines.filter((line) => line[0] === "-").length;
    if (left > 0 && lines.length) patch.push({ old: hunk.oldStart, new: hunk.newStart, lines: lines.slice(0, left).map((line) => start(line, MAX_LINE)) });
    left -= lines.length;
  }
  return { patch, added, removed, ...(left < 0 ? { cut: -left } : {}) };
}

function contentText(content) {
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
}

// The change as asked for. What came of it replaces this.
function planned(name, input) {
  const lines = (text, sign) => (text ? String(text).replace(/\n$/, "").split("\n").map((line) => sign + line) : []);
  const edits = name === "Write" ? [{ new_string: input.content }] : name === "MultiEdit" ? input.edits : [input];
  return patchOf((Array.isArray(edits) ? edits : []).map((item) => ({ lines: [...lines(item?.old_string, "-"), ...lines(item?.new_string ?? item?.new_source, "+")] })));
}

/** Turns what Claude Code streams into steps. `put` takes each change. */
function claudeSteps(put, { cwd } = {}) {
  const open = new Map(); // Steps that run: id -> { kind, background }.
  const writing = new Map(); // Who writes ("" or a helper) -> the blocks of its current message.
  const list = new Map(); // The to-do list, by its ids.
  const shown = (file) => {
    const inside = cwd && path.relative(cwd, String(file || ""));
    return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? inside : String(file || "");
  };
  const begin = (step) => { open.set(step.id, step); put({ state: "running", at: now(), ...step }); };
  const end = (id, state, fields = {}) => { open.delete(id); put({ id, state, ended_at: now(), ...fields }); };
  const todo = (items) => { if (items.length) put({ id: "todo", kind: "todo", items: items.slice(0, 50) }); };

  function used(block, parent) {
    const { id, name } = block, input = block.input || {};
    if (LISTS.has(name)) {
      if (name === "TodoWrite") todo((input.todos || []).map((item) => ({ text: start(item?.content, 300), state: TODO[item?.status] || "waiting" })));
      if (name === "TaskUpdate" && list.has(String(input.taskId))) {
        if (input.status === "deleted") list.delete(String(input.taskId));
        else Object.assign(list.get(String(input.taskId)), input.subject ? { text: start(input.subject, 300) } : {}, TODO[input.status] ? { state: TODO[input.status] } : {});
        todo([...list.values()]);
      }
      open.set(id, { list: name, input });
      return;
    }
    const file = input.file_path || input.notebook_path;
    const fields = {
      command: { title: start(input.description, 300), command: start(input.command, MAX_COMMAND) },
      edit: { file: path.basename(String(file || "")), path: shown(file), ...(EDITS.has(name) ? planned(name, input) : {}) },
      read: { title: path.basename(String(file || "")), detail: shown(file) },
      search: { title: start(input.pattern || input.query, 300), ...(input.path ? { detail: shown(input.path) } : {}) },
      web: { title: start(input.query || input.url, 500) },
      helper: { title: start(input.description, 300) },
      tool: { title: start(name, 200), detail: start(JSON.stringify(input), 1000) },
    }[kindOf(name)];
    const known = open.get(id);
    const step = { id, kind: kindOf(name), ...fields, ...(parent ? { parent } : {}) };
    if (known) { open.set(id, step); put(step); } else begin(step);
  }

  function result(part, details) {
    const id = part.tool_use_id, step = open.get(id);
    if (!step) return;
    if (step.list) {
      open.delete(id);
      if (step.list === "TaskCreate" && details?.task?.id) {
        list.set(String(details.task.id), { text: start(details.task.subject || step.input.subject, 300), state: "waiting" });
        todo([...list.values()]);
      }
      return;
    }
    const facts = details && typeof details === "object" ? details : {}, text = contentText(part.content);
    if (part.is_error) { end(id, "failed", { output: tail(text, MAX_OUTPUT) }); return; }
    // It goes on in the background and reports by itself (`task_notification`).
    if (facts.backgroundTaskId || facts.isAsync) { step.background = true; put({ id, background: true }); return; }
    if (step.kind === "command") end(id, "done", { output: tail([facts.stdout ?? text, facts.stderr].filter(Boolean).join("\n"), MAX_OUTPUT) });
    else if (step.kind === "edit") {
      const created = facts.type === "create";
      const lines = created ? String(facts.content ?? "").replace(/\n$/, "").split("\n").map((line) => `+${line}`) : null;
      end(id, "done", { change: created ? "created" : "changed",
        ...patchOf(lines ? [{ oldStart: 0, newStart: 1, lines: facts.content ? lines : [] }] : facts.structuredPatch) });
    } else if (step.kind === "helper" || step.kind === "tool") end(id, "done", { output: start(text, 2000) });
    else end(id, "done");
  }

  function streamed(event, who) {
    if (event?.type === "message_start") { writing.set(who, { id: event.message?.id, blocks: [] }); return; }
    const message = writing.get(who);
    if (!message) return;
    if (event?.type === "content_block_start") {
      const type = event.content_block?.type, parent = who ? { parent: who } : {};
      const block = { type, id: type === "tool_use" ? event.content_block.id : `${message.id}:${event.index}`, text: "" };
      message.blocks[event.index] = block;
      if (type === "text" || type === "thinking") begin({ id: block.id, kind: type, ...(type === "text" ? { text: "" } : {}), ...parent });
      // What it will do is still being written: the kind is known, the rest follows.
      else if (type === "tool_use" && !LISTS.has(event.content_block.name)) begin({ id: block.id, kind: kindOf(event.content_block.name), ...parent });
      return;
    }
    const block = message.blocks[event?.index];
    if (event?.type === "content_block_delta" && block?.type === "text" && typeof event.delta?.text === "string") {
      block.text += event.delta.text;
      put({ id: block.id, add: { text: event.delta.text } });
    }
    if (event?.type === "content_block_stop" && ["text", "thinking"].includes(block?.type)) end(block.id, "done");
  }

  function said(value, who) {
    if (value.error || value.message?.model === "<synthetic>") return;
    const message = writing.get(who)?.id === value.message?.id ? writing.get(who) : null;
    for (const part of value.message?.content || []) {
      if (part?.type === "tool_use") used(part, who);
      if (part?.type !== "text" || !part.text?.trim()) continue;
      const block = message?.blocks.find((item) => item?.type === "text" && !item.said);
      if (block) block.said = true;
      if (block?.text === part.text) continue;
      const id = block?.id || `${value.message?.id}:${crypto.randomUUID().slice(0, 8)}`;
      end(id, "done", { kind: "text", text: start(part.text, MAX_TEXT), ...(block ? {} : { at: now() }), ...(who ? { parent: who } : {}) });
    }
  }

  return {
    event(value) {
      const who = typeof value.parent_tool_use_id === "string" ? value.parent_tool_use_id : "";
      if (value.type === "stream_event") streamed(value.event, who);
      else if (value.type === "assistant") said(value, who);
      else if (value.type === "user") {
        for (const part of Array.isArray(value.message?.content) ? value.message.content : []) if (part?.type === "tool_result") result(part, value.tool_use_result);
      } else if (value.type === "system" && typeof value.tool_use_id === "string" && open.has(value.tool_use_id)) {
        if (value.subtype === "task_progress") put({ id: value.tool_use_id, now: start(value.description, 300) });
        if (value.subtype === "task_notification" && open.get(value.tool_use_id).background) {
          end(value.tool_use_id, value.status === "completed" ? "done" : value.status === "stopped" ? "stopped" : "failed");
        }
      }
    },
    // Its turn or its process is over: nothing of it runs any more, but for the background.
    over({ everything = false } = {}) {
      for (const [id, step] of [...open]) if (everything || !step.background) { if (step.list) open.delete(id); else end(id, "stopped"); }
      writing.clear();
    },
  };
}

module.exports = { record, read, copy, claudeSteps };
