"use strict";

// What the person who watches a session gets to see, and how it reaches them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { record, read, copy, watch, story, storyOf, claudeSteps, codexSteps } = require("../src/live-steps");
const { normalizeRequest, nativeResponse } = require("../src/approvals");
const { fixture, reaches, finished, working, until, sleep, SCOPE } = require("./fixtures/claude-session");

const ID = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const directory = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-live-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return dir; };
const merge = (steps, page) => {
  if (page.reset) steps.clear();
  for (const { add, ...fields } of page.steps) {
    const step = { ...steps.get(fields.id), ...fields };
    for (const [key, more] of Object.entries(add || {})) step[key] = (step[key] || "") + more;
    steps.set(fields.id, step);
  }
  return steps;
};
// Everything a run of events shows at its end, in order.
function shown(events, options) {
  const steps = new Map(), maker = claudeSteps((change) => merge(steps, { steps: [change] }), options);
  for (const event of events) typeof event === "function" ? event(maker) : maker.event(event);
  return [...steps.values()].map(({ at, ended_at, ...step }) => step);
}
// What its chat shows of the same events.
function told(events, answer, make = claudeSteps) {
  const own = story(), maker = make((change) => own.put(change), { cwd: "/work" });
  for (const event of events) typeof event === "function" ? event(maker) : maker.event(event);
  const view = own.view(answer);
  return { said: view.said.map((piece) => piece.text), steps: view.steps.map((step) => [step.text, step.done, step.ok]), count: view.step_count, view };
}
const say = (id, text) => ({ type: "assistant", message: { id, model: "x", content: [{ type: "text", text }] } });
const stream = (event, parent) => ({ type: "stream_event", event, parent_tool_use_id: parent || null });
const use = (id, name, input, parent) => ({ type: "assistant", message: { id: "m", model: "x", content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: parent || null });
const result = (id, content, details, more) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...more }] }, tool_use_result: details });

test("text appears while it is written, once, and thinking only says that it thinks", () => {
  const steps = shown([
    stream({ type: "message_start", message: { id: "m1" } }),
    stream({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
    stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private" } }),
    stream({ type: "content_block_stop", index: 0 }),
    stream({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } }),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } }),
    { type: "assistant", message: { id: "m1", model: "x", content: [{ type: "text", text: "Hello" }] } },
    stream({ type: "content_block_stop", index: 1 }),
  ]);
  assert.deepEqual(steps, [{ id: "m1:0", kind: "thinking", state: "done" }, { id: "m1:1", kind: "text", text: "Hello", state: "done" }]);
  // An older Claude Code sends whole messages only.
  assert.deepEqual(shown([{ type: "assistant", message: { id: "m1", model: "x", content: [{ type: "text", text: "Hello" }] } }])
    .map(({ kind, text, state }) => [kind, text, state]), [["text", "Hello", "done"]]);
});

test("commands show their output, and one in the background runs until it says so", () => {
  const steps = shown([
    use("a", "Bash", { command: "npm test", description: "Run the tests" }), result("a", "ok", { stdout: "ok", stderr: "warned" }),
    use("b", "Bash", { command: "ls nothing" }), result("b", "Exit code 1\nNo such file", "Error", { is_error: true }),
    use("c", "Bash", { command: "npm start", description: "Start the page" }), result("c", "Running", { stdout: "", backgroundTaskId: "t1" }),
    (maker) => maker.over(),
  ]);
  assert.deepEqual(steps, [
    { id: "a", kind: "command", state: "done", title: "Run the tests", command: "npm test", output: "ok\nwarned" },
    { id: "b", kind: "command", state: "failed", title: "", command: "ls nothing", output: "Exit code 1\nNo such file" },
    { id: "c", kind: "command", state: "running", title: "Start the page", command: "npm start", background: true },
  ]);
  const ended = shown([use("c", "Bash", { command: "npm start" }), result("c", "", { backgroundTaskId: "t1" }), (maker) => maker.over(),
    { type: "system", subtype: "task_notification", tool_use_id: "c", status: "completed" }]);
  assert.equal(ended[0].state, "done");
});

