"use strict";

// What an agent does in a session, step by step, for the person who watches it.
//
// One file per session. The process that runs the agent appends changes to
// steps; the Bridge's server reads them from a position on. A line is
//   {"id": "…", …fields}          a new step, or new values for its fields
//   {"id": "…", "add": {"text"}}  more text for a step that is being written
// and a step looks like
//   id, kind, state (running, done, failed, stopped, denied), at, ended_at,
//   job (whose turn it is part of), parent (the helper that did it), words (the step
//   in a few words, while it runs and after it, as its chat shows it), and by kind:
//   message  text: what the agent was asked
//   text     text (Markdown), as it is written
//   thinking (that it thinks, never what)
//   command  title, command, output, background
//   edit     file, path, change, added, removed, patch [{old, new, lines}]
//   read, search, web, tool   title, detail, output
//   helper   title, now (its current step)
//   todo     items [{text, state}]
//   ask      request (as in `pending_requests`), step
//   end      error
//
// Commands, output and file contents are in here. They are for the computer's
// owner alone: never part of a status, an activity line or a log. What everybody
// in a chat may see of it is `story`.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { cleanWords } = require("./clean-words");
const { replaceStateFile } = require("./state");

const FLUSH_MS = 100;
const REPLACE_MS = 2000; // On Windows a file can't be replaced while somebody reads it.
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
    replaceStateFile(`${file}.new`, file, { budgetMs: REPLACE_MS });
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
    let end = goesOn ? Math.min(size, begin + MAX_PAGE) : size;
    let bytes = slice(begin, end);
    // One change can be longer than a page: then it goes alone, and whole.
    while (goesOn && end < size && !bytes.includes(10)) {
      end = Math.min(size, end + MAX_PAGE);
      bytes = slice(begin, end);
      if (bytes.includes(10)) bytes = bytes.subarray(0, bytes.indexOf(10) + 1);
    }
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

// --- For everybody in the chat --------------------------------------------------

