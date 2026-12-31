"use strict";

// Messages that can't go into the running turn, and taking them back.

const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, reaches, finished, working, until, SCOPE } = require("./fixtures/claude-session");

test("an older Claude Code that says nothing about messages takes them one turn after the other", async (t) => {
  const f = fixture(t, { FAKE_OLD: "1" });
  const first = await f.start("work:2200 build");
  await working(f, first.job_id);
  const [one, two] = [await f.send(first.agent_session_id, "one"), await f.send(first.agent_session_id, "two")];
  assert.deepEqual([one.state, one.delivery, one.waiting_reason, one.behind_job_id], ["queued", "waiting", "working", first.job_id]);
  assert.equal((await finished(f, two.job_id)).final, "answer to two");
  assert.deepEqual([(await finished(f, first.job_id)).final, (await finished(f, one.job_id)).final], ["answer to work:2200 build", "answer to one"]);
  assert.equal(f.processes().length, 1);
});

test("a read-only session, which can't be handed messages, answers them in its next run", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:1800 read", { sandbox: "read-only" });
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "and this");
  assert.equal(second.delivery, "waiting");
  const [one, two] = [await finished(f, first.job_id), await finished(f, second.job_id)];
  assert.deepEqual([one.final, two.final, two.delivery, two.joined_job_id], ["answer to work:1800 read", "answer to and this", "delivered", undefined]);
  assert.ok(f.processes()[1].args.includes("--resume"));
});

test("a message with other access waits for a run of its own", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever serve the page", { sandbox: "read-only" });
  await finished(f, first.job_id);
  const second = await f.send(first.agent_session_id, "now change it", { sandbox: "workspace-write" });
  assert.equal((await finished(f, second.job_id)).final, "answer to now change it");
  assert.deepEqual(f.processes().map((run) => run.args.includes("--permission-prompt-tool")), [false, true]);
});

test("Stop ends the turn and takes back what waits; what comes later still runs", async (t) => {
  const f = fixture(t, { FAKE_OLD: "1" });
  const first = await f.start("work:20000 build");
  await working(f, first.job_id);
  const waiting = await f.send(first.agent_session_id, "and then this");
  assert.equal(f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE }).stopped, true);
  const taken = f.codex.publicStatus(waiting.job_id);
  assert.deepEqual([taken.state, taken.delivery, taken.error], ["cancelled", "not_delivered", "Stopped before this message was delivered, so the agent never saw it."]);
  const after = await f.send(first.agent_session_id, "do this instead");
  assert.equal((await finished(f, first.job_id)).state, "cancelled");
  assert.equal((await finished(f, after.job_id)).final, "answer to do this instead");
  assert.ok(!f.taken().includes("and then this"));
});

test("one waiting message can be taken back alone, also from Claude Code's own queue", async (t) => {
  const f = fixture(t);
  const first = await f.start("ask work:200 push");
  await reaches(f, first.job_id, (status) => status.pending_requests?.length);
  const [one, two] = await Promise.all([f.send(first.agent_session_id, "one"), f.send(first.agent_session_id, "two")]);
  assert.deepEqual([one.delivery, two.delivery], ["waiting", "waiting"]);
  f.codex.cancelJob(one.job_id);
  assert.deepEqual([(await finished(f, one.job_id)).state, f.codex.publicStatus(first.job_id).state], ["cancelled", "waiting_on_user"]);
  const [request] = f.codex.publicStatus(first.job_id).pending_requests;
  f.codex.respondJob(first.job_id, request.id, { decision: "accept" });
  assert.equal((await finished(f, two.job_id)).final, "answer to ask work:200 push + two");
});

test("Stop between two turns ends a command the session left running", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever serve the page");
  assert.equal((await finished(f, first.job_id)).left_running, 1);
  assert.equal(f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE }).stopped, true);
  const end = await reaches(f, first.job_id, (status) => !status.left_running);
  assert.deepEqual([end.state, end.final], ["completed", "answer to forever serve the page"]);
  await until(() => f.codex.stopSession({ agentSessionId: first.agent_session_id, sessionScope: SCOPE }).stopped, (stopped) => stopped === false);
});

test("an approval belongs to the message that needs it", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever serve the page");
  await finished(f, first.job_id);
  const second = await f.send(first.agent_session_id, "ask push it");
  const asked = await reaches(f, second.job_id, (status) => status.pending_requests?.length);
  assert.deepEqual([asked.state, f.codex.publicStatus(first.job_id).state], ["waiting_on_user", "completed"]);
  f.codex.respondJob(second.job_id, asked.pending_requests[0].id, { decision: "accept" });
  assert.equal((await finished(f, second.job_id)).state, "completed");
});