test("a changed file shows the lines asked for at once, and then what really changed", () => {
  const cwd = path.join(os.tmpdir(), "work"), file = path.join(cwd, "src", "page.html");
  const asked = use("a", "Edit", { file_path: file, old_string: "<h1>Hello</h1>", new_string: "<h1>Hi</h1>" });
  assert.deepEqual(shown([asked], { cwd }), [{ id: "a", kind: "edit", state: "running", file: "page.html", path: path.join("src", "page.html"),
    patch: [{ old: undefined, new: undefined, lines: ["-<h1>Hello</h1>", "+<h1>Hi</h1>"] }], added: 1, removed: 1 }]);
  const [done] = shown([asked, result("a", "ok", { filePath: file, structuredPatch: [{ oldStart: 4, newStart: 4, lines: [" <body>", "-<h1>Hello</h1>", "+<h1>Hi</h1>"] }] })], { cwd });
  assert.deepEqual([done.state, done.change, done.added, done.removed, done.patch], ["done", "changed", 1, 1, [{ old: 4, new: 4, lines: [" <body>", "-<h1>Hello</h1>", "+<h1>Hi</h1>"] }]]);
  const long = Array.from({ length: 900 }, (_, index) => `line ${index}`).join("\n");
  const [created] = shown([use("b", "Write", { file_path: "/elsewhere/list.txt", content: long }), result("b", "ok", { type: "create", content: long, structuredPatch: [] })], { cwd });
  assert.deepEqual([created.change, created.added, created.patch[0].lines.length, created.cut, created.path], ["created", 900, 400, 500, "/elsewhere/list.txt"]);
});

test("a helper's steps name the helper, and the to-do list is one step that changes", () => {
  const steps = shown([
    use("h", "Agent", { description: "Count the files", prompt: "…" }), result("h", "launched", { isAsync: true }),
    { type: "system", subtype: "task_progress", tool_use_id: "h", description: "Running ls" },
    use("x", "Bash", { command: "ls" }, "h"), result("x", "a"),
    { type: "system", subtype: "task_notification", tool_use_id: "h", status: "completed" },
    use("l1", "TodoWrite", { todos: [{ content: "One", status: "completed" }, { content: "Two", status: "in_progress" }] }),
    use("l2", "TaskCreate", { subject: "Three" }), result("l2", "ok", { task: { id: "7", subject: "Three" } }), use("l3", "TaskUpdate", { taskId: "7", status: "in_progress" }),
  ]);
  assert.deepEqual(steps[0], { id: "h", kind: "helper", state: "done", title: "Count the files", background: true, now: "Running ls" });
  assert.equal(steps[1].parent, "h");
  assert.deepEqual(steps.slice(2), [{ id: "todo", kind: "todo", items: [{ text: "Three", state: "running" }] }]);
});

