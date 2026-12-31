"use strict";

// Things that happen in the same moment: work that ends during another
// message's turn, Stop and take-back while a message is taken, and other
// programs in the same session.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const queue = require("../src/session-queue");
const { fixture, reaches, finished, working, until, sleep, SCOPE } = require("./fixtures/claude-session");

const jobFile = (f, id, name) => path.join(f.env.SHAPES_CODEX_JOB_DIR, id, name);
const session = (f, id) => path.join(f.env.SHAPES_CODEX_JOB_DIR, "sessions", `claude-${id}.json`);
const edit = (file, change) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
const waitFor = (f, id, prompt) => f.codex.startJob({ prompt, cwd: path.join(f.dir, "work"), agent: "claude", sandbox: "workspace-write",
  sessionScope: SCOPE, resumeSessionId: id, waiting: { reason: "working" } });
const active = (f, id, ...others) => fs.writeFileSync(f.env.FAKE_ACTIVE, JSON.stringify([
  { sessionId: id, pid: f.processes().at(-1).start, status: "idle" }, ...others.map((status) => ({ sessionId: id, pid: process.pid, status }))]));

test("a helper that ends during the next message's turn finishes its own job, and each keeps its answer", async (t) => {
  const f = fixture(t);
  const first = await f.start("helper:900 look around");
  await reaches(f, first.job_id, (status) => status.final);
  const second = await f.send(first.agent_session_id, "work:1500 what is 2+3");
  const [one, two] = [await finished(f, first.job_id), await finished(f, second.job_id)];
  assert.deepEqual([one.state, one.final, two.state, two.final], ["completed", "helper report", "completed", "answer to work:1500 what is 2+3"]);
  assert.equal(f.processes().length, 1);
});

test("a helper whose report went into another message's turn doesn't keep its job open", async (t) => {
  const f = fixture(t, { FAKE_NOTES_INSIDE: "1" });
  const first = await f.start("helper:1500 look around");
  await reaches(f, first.job_id, (status) => status.final);
  const second = await f.send(first.agent_session_id, "work:3000 next");
  assert.equal((await finished(f, second.job_id)).final, "answer to work:3000 next");
  assert.deepEqual([(await finished(f, first.job_id)).state, f.codex.publicStatus(first.job_id).final], ["completed", "answer to helper:1500 look around"]);
});

test("a command that ends during the next message's turn is its own job's news", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:900 start the tests");
  await reaches(f, first.job_id, (status) => status.final);
  const second = await f.send(first.agent_session_id, "work:1500 what is 2+3");
  const one = await finished(f, first.job_id);
  assert.deepEqual([one.state, one.final], ["completed", "command ended"]);
  assert.equal((await finished(f, second.job_id)).final, "answer to work:1500 what is 2+3");
});

test("a message sent right after a Stop between two turns still runs", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever serve the page");
  await finished(f, first.job_id);
  assert.equal(f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE }).stopped, true);
  const second = await f.send(first.agent_session_id, "do this instead");
  assert.deepEqual([(await finished(f, second.job_id)).state, f.codex.publicStatus(second.job_id).final], ["completed", "answer to do this instead"]);
});

test("Stop also ends a server when the agent itself is too slow to do it", async (t) => {
  const f = fixture(t, { FAKE_SLOW_EXIT: "1" });
  const runs = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const first = await f.start("forever serve the page");
  await finished(f, first.job_id);
  const { server } = f.log().find((entry) => entry.server);
  assert.equal(runs(server), true);
  f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE });
  await until(() => runs(server), (alive) => !alive, "The server still runs");

  const second = await f.send(first.agent_session_id, "forever serve it again, work:9000 and go on");
  await until(() => f.log().filter((entry) => entry.server).length, (count) => count === 2);
  f.codex.cancelJob(second.job_id);
  assert.equal((await finished(f, second.job_id)).state, "cancelled");
  await until(() => runs(f.log().filter((entry) => entry.server)[1].server), (alive) => !alive, "The second server still runs");
});

test("while the person works in a session we still have open, a message waits, and then gets a process that knows all of it", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever serve the page");
  const id = first.agent_session_id;
  await finished(f, first.job_id);
  active(f, id, "busy");
  const second = await f.send(id, "next");
  assert.equal((await reaches(f, second.job_id, (status) => status.waiting_reason !== "working")).waiting_reason, "open_elsewhere");
  await sleep(400);
  assert.equal(f.processes().length, 1);
  active(f, id);
  assert.equal((await finished(f, second.job_id)).final, "answer to next");
  assert.deepEqual([f.processes().length, f.processes()[1].id], [2, id]);
});

test("a turn somebody else wrote into the session file makes our open process out of date", async (t) => {
  const f = fixture(t, { SHAPES_SESSION_WRITES_MS: "400" });
  const first = await f.start("forever serve the page");
  const id = first.agent_session_id, folder = path.join(f.env.CLAUDE_CONFIG_DIR, "projects", path.join(f.dir, "work").replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), "{}\n");
  await finished(f, first.job_id);
  await sleep(1000);
  const same = await f.send(id, "ours alone");
  await finished(f, same.job_id);
  assert.equal(f.processes().length, 1);
  await sleep(1000);
  fs.appendFileSync(path.join(folder, `${id}.jsonl`), "{}\n");
  const next = await f.send(id, "after theirs");
  assert.equal((await finished(f, next.job_id)).final, "answer to after theirs");
  assert.equal(f.processes().length, 2);
});

