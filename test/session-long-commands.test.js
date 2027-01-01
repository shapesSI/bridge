"use strict";

// A command that runs on long after its job's answer: what else happens in the
// session doesn't end it without a word.

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { fixture, reaches, finished, working, SCOPE } = require("./fixtures/claude-session");

// The job has its answer, no longer waits, and its command is known not to be a server.
async function longCommand(t, ms, more = {}) {
  const f = fixture(t, { SHAPES_SESSION_HOLD_MS: "300", ...more });
  const job = await f.start(`shell:${ms} run all tests`);
  const done = await finished(f, job.job_id);
  assert.deepEqual([done.state, done.final, done.left_running], ["completed", `answer to shell:${ms} run all tests`, 1]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return { f, job, id: job.agent_session_id, answer: done.final };
}
const resumed = (f, job) => reaches(f, job.job_id, (status) => status.resumed === 1 && ["completed", "failed"].includes(status.state));

test("Stop for another message leaves a long command running, and its end is reported", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id } = await longCommand(t, 6000);
  const other = await f.send(id, "work:9000 something else");
  await working(f, other.job_id);
  f.codex.cancelJob(other.job_id);
  assert.equal((await finished(f, other.job_id)).state, "cancelled");
  const end = await resumed(f, job);
  assert.deepEqual([end.state, end.final, end.error, f.processes().length], ["completed", "command ended", null, 1]);
});

test("a message that needs a process of its own waits for a long command", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id } = await longCommand(t, 6000);
  const question = await f.send(id, "what is 2+3", { sandbox: "read-only" });
  assert.deepEqual([question.delivery, question.waiting_reason], ["waiting", "working"]);
  assert.equal((await finished(f, question.job_id)).final, "answer to what is 2+3");
  const end = f.codex.publicStatus(job.job_id);
  assert.deepEqual([end.state, end.final, end.resumed, f.processes().length], ["completed", "command ended", 1, 2]);
});

test("a message that needs a process of its own also waits until the end of the command is told", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id } = await longCommand(t, 5000, { FAKE_NEWS_MS: "2500", SHAPES_SESSION_LEAVE_MS: "5000", SHAPES_SESSION_WRITES_MS: "300" });
  // Somebody has worked in the session in their own app, so the message can't go into this process any more.
  const ours = { sessionId: id, pid: f.processes()[0].start, status: "idle" };
  const active = (rows) => fs.writeFileSync(f.env.FAKE_ACTIVE, JSON.stringify(rows));
  active([ours, { sessionId: id, kind: "interactive", status: "busy", pid: process.pid }]);
  const message = await f.send(id, "and now this");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  active([ours]);
  assert.equal((await finished(f, message.job_id)).state, "completed");
  const end = await resumed(f, job);
  assert.deepEqual([end.state, end.final, end.error], ["completed", "command ended", null]);
});

test("a long command that has to end for a waiting message says so, and the answer before it stays", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id, answer } = await longCommand(t, 60000, { SHAPES_SESSION_LONG_MS: "3000" });
  const question = await f.send(id, "what is 2+3", { sandbox: "read-only" });
  assert.equal((await finished(f, question.job_id)).final, "answer to what is 2+3");
  const end = await resumed(f, job);
  assert.deepEqual([end.state, end.error_type, end.final, end.left_running], ["failed", "command_ended", answer, undefined]);
  assert.match(end.error, /ended before it finished, because another message needed its session/);
});

test("a long command that ends with its process at a usage limit says so", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id, answer } = await longCommand(t, 60000, { FAKE_RESET: String(Math.floor(Date.now() / 1000) + 3600) });
  const ask = await f.send(id, "ask limit");
  const { pending_requests: [request] } = await reaches(f, ask.job_id, (status) => status.pending_requests?.length);
  const behind = await f.send(id, "and then this");
  f.codex.respondJob(ask.job_id, request.id, { decision: "accept" });
  assert.equal((await reaches(f, behind.job_id, (status) => status.waiting_reason === "usage_limit")).delivery, "waiting");
  const end = await resumed(f, job);
  assert.deepEqual([end.state, end.error_type, end.final], ["failed", "command_ended", answer]);
  assert.match(end.error, /hit its usage limit/);
});

test("Stop for the session ends a long command without a word: the person asked for it", { skip: process.platform === "win32" }, async (t) => {
  const { f, job, id, answer } = await longCommand(t, 60000);
  assert.equal(f.codex.stopSession({ agentSessionId: id, sessionScope: SCOPE }).stopped, true);
  const end = await reaches(f, job.job_id, (status) => !status.left_running);
  assert.deepEqual([end.state, end.final, end.resumed, end.error], ["completed", answer, undefined, null]);
});

test("a long command that ends because the bridge quits says so", { skip: process.platform === "win32" }, async (t) => {
  const { f, job } = await longCommand(t, 60000);
  const { supervisorPid } = JSON.parse(fs.readFileSync(path.join(f.env.SHAPES_CODEX_JOB_DIR, job.job_id, "state.json"), "utf8"));
  process.kill(supervisorPid, "SIGTERM");
  assert.match((await resumed(f, job)).error, /because shapesSI Bridge stopped on this computer/);
});

test("Stop for a message that joined a running turn doesn't end that turn", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:2500 build");
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "also the tests");
  assert.equal(second.joined_job_id, first.job_id);
  assert.equal(f.codex.cancelJob(second.job_id).cancel_requested, false);
  assert.deepEqual([(await finished(f, first.job_id)).state, (await finished(f, second.job_id)).state], ["completed", "completed"]);
});