test("a chat gets its words and its steps in a few words, never a command, output, path or refusal", () => {
  const events = [
    say("m1", "I look at the page first."),
    use("a", "Read", { file_path: "/work/private/page.html" }), result("a", "secret-content"),
    use("b", "Bash", { command: "curl -H 'x: secret-token' example.com" }), result("b", "secret-output", { stdout: "secret-output" }),
    use("c", "Bash", { command: "npm test", description: "Running the tests" }), result("c", "Exit code 1", "Error", { is_error: true }),
    use("h", "Agent", { description: "Count the files" }), use("h1", "Bash", { command: "ls", description: "Helper's own" }, "h"),
    use("d", "Bash", { command: "rm -rf secret-folder", description: "Delete the folder" }), (maker) => maker.denied("d"), result("d", "secret-refusal", "Error", { is_error: true }),
    say("m2", "The tests fail."),
    use("e", "Edit", { file_path: "/work/private/page.html", old_string: "secret-old", new_string: "secret-new" }),
  ];
  const now = told(events);
  assert.deepEqual(now.said, ["I look at the page first.", "The tests fail."]);
  assert.deepEqual(now.steps, [["Reading page.html", "Read page.html", true], ["Running curl", "Ran curl", true], ["Running the tests", "Ran the tests", false],
    ["Count the files", "Count the files", undefined], ["Editing page.html", "Edited page.html", undefined]]);
  assert.equal(now.count, 5);
  assert.doesNotMatch(JSON.stringify(now.view), /secret|private|Delete the folder|Helper's own/);
  // Its answer stands in the chat by itself.
  const over = told([...events, result("e", "ok", { structuredPatch: [] }), say("m3", "Done, it works.")], "Done, it works.");
  assert.deepEqual(over.said, ["I look at the page first.", "The tests fail."]);
  assert.deepEqual(told([say("m1", "Nothing to do.")], "Nothing to do.").said, []);
});

test("the owner's steps carry the ids and words of the chat's, so one can lie over the other", (t) => {
  const folder = directory(t), job = { id: OTHER, directory: folder };
  const watched = watch(() => job), at = new Date().toISOString();
  watched.put({ id: "a", kind: "command", state: "running", at });
  watched.put({ id: "a", title: "", command: "npm test -- --all" });
  watched.put({ id: "a", state: "done", ended_at: at, output: "12 passed" });
  watched.open(folder, "claude", ID);
  watched.put({ id: "b", kind: "edit", state: "running", at, file: "page.html", path: "app/page.html" });
  watched.put({ id: "c", kind: "read", state: "running", at, title: "notes.md", parent: "helper" });
  watched.ended(job, "");
  watched.close();
  const { steps } = read(folder, "claude", ID);
  assert.deepEqual(steps.map((step) => [step.id, step.words]), [["a", ["Running npm", "Ran npm"]], ["b", ["Editing page.html", "Edited page.html"]], ["c", undefined]]);
  assert.deepEqual(storyOf(folder).steps.map((step) => [step.id, [step.text, step.done]]), steps.slice(0, 2).map((step) => [step.id, step.words]));
});

test("a chat gets the last steps of a long run, and how many there were", () => {
  const events = Array.from({ length: 500 }, (_, i) => [say(`m${i}`, `word ${i} ${"x".repeat(3000)}`), use(`t${i}`, "Read", { file_path: `/work/${i}.txt` }), result(`t${i}`, "")]).flat();
  const { said, steps, count, view } = told(events);
  assert.deepEqual([steps.length, steps.at(-1)[0], count], [30, "Reading 499.txt", 500]);
  assert.ok(said.length >= 6 && said.at(-1).startsWith("word 499") && JSON.stringify(view).length < 40000);
});

test("Codex shows the same kinds of steps", () => {
  const item = (type, value) => ({ type: `item.${type}`, item: value });
  const events = [
    { type: "item.text", item_id: "a", text: "I ch" }, { type: "item.text", item_id: "a", text: "ange it." }, item("completed", { id: "a", type: "agent_message", text: "I change it." }),
    { type: "plan.updated", plan: [{ step: "Change the title", status: "inProgress" }, { step: "Test it", status: "pending" }] },
    item("started", { id: "r", type: "reasoning", summary: ["private"] }), item("completed", { id: "r", type: "reasoning", summary: ["private"] }),
    item("started", { id: "c", type: "command_execution", command: "/bin/zsh -lc 'git status'", status: "in_progress" }),
    item("completed", { id: "c", type: "command_execution", command: "/bin/zsh -lc 'git status'", status: "completed", exitCode: 0, aggregatedOutput: "clean" }),
    item("started", { id: "f", type: "file_change", status: "in_progress", changes: [{ path: "/work/src/page.html", kind: { type: "update" }, diff: "@@ -4,2 +4,2 @@\n <body>\n-<h1>Hello</h1>\n+<h1>Hi</h1>\n" }, { path: "/work/new.txt", kind: { type: "add" }, diff: "one\ntwo\n" }] }),
    item("completed", { id: "f", type: "file_change", status: "completed", changes: [{ path: "/work/src/page.html", kind: { type: "update" }, diff: "@@ -4,2 +4,2 @@\n <body>\n-<h1>Hello</h1>\n+<h1>Hi</h1>\n" }, { path: "/work/new.txt", kind: { type: "add" }, diff: "one\ntwo\n" }] }),
    item("started", { id: "d", type: "command_execution", command: "rm -rf x", status: "in_progress" }), item("completed", { id: "d", type: "command_execution", command: "rm -rf x", status: "declined" }),
    item("started", { id: "w", type: "mcp_tool_call", server: "s", tool: "look", arguments: { q: 1 }, status: "in_progress" }), (maker) => maker.over(),
  ];
  const steps = new Map(), maker = codexSteps((change) => merge(steps, { steps: [change] }), { cwd: "/work" });
  for (const event of events) typeof event === "function" ? event(maker) : maker.event(event);
  const all = [...steps.values()].map(({ at, ended_at, ...step }) => step);
  assert.deepEqual(all.map(({ id, kind, state }) => [id, kind, state]), [["a", "text", "done"], ["todo", "todo", undefined], ["r", "thinking", "done"], ["c", "command", "done"],
    ["f:0", "edit", "done"], ["f:1", "edit", "done"], ["d", "command", "denied"], ["w", "tool", "stopped"]]);
  assert.deepEqual([all[0].text, all[1].items[0], all[3].output], ["I change it.", { text: "Change the title", state: "running" }, "clean"]);
  assert.deepEqual([all[4].path, all[4].patch, all[4].added, all[4].removed], [path.join("src", "page.html"), [{ old: 4, new: 4, lines: [" <body>", "-<h1>Hello</h1>", "+<h1>Hi</h1>"] }], 1, 1]);
  assert.deepEqual([all[5].change, all[5].patch[0].lines], ["created", ["+one", "+two"]]);
  assert.doesNotMatch(JSON.stringify(all), /private/);
  assert.deepEqual(told(events, undefined, codexSteps).steps.map(([text]) => text), ["Running git", "Editing page.html", "Editing new.txt", "Using look"]);
});

test("a reader gets what is new since its last read, folded, and a fresh start when the feed starts over", async (t) => {
  const dir = directory(t), writer = record(dir, "claude", ID);
  assert.deepEqual(read(dir, "claude", ID), { steps: [], cursor: null, reset: true });
  writer.put({ id: "a", kind: "text", state: "running", text: "" });
  writer.put({ id: "a", add: { text: "one " } });
  writer.close();
  const first = read(dir, "claude", ID), steps = merge(new Map(), first);
  assert.deepEqual([first.reset, first.steps], [true, [{ id: "a", kind: "text", state: "running", text: "one " }]]);
  assert.deepEqual(read(dir, "claude", ID, first.cursor), { steps: [], cursor: first.cursor, reset: false });
  writer.put({ id: "a", add: { text: "two " } });
  writer.close();
  writer.put({ id: "a", add: { text: "three" } });
  writer.put({ id: "a", state: "done" });
  writer.close();
  const next = read(dir, "claude", ID, first.cursor);
  assert.deepEqual([next.reset, next.steps], [false, [{ id: "a", add: { text: "two three" }, state: "done" }]]);
  assert.equal(merge(steps, next).get("a").text, "one two three");
  // A half-written line is left for the next read.
  fs.appendFileSync(path.join(dir, "live", `claude-${ID}.jsonl`), '{"id":"b","kind":');
  assert.deepEqual(read(dir, "claude", ID, next.cursor), { steps: [], cursor: next.cursor, reset: false });
  fs.appendFileSync(path.join(dir, "live", `claude-${ID}.jsonl`), '"text"}\n');
  assert.equal(read(dir, "claude", ID, next.cursor).steps[0].id, "b");

  // The copy of a session goes on where the reader is.
  copy(dir, "claude", ID, OTHER);
  assert.equal(read(dir, "claude", OTHER, next.cursor).steps[0].id, "b");
  for (const odd of ["x", `${OTHER}:46`, `${next.cursor}999999`]) assert.equal(read(dir, "claude", ID, odd).reset, true);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "live", `claude-${ID}.jsonl`)).mode & 0o777, 0o600);
});