// A command's program name only ("Running git"): commands can carry secrets.
function commandName(command) {
  let text = Array.isArray(command) ? command.join(" ") : String(command || "");
  text = text.replace(/^\s*(?:\S*[\\/])?(?:ba|z|da)?sh(?:\.exe)?\s+-\w*c\s+['"]?/i, "");
  text = text.replace(/^\s*(?:(?:export|env)\s+)?(?:[A-Za-z_]\w*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\[\s\S]|[^\s"';&|\\])*[\s;&|]+)+/, "");
  const token = text.trim().split(/\s+/).find((part) => part && !part.includes("=")) || "";
  const name = path.basename(token.replace(/['"`]/g, ""));
  return /^[A-Za-z0-9._+-]{1,40}$/.test(name) ? `Running ${name}` : "Running a command";
}

const SAID = 20, SHOWN = 30, SAID_TEXT = 4000, SAID_ALL = 24000;
const both = (text, name) => [`${text}ing ${name}`, `${text === "Writ" ? "Wrote" : text === "Read" ? "Read" : `${text}ed`} ${name}`];
// A step in a few words: while it runs, and after it.
const WORDS = {
  command: (step) => { const text = step.title || (step.command && commandName(step.command)); return text ? [text, text.replace(/^Running /, "Ran ")] : null; },
  edit: (step) => (step.file ? both(step.change === "deleted" ? "Delet" : "Edit", step.file) : null),
  read: (step) => (step.title ? both("Read", step.title) : null),
  search: () => ["Searching the code", "Searched the code"],
  web: () => ["Looking on the web", "Looked on the web"],
  helper: (step) => (step.title ? [step.title, step.title] : null),
  tool: (step) => (step.title ? [`Using ${step.title}`, `Using ${step.title}`] : null),
};
// The feed cuts long ones, maybe within a secret: the last word goes with it.
const clean = (text, limit) => cleanWords(text.length > limit ? text.replace(/\S*…$/, "…") : text);
const wordsOf = (step) => WORDS[step.kind](step)?.map((text) => start(clean(text, 300), 160)) || null;
// Once a piece is whole: a secret can arrive in two parts.
const cleanOf = (piece) => {
  if (piece.cleaned?.from !== piece.text) piece.cleaned = { from: piece.text, text: clean(piece.text.trim(), MAX_TEXT) };
  return piece.cleaned.text;
};

/**
 * One job's work as a chat shows it to everybody in it: what the agent says, as
 * its answer is shown too, and its own steps in a few words, both cleaned
 * (clean-words.js). Never a command, output or file content, a helper's steps,
 * or an action its owner refused.
 */
function story() {
  const parts = new Map(), named = new Set(), refused = new Set();
  return {
    /** Takes a change to a step, and tells whether it matters here. */
    put(change) {
      const { id } = change;
      if (change.state === "denied") { refused.add(id); named.delete(id); return parts.delete(id); }
      let part = parts.get(id);
      if (!part) {
        if (!change.at || change.parent || refused.has(id) || !(change.kind === "text" || WORDS[change.kind])) return false;
        parts.set(id, part = { kind: change.kind, at: change.at });
      }
      for (const key of ["title", "file", "command", "change", "state", "ended_at", "text"]) if (change[key] !== undefined) part[key] = change[key];
      if (change.add?.text) part.text = (part.text || "") + change.add.text;
      if (part.kind !== "text" && WORDS[part.kind](part)) named.add(id);
      if (parts.size > 4 * (SAID + SHOWN)) parts.delete([...parts].find(([, { state }]) => state !== "running")?.[0]);
      return part.kind !== "text" || part.state !== "running";
    },
    /** A step in a few words, once it has some, and each time they change. */
    news(id) {
      const part = parts.get(id), words = part && part.kind !== "text" && wordsOf(part);
      if (!words || words.join() === part.told) return null;
      part.told = words.join();
      return words;
    },
    /** `answer`: what the job ended with. A chat shows that by itself, so it is no part of what it said on the way. */
    view(answer) {
      const said = [], steps = [];
      for (const [id, part] of parts) {
        if (part.kind !== "text") {
          const words = wordsOf(part);
          if (words) steps.push({ id, text: words[0], done: words[1], started_at: part.at,
            ...(["done", "failed"].includes(part.state) ? { ended_at: part.ended_at, ok: part.state === "done" } : {}) });
        } else if (part.state !== "running" && part.text?.trim()) said.push({ id, text: part.text.trim(), at: part.at, part });
      }
      const last = steps.at(-1)?.started_at || "";
      while (answer && said.length && said.at(-1).at >= last && answer.includes(said.at(-1).text)) said.pop();
      const kept = [];
      let left = SAID_ALL;
      for (const { id, at, part } of said.slice(-SAID).reverse()) {
        const text = start(cleanOf(part), SAID_TEXT);
        if ((left -= text.length) < 0) break;
        kept.unshift({ id, text, at });
      }
      return { said: kept, steps: steps.slice(-SHOWN), step_count: named.size };
    },
  };
}

const STORY_MS = 1000; // A chat looks every two seconds.

/**
 * Takes the steps of a session's jobs: all of them for its owner's feed, and
 * each job's story for its chat, kept in the job's own folder. `current` says
 * whose turn it is ({ id, directory }).
 */
function watch(current) {
  const stories = new Map(); // job id -> { directory, story, timer }
  const owners = new Map(); // step id -> job id
  let feed = null, before = [];
  const tell = (own, answer) => {
    clearTimeout(own.timer);
    own.timer = null;
    const file = path.join(own.directory, "story.json");
    try {
      fs.writeFileSync(`${file}.new`, JSON.stringify(own.story.view(answer)), { mode: 0o600 });
      replaceStateFile(`${file}.new`, file, { budgetMs: REPLACE_MS });
    } catch { /* A full disk, say. The work itself goes on. */ }
  };
  return {
    /** The session has its id: from here its steps are kept, with those that came before. */
    open(directory, agent, id) {
      if (feed) return;
      feed = record(directory, agent, id);
      for (const change of before) feed.put(change);
      before = null;
    },
    put(change) {
      const job = current();
      if (change.at && !change.job && job) change = { ...change, job: job.id };
      if (!owners.has(change.id) && change.at && job) owners.set(change.id, change.job);
      const owner = owners.get(change.id);
      let own = stories.get(owner);
      if (!own && owner && owner === job?.id) stories.set(owner, own = { directory: job.directory, story: story(), timer: null });
      if (own?.story.put(change)) own.timer ||= setTimeout(tell, STORY_MS, own);
      const words = own?.story.news(change.id);
      if (words) change = { ...change, words };
      if (feed) feed.put(change); else if (before.length < 1000) before.push(change);
    },
    /** The job has ended with this answer. */
    ended(job, answer) { const own = stories.get(job.id); if (own) tell(own, answer); },
    close() { for (const own of stories.values()) if (own.timer) tell(own); feed?.close(); },
  };
}

const ENDS = { completed: "done", cancelled: "stopped" };
const messageStep = ({ id, request }) => ({ id: `message:${id}`, kind: "message", state: "done", at: now(), job: id,
  text: start(request.prompt, 20000), ...(request.images?.length ? { images: request.images.length } : {}) });
const askStep = ({ id }, display, step) => ({ id: display.id, kind: "ask", state: "running", at: now(), job: id, ...(step ? { step } : {}), request: display });
const endStep = ({ id, state }) => ({ id: `end:${id}`, kind: "end", job: id, state: ENDS[state.status] || "failed", at: state.finishedAt,
  ...(state.error ? { error: state.error } : {}) });

function storyOf(directory) {
  try { return JSON.parse(fs.readFileSync(path.join(directory, "story.json"), "utf8")); } catch { return null; }
}

// --- Claude Code --------------------------------------------------------------

const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCHES = new Set(["Grep", "Glob", "ToolSearch"]);
const HELPERS = new Set(["Agent", "Task"]);
const kindOf = (name) => (name === "Bash" ? "command" : EDITS.has(name) ? "edit" : name === "Read" ? "read" : SEARCHES.has(name) ? "search"
  : ["WebFetch", "WebSearch"].includes(name) ? "web" : HELPERS.has(name) ? "helper" : "tool");
const LISTS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
const QUESTIONS = "AskUserQuestion"; // It shows as the form its host asks for (`ask`).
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
  const denied = new Set();
  const end = (id, state, fields = {}) => { open.delete(id); put({ id, state: denied.has(id) ? "denied" : state, ended_at: now(), ...fields }); };
  const todo = (items) => { if (items.length) put({ id: "todo", kind: "todo", items: items.slice(0, 50) }); };

  function used(block, parent) {
    const { id, name } = block, input = block.input || {};
    if (name === QUESTIONS || typeof id !== "string") return;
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
      else if (type === "tool_use" && !LISTS.has(event.content_block.name) && event.content_block.name !== QUESTIONS) begin({ id: block.id, kind: kindOf(event.content_block.name), ...parent });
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
    // It wasn't allowed to: by its person, or by the rules it runs under.
    denied(id) { if (typeof id !== "string" || denied.has(id)) return; denied.add(id); put({ id, state: "denied" }); },
    // Its turn or its process is over: nothing of it runs any more, but for the background.
    over({ everything = false } = {}) {
      for (const [id, step] of [...open]) if (everything || !step.background) { if (step.list) open.delete(id); else end(id, "stopped"); }
      writing.clear();
    },
  };
}

// --- Codex ----------------------------------------------------------------------

const CODEX_ENDS = { failed: "failed", declined: "denied" };

// The lines of a unified diff, as hunks. A new or deleted file comes as its content.
function hunksOf(diff, sign) {
  const lines = String(diff || "").replace(/\n$/, "").split("\n");
  if (sign) return diff ? [{ oldStart: sign === "-" ? 1 : 0, newStart: sign === "+" ? 1 : 0, lines: lines.map((line) => sign + line) }] : [];
  const hunks = [];
  for (const line of lines) {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (head) hunks.push({ oldStart: Number(head[1]), newStart: Number(head[2]), lines: [] });
    else if (hunks.length && /^[ +-]/.test(line)) hunks.at(-1).lines.push(line);
  }
  return hunks;
}

/** Turns Codex's items into steps. */
function codexSteps(put, { cwd } = {}) {
  const open = new Set(), writing = new Map();
  const inside = (file) => { const name = cwd && path.relative(cwd, String(file || "")); return name && !name.startsWith("..") && !path.isAbsolute(name) ? name : String(file || ""); };
  function step(id, over, state, fields) {
    const known = open.has(id);
    if (over) open.delete(id); else open.add(id);
    put({ id, state: over ? state : "running", ...(known ? {} : { at: now() }), ...(over ? { ended_at: now() } : {}), ...fields });
  }
  function item(value, over) {
    const { id, type } = value, state = CODEX_ENDS[value.status] || "done";
    if (type === "agent_message") {
      const begun = writing.get(id);
      writing.delete(id);
      if (over && value.text?.trim()) step(id, true, "done", { kind: "text", ...(begun === value.text ? {} : { text: start(value.text, MAX_TEXT) }) });
    } else if (type === "reasoning") step(id, over, "done", { kind: "thinking" });
    else if (type === "command_execution") {
      step(id, over, state === "done" && value.exitCode ? "failed" : state, { kind: "command", title: "", command: start(value.command, MAX_COMMAND),
        ...(over ? { output: tail(value.aggregatedOutput, MAX_OUTPUT) } : {}) });
    } else if (type === "file_change") {
      (Array.isArray(value.changes) ? value.changes : []).slice(0, 50).forEach((change, index) => {
        const how = change?.kind?.type;
        step(`${id}:${index}`, over, state, { kind: "edit", file: path.basename(String(change?.path || "")), path: inside(change?.path),
          change: { add: "created", delete: "deleted" }[how] || "changed", ...patchOf(hunksOf(change?.diff, { add: "+", delete: "-" }[how])) });
      });
    } else if (type === "mcp_tool_call" || type === "dynamicToolCall") {
      step(id, over, state, { kind: "tool", title: start(value.tool, 200), detail: start(JSON.stringify(value.arguments ?? {}), 1000),
        ...(over ? { output: start(contentText(value.result?.content || value.contentItems) || value.error?.message, 2000) } : {}) });
    } else if (type === "webSearch") step(id, over, "done", { kind: "web", title: start(value.query || value.action?.url, 500) });
  }
  return {
    event(value) {
      if (value.type === "item.started" && value.item?.id) item(value.item, false);
      else if (value.type === "item.completed" && value.item?.id) item(value.item, true);
      else if (value.type === "item.text" && value.item_id && typeof value.text === "string") {
        if (!writing.has(value.item_id)) step(value.item_id, false, "", { kind: "text", text: "" });
        writing.set(value.item_id, (writing.get(value.item_id) || "") + value.text);
        put({ id: value.item_id, add: { text: value.text } });
      } else if (value.type === "plan.updated" && Array.isArray(value.plan) && value.plan.length) {
        put({ id: "todo", kind: "todo", items: value.plan.slice(0, 50).map((entry) => ({ text: start(entry?.step, 300), state: TODO[entry?.status === "inProgress" ? "in_progress" : entry?.status] || "waiting" })) });
      }
    },
    over() { for (const id of [...open]) step(id, true, "stopped"); writing.clear(); },
  };
}

module.exports = { record, read, copy, watch, story, storyOf, messageStep, askStep, endStep, commandName, claudeSteps, codexSteps };