test("their turn also counts when our process spoke after it", async (t) => {
  const f = fixture(t, { SHAPES_SESSION_WRITES_MS: "400", SHAPES_SESSION_HOLD_MS: "300" });
  const first = await f.start("forever serve the page, command:3500 build");
  const id = first.agent_session_id, folder = path.join(f.env.CLAUDE_CONFIG_DIR, "projects", path.join(f.dir, "work").replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), "{}\n");
  await finished(f, first.job_id);
  await sleep(1200);
  fs.appendFileSync(path.join(folder, `${id}.jsonl`), "{}\n");
  await reaches(f, first.job_id, (status) => status.resumed === 1 && status.state === "completed");
  const next = await f.send(id, "after both");
  assert.equal((await finished(f, next.job_id)).final, "answer to after both");
  assert.equal(f.processes().length, 2);
});

test("taking a message back just as a running turn takes it doesn't stop that turn; Stop for the session does", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:1500 build");
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "and this");
  await reaches(f, second.job_id, (status) => status.joined_job_id);
  fs.writeFileSync(jobFile(f, second.job_id, "cancel"), "take back\n");
  await until(() => fs.existsSync(jobFile(f, second.job_id, "cancel")), (there) => !there, "Still asked to stop");
  assert.equal(f.codex.cancelJob(second.job_id).cancel_requested, false);
  assert.deepEqual([(await finished(f, first.job_id)).state, (await finished(f, second.job_id)).state], ["completed", "completed"]);

  const third = await f.send(first.agent_session_id, "work:9000 long");
  await working(f, third.job_id);
  const fourth = await f.send(first.agent_session_id, "also");
  await reaches(f, fourth.job_id, (status) => status.joined_job_id);
  fs.writeFileSync(jobFile(f, fourth.job_id, "cancel"), "take back\n");
  await until(() => fs.existsSync(jobFile(f, fourth.job_id, "cancel")), (there) => !there, "Still asked to stop");
  assert.equal(f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE }).stopped, true);
  assert.deepEqual([(await finished(f, third.job_id)).state, (await finished(f, fourth.job_id)).state], ["cancelled", "cancelled"]);
});

test("a message that was still on its way to the original follows the session into its one copy", async (t) => {
  const f = fixture(t);
  const first = await f.start("begin");
  const original = first.agent_session_id;
  await finished(f, first.job_id);
  await until(() => queue.host(path.join(f.env.SHAPES_CODEX_JOB_DIR, "sessions"), "claude", original), (pid) => !pid);
  fs.writeFileSync(f.env.FAKE_ACTIVE, JSON.stringify([{ sessionId: original, pid: process.pid, status: "idle" }]));
  const copied = await f.send(original, "one");
  assert.notEqual(copied.agent_session_id, original);
  await finished(f, copied.job_id);
  const late = await waitFor(f, original, "two");
  const look = f.codex.keepWaitingMessages({ firstMs: 10, everyMs: 200 });
  t.after(() => look.stop());
  const done = await finished(f, late.job_id);
  assert.deepEqual([done.final, done.agent_session_id], ["answer to two", copied.agent_session_id]);
  assert.equal(new Set(f.processes().map((run) => run.id)).size, 2);
});

test("a waiting message named as the session's last turn starts, and never reads as failed on the way", async (t) => {
  const f = fixture(t);
  const first = await f.start("begin");
  await finished(f, first.job_id);
  const late = await waitFor(f, first.agent_session_id, "two");
  edit(session(f, first.agent_session_id), { last_job_id: late.job_id });
  edit(jobFile(f, late.job_id, "state.json"), { createdAt: new Date(Date.now() - 60000).toISOString() });
  const look = f.codex.keepWaitingMessages({ firstMs: 10, everyMs: 200 });
  t.after(() => look.stop());
  const seen = new Set();
  for (const end = Date.now() + 8000; Date.now() < end && !seen.has("completed");) {
    for (let i = 0; i < 40; i++) seen.add(f.codex.publicStatus(late.job_id).state);
    await new Promise(setImmediate);
  }
  assert.ok(seen.has("completed") && !seen.has("failed"), [...seen].join(" "));
});

test("a message to a session at work doesn't wait for a check of the agent", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:1500 build");
  await working(f, first.job_id);
  process.env.SHAPES_CLAUDE_BINARY = path.join(f.dir, "not-there");
  const second = await f.send(first.agent_session_id, "and this");
  assert.equal((await finished(f, second.job_id)).state, "completed");
});

test("a lock from before the computer started belongs to nobody, whatever runs under its number now", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, "supervisor.lock"), before = new Date(Date.now() - os.uptime() * 1000 - 60000);
  fs.writeFileSync(file, String(process.ppid));
  assert.equal(queue.lock(file), false);
  fs.utimesSync(file, before, before);
  assert.equal(queue.lock(file), true);
  assert.equal(fs.readFileSync(file, "utf8"), String(process.pid));
});

test("of several processes that want one lock at the same moment, one gets it, also when a dead one left it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shapes-lock-"));
  const code = `const { lock } = require(${JSON.stringify(require.resolve("../src/session-queue"))});
    process.on("message", ({ file, at }) => { while (Date.now() < at); const got = lock(file); setTimeout(() => process.send(got), 20); });`;
  const workers = Array.from({ length: 4 }, () => spawn(process.execPath, ["-e", code], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  t.after(() => { workers.forEach((worker) => worker.kill()); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (let round = 0; round < 100; round++) {
    const file = path.join(dir, `lock-${round}`), at = Date.now() + (round ? 5 : 1000);
    if (round % 2) fs.writeFileSync(file, "999999");
    const got = await Promise.all(workers.map((worker) => new Promise((resolve) => { worker.once("message", resolve); worker.send({ file, at }); })));
    assert.equal(got.filter(Boolean).length, 1, `round ${round}`);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => !/^lock-\d+$/.test(name)), []);
});