test("a change longer than a page arrives whole, and what follows it too", (t) => {
  const dir = directory(t), writer = record(dir, "claude", ID);
  writer.put({ id: "a", kind: "command", state: "running", command: "ls" });
  writer.close();
  let { cursor } = read(dir, "claude", ID);
  const lines = Array.from({ length: 400 }, () => `+${"語".repeat(499)}`);
  writer.put({ id: "b", kind: "edit", state: "done", patch: [{ old: 1, new: 1, lines }] });
  writer.put({ id: "c", kind: "command", state: "running", command: "npm test" });
  writer.close();
  const seen = [];
  for (let page; (page = read(dir, "claude", ID, cursor)).steps.length; { cursor } = page) {
    assert.equal(page.reset, false);
    seen.push(...page.steps);
  }
  assert.deepEqual(seen.map((step) => step.id), ["b", "c"]);
  assert.deepEqual(seen[0].patch[0].lines, lines);
});

test("a long session keeps its last steps and stays small", (t) => {
  const dir = directory(t), writer = record(dir, "claude", ID), output = "x".repeat(8000);
  let cursor;
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < 60; i++) writer.put({ id: `${round}-${i}`, kind: "command", state: "done", output });
    writer.close();
    if (!round) ({ cursor } = read(dir, "claude", ID));
  }
  assert.ok(fs.statSync(path.join(dir, "live", `claude-${ID}.jsonl`)).size < 5 * 1024 * 1024);
  const page = read(dir, "claude", ID, cursor);
  assert.deepEqual([page.reset, page.steps.at(-1).id], [true, "11-59"]);
  assert.ok(JSON.stringify(page).length < 450 * 1024 && page.steps.length > 40);
});

