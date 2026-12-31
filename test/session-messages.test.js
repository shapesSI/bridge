"use strict";

// Messages to a coding session that is working: kept in order, delivered into
// the running turn or as the next one, and never answered with "send it again".

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { fixture, reaches, finished, working, sleep, SCOPE } = require("./fixtures/claude-session");

test("a message to a working session goes into the running turn at its next step", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:900 build");
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "also the tests", { requestKey: "k".repeat(20) });
  assert.deepEqual([second.state, second.delivery, second.joined_job_id], ["running", "delivered", first.job_id]);
  assert.ok(Date.parse(second.delivered_at));
  // A retry of the same request is the same message.
  const again = await f.send(first.agent_session_id, "also the tests", { requestKey: "k".repeat(20) });
  assert.deepEqual([again.job_id, again.deduplicated], [second.job_id, true]);
  const [one, two] = [await finished(f, first.job_id), await finished(f, second.job_id)];
  assert.deepEqual([one.state, two.state, two.joined_job_id], ["completed", "completed", first.job_id]);
  assert.equal(one.final, "answer to work:900 build + also the tests");
  assert.equal(two.final, one.final);
  assert.equal(f.processes().length, 1);
  const session = await f.codex.sessionStatus({ agentSessionId: first.agent_session_id, sessionScope: SCOPE });
  assert.deepEqual([session.turns, session.last_turn.job_id, session.waiting_messages], [2, second.job_id, 0]);
});

test("an answer ends the turn while a command still runs, and the session takes the next message", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:1800 start the page");
  const done = await finished(f, first.job_id);
  assert.deepEqual([done.state, done.final, done.left_running, done.exit_code, done.error], ["completed", "answer to command:1800 start the page", 1, 0, null]);
  const second = await f.send(first.agent_session_id, "what is 2+3");
  assert.deepEqual([second.delivery, second.joined_job_id], ["delivered", undefined]);
  const answer = await finished(f, second.job_id);
  assert.deepEqual([answer.state, answer.final], ["completed", "answer to what is 2+3"]);
  // The command ends, and the job that started it goes on by itself.
  const later = await reaches(f, first.job_id, (status) => status.resumed === 1 && status.state === "completed");
  assert.deepEqual([later.final, later.left_running], ["command ended", undefined]);
  assert.equal(f.codex.publicStatus(second.job_id).final, "answer to what is 2+3");
  assert.equal(f.processes().length, 1);
});

test("an empty result after a good answer changes nothing", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:400 quiet run the tests");
  assert.equal((await finished(f, first.job_id)).left_running, 1);
  const later = await reaches(f, first.job_id, (status) => !status.left_running);
  await sleep(400);
  const end = f.codex.publicStatus(first.job_id);
  assert.deepEqual([later.state, end.state, end.final, end.resumed, end.error], ["completed", "completed", "answer to command:400 quiet run the tests", undefined, null]);
});

test("a run without a session keeps its answer when its last turn is empty", async (t) => {
  const f = fixture(t);
  const run = await f.codex.startJob({ prompt: "command:400 quiet run the tests", cwd: path.join(f.dir, "work"), agent: "claude", sandbox: "workspace-write" });
  const end = await finished(f, run.job_id);
  assert.deepEqual([end.state, end.final, end.exit_code, end.error], ["completed", "answer to command:400 quiet run the tests", 0, null]);
});

test("a job waits for its own helpers, and a message meanwhile gets its own answer", async (t) => {
  const f = fixture(t);
  const first = await f.start("helper:1300 look around");
  await reaches(f, first.job_id, (status) => status.final);
  const second = await f.send(first.agent_session_id, "quick question");
  assert.equal((await finished(f, second.job_id)).final, "answer to quick question");
  assert.equal(f.codex.publicStatus(first.job_id).state, "running");
  const end = await finished(f, first.job_id);
  assert.deepEqual([end.state, end.final, end.resumed], ["completed", "helper report", undefined]);
});

test("messages sent at once keep their order", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:900 build");
  const sent = await Promise.all(["one", "two", "three"].map((text) => f.send(first.agent_session_id, text)));
  for (const { job_id: id } of [first, ...sent]) assert.equal((await finished(f, id)).state, "completed");
  assert.deepEqual(f.taken(), ["work:900 build", "one", "two", "three"]);
});
