"use strict";

// Messages to a coding session that is working: kept in order, delivered into
// the running turn or as the next one, and never answered with "send it again".

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { fixture, reaches, finished, working, sleep, SCOPE } = require("./fixtures/claude-session");

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("a message to a working session goes into the running turn at its next step", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:900 build", { title: "The build" });
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "also the tests", { requestKey: "k".repeat(20) });
  assert.deepEqual([second.state, second.delivery, second.joined_job_id], ["running", "delivered", first.job_id]);
  assert.ok(Date.parse(second.delivered_at));
  assert.equal(second.session_title, "The build");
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

test("every turn of a session asks for changes with the editing tools, also a message that waited", async (t) => {
  const f = fixture(t);
  const first = await f.start("work:600 change the page");
  await working(f, first.job_id);
  await finished(f, (await f.send(first.agent_session_id, "and the title")).job_id);
  const [{ start: pid }] = f.processes();
  for (let i = 0; i < 200 && alive(pid); i++) await sleep(25);
  await finished(f, (await f.send(first.agent_session_id, "one more")).job_id);
  const runs = f.processes();
  assert.equal(runs.length, 2);
  for (const { args } of runs) assert.match(args[args.indexOf("--append-system-prompt") + 1], /Edit and Write tools/);
  const read = await f.start("only look", { sandbox: "read-only" });
  await finished(f, read.job_id);
  assert.ok(!f.processes().at(-1).args.includes("--append-system-prompt"));
});

test("an answer ends the job while the server it started stays on, and the session takes the next message", async (t) => {
  const f = fixture(t);
  const first = await f.start("forever start the page");
  const done = await finished(f, first.job_id);
  assert.deepEqual([done.state, done.final, done.left_running, done.exit_code, done.error], ["completed", "answer to forever start the page", 1, 0, null]);
  const second = await f.send(first.agent_session_id, "what is 2+3");
  const answer = await finished(f, second.job_id);
  assert.deepEqual([answer.state, answer.final, answer.delivery, answer.joined_job_id], ["completed", "answer to what is 2+3", "delivered", undefined]);
  assert.deepEqual([f.codex.publicStatus(first.job_id).final, f.processes().length], ["answer to forever start the page", 1]);
});

test("a job that waits for its tests goes on until they are done, and a message meanwhile is answered at once", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:2600 start the tests");
  const waiting = await reaches(f, first.job_id, (status) => status.activity?.text === "Waiting on a command it left running");
  assert.deepEqual([waiting.state, waiting.final], ["running", "answer to command:2600 start the tests"]);
  const second = await f.send(first.agent_session_id, "what is 2+3");
  assert.deepEqual([(await finished(f, second.job_id)).final, f.codex.publicStatus(first.job_id).state], ["answer to what is 2+3", "running"]);
  const session = await f.codex.sessionStatus({ agentSessionId: first.agent_session_id, sessionScope: SCOPE });
  assert.deepEqual([session.state, session.last_turn.job_id], ["running", first.job_id]);
  const end = await finished(f, first.job_id);
  assert.deepEqual([end.state, end.final, end.resumed, end.left_running], ["completed", "command ended", undefined, undefined]);
  assert.deepEqual([f.codex.publicStatus(second.job_id).final, f.processes().length], ["answer to what is 2+3", 1]);
});

test("a command that takes too long no longer holds its job, which goes on by itself later", async (t) => {
  const f = fixture(t, { SHAPES_SESSION_HOLD_MS: "400" });
  const first = await f.start("command:2000 build everything");
  const done = await finished(f, first.job_id);
  assert.deepEqual([done.state, done.final, done.left_running], ["completed", "answer to command:2000 build everything", 1]);
  const later = await reaches(f, first.job_id, (status) => status.resumed === 1 && status.state === "completed");
  assert.deepEqual([later.final, later.left_running], ["command ended", undefined]);
});

test("Stop for a job that only waits leaves the others at work", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:20000 start the tests");
  await reaches(f, first.job_id, (status) => status.activity?.text === "Waiting on a command it left running");
  const second = await f.send(first.agent_session_id, "work:1200 fix the header");
  await working(f, second.job_id);
  assert.equal(f.codex.cancelJob(first.job_id).cleanup_confirmed, undefined);
  assert.equal((await finished(f, first.job_id)).state, "cancelled");
  assert.equal(f.codex.cancelJob(first.job_id).cleanup_confirmed, true);
  assert.equal(f.codex.publicStatus(second.job_id).state, "running");
  assert.deepEqual([(await finished(f, second.job_id)).final, f.codex.publicStatus(first.job_id).state], ["answer to work:1200 fix the header", "cancelled"]);
});

test("Stop for a message ends its turn, not the test run another one waits for", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:6000 run the tests");
  await reaches(f, first.job_id, (status) => status.activity?.text === "Waiting on a command it left running");
  const second = await f.send(first.agent_session_id, "work:9000 quick question");
  await working(f, second.job_id);
  f.codex.cancelJob(second.job_id);
  assert.equal((await finished(f, second.job_id)).state, "cancelled");
  assert.equal(f.codex.publicStatus(first.job_id).state, "running");

  // The same for a question that is stopped instead of answered.
  const third = await f.send(first.agent_session_id, "ask to push");
  const { pending_requests: [question] } = await reaches(f, third.job_id, (status) => status.pending_requests?.length);
  f.codex.respondJob(third.job_id, question.id, { decision: "cancel" });
  assert.equal((await finished(f, third.job_id)).state, "cancelled");

  const fourth = await f.send(first.agent_session_id, "and now");
  assert.equal((await finished(f, fourth.job_id)).final, "answer to and now");
  assert.equal((await finished(f, first.job_id)).final, "command ended");
  assert.deepEqual([f.processes().length, f.log().filter((line) => line.interrupted).length], [1, 2]);
});

test("an empty result after a good answer changes nothing", async (t) => {
  const f = fixture(t);
  const first = await f.start("command:400 quiet run the tests");
  const end = await finished(f, first.job_id);
  assert.deepEqual([end.state, end.final, end.resumed, end.error], ["completed", "answer to command:400 quiet run the tests", undefined, null]);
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