test("on Windows a feed and a story are replaced although somebody reads them", (t) => {
  const dir = directory(t), rename = fs.renameSync, platform = Object.getOwnPropertyDescriptor(process, "platform");
  const held = new Map(); // file -> how many more times it can't be replaced
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  t.mock.method(fs, "renameSync", (from, to) => {
    const left = held.get(path.basename(to)) ?? 3;
    held.set(path.basename(to), left - 1);
    if (left > 0) throw Object.assign(new Error("somebody reads it"), { code: "EPERM" });
    return rename(from, to);
  });
  const job = { id: ID, directory: path.join(dir, "job") };
  fs.mkdirSync(job.directory);
  const steps = watch(() => job);
  steps.open(dir, "claude", ID);
  steps.put({ id: "a", kind: "text", state: "done", text: "Hello", at: new Date().toISOString() });
  steps.ended(job, "All done");
  steps.close();
  assert.deepEqual(read(dir, "claude", ID).steps.map((step) => step.text), ["Hello"]);
  assert.deepEqual(storyOf(job.directory).said.map((piece) => piece.text), ["Hello"]);
  assert.deepEqual([...held.values()], [-1, -1]);
});

test("the owner sees the message, its approval and its end, and reads on while it works", async (t) => {
  const f = fixture(t);
  const first = await f.start("ask before the build");
  const asked = await reaches(f, first.job_id, (status) => status.state === "waiting_on_user");
  const steps = new Map();
  const look = (after) => { const page = f.codex.liveSteps({ jobId: first.job_id, after }); merge(steps, page); return page; };
  let page = await until(() => look(), () => [...steps.values()].some((step) => step.kind === "ask"));
  const ask = [...steps.values()].find((step) => step.kind === "ask");
  assert.deepEqual([steps.get(`message:${first.job_id}`).text, ask.state, ask.job, ask.request.id, page.state],
    ["ask before the build", "running", first.job_id, asked.pending_requests[0].id, "waiting_on_user"]);
  f.codex.respondJob(first.job_id, ask.request.id, { decision: "accept" });
  await finished(f, first.job_id);
  page = await until(() => look(page.cursor), () => steps.get(`end:${first.job_id}`)?.state === "done");
  assert.equal(steps.get(ask.id).state, "done");

  const second = await f.send(first.agent_session_id, "work:5000 go on");
  await working(f, second.job_id);
  await until(() => look(page.cursor), () => steps.has(`message:${second.job_id}`));
  f.codex.cancelJob(second.job_id);
  await until(() => look(page.cursor), () => steps.get(`end:${second.job_id}`)?.state === "stopped");
  await until(() => look(page.cursor).state, (state) => state === "idle");
});

test("the route waits for something new, takes only the token's holder, and knows its parameters", async (t) => {
  const f = fixture(t), token = "watch-token";
  const { startServer } = require("../src/server");
  const said = [], write = process.stdout.write;
  process.stdout.write = function (text, ...rest) { said.push(String(text)); return write.call(this, text, ...rest); };
  const server = await startServer({ port: 0, token });
  t.after(() => { process.stdout.write = write; server.close(); });
  const get = async (query, headers = { "x-token": token }) => { const response = await fetch(`http://127.0.0.1:${server.address().port}/agents/live?${query}`, { headers }); return [response.status, await response.json()]; };
  const first = await f.start("work:900 build");
  const steps = new Map();
  let [status, page] = await get(`job_id=${first.job_id}`);
  assert.deepEqual([status, page.reset, page.state], [200, true, "running"]);
  merge(steps, page);
  const began = Date.now();
  while (steps.get(`end:${first.job_id}`)?.state !== "done" && Date.now() - began < 8000) {
    [status, page] = await get(`job_id=${first.job_id}&after=${page.cursor}`);
    assert.equal(status, 200);
    merge(steps, page);
  }
  assert.ok(Date.now() - began > 300 && steps.get(`end:${first.job_id}`).state === "done");
  assert.deepEqual((await get(`job_id=${first.job_id}&after=${page.cursor}&wait=0`))[1].steps, []);
  assert.equal((await get(`job_id=${first.job_id}`, {}))[0], 401);
  assert.equal((await get(`job_id=${first.job_id}&path=/etc`))[0], 400);
  assert.ok((await get("job_id=nope"))[0] >= 400);
  assert.doesNotMatch(said.join("").split("\n").filter((line) => line.includes("[bridge]")).join("\n"), /live|build|step/i);
});

test("a status has the job's story only when its page asks, and says that it has answered while something still runs", async (t) => {
  const f = fixture(t), token = "watch-token";
  const { startServer } = require("../src/server");
  const server = await startServer({ port: 0, token });
  t.after(() => server.close());
  const status = async (id, more = "") => (await fetch(`http://127.0.0.1:${server.address().port}/agents/status?job_id=${id}&wait=0${more}`, { headers: { "x-token": token } })).json();
  const reach = async (read, done) => { for (let i = 0; i < 200; i++) { const value = await read(); if (done(value)) return value; await sleep(40); } throw new Error("The status did not get there."); };
  const first = await f.start("command:2500 start the tests");
  await reach(() => status(first.job_id), (value) => value.answered === true);
  const second = await f.send(first.agent_session_id, "look at the header");
  await finished(f, second.job_id);
  assert.equal((await status(first.job_id)).answered, true);
  assert.equal((await status(first.job_id)).story, undefined);
  const { story: running } = await reach(() => status(first.job_id, "&steps=1"), (value) => value.story?.said.length);
  assert.match(running.said[0].text, /start the tests/);
  await finished(f, first.job_id);
  const over = await status(first.job_id, "&steps=1"), other = await status(second.job_id, "&steps=1");
  assert.deepEqual([over.answered, over.state, other.state], [undefined, "completed", "completed"]);
  assert.ok(!over.story.said.some((piece) => piece.text === over.final) && !JSON.stringify(other.story || {}).includes("start the tests"));
});

test("nothing of it reaches a status or a log", async (t) => {
  const f = fixture(t);
  const run = await f.start("say something");
  await finished(f, run.job_id);
  const status = JSON.stringify(f.codex.publicStatus(run.job_id)), session = JSON.stringify(await f.codex.sessionStatus({ agentSessionId: run.agent_session_id, sessionScope: SCOPE }));
  assert.doesNotMatch(status + session, /"steps"|"patch"|"cursor"/);
  assert.throws(() => f.codex.liveSteps({ jobId: "nope" }), /No local job/);
});

test("Claude Code's own questions can be answered, skipped and written to", () => {
  const input = { questions: [
    { question: "Which fruit?", header: "Fruit", multiSelect: false, options: [{ label: "Kiwi", description: "Green" }, { label: "Plum", description: "Plum" }] },
    { question: "Which colors?", header: "Colors", multiSelect: true, options: [{ label: "Red" }, { label: "Blue" }] }] };
  const native = { method: "claude/canUseTool", params: { tool_name: "AskUserQuestion", input, cwd: "/work" } };
  const shownForm = normalizeRequest(native);
  assert.deepEqual([shownForm.kind, shownForm.fields.map(({ type, label }) => [type, label])], ["input", [["select", "Which fruit?"], ["multiselect", "Which colors?"]]]);
  assert.deepEqual(shownForm.fields[0].options.map((option) => option.label), ["Kiwi — Green", "Plum"]);
  const accept = (values) => nativeResponse(native, shownForm, { decision: "accept", values });
  assert.deepEqual(accept({ "question-1": "Plum", "question-2": ["Red", "Blue"] }), { behavior: "allow",
    updatedInput: { ...input, answers: { "Which fruit?": "Plum", "Which colors?": "Red, Blue" } } });
  assert.equal(accept({ "question-1": "Neither, a pear", "question-2": ["Red"] }).updatedInput.answers["Which fruit?"], "Neither, a pear");
  assert.throws(() => accept({ "question-1": "Plum" }), /every required/);
  assert.throws(() => accept({ "question-1": "Plum", "question-2": [] }), /valid options/);
  assert.match(nativeResponse(native, shownForm, { decision: "decline" }).message, /skipped/);
  assert.throws(() => normalizeRequest({ ...native, params: { ...native.params, input: { questions: [] } } }), /Unsupported questions/);
});
