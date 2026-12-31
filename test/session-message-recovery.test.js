"use strict";

// Waiting messages survive what ends or blocks the session they wait for: the
// Bridge stopping, a usage limit, the person working in their own app.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const queue = require("../src/session-queue");
const { fixture, reaches, finished, working, until, sleep, SCOPE } = require("./fixtures/claude-session");

const state = (f, id) => JSON.parse(fs.readFileSync(path.join(f.env.SHAPES_CODEX_JOB_DIR, id, "state.json"), "utf8"));
const change = (f, id, work) => {
  const file = path.join(f.env.SHAPES_CODEX_JOB_DIR, id, "state.json"), value = state(f, id);
  work(value);
  fs.writeFileSync(file, JSON.stringify(value));
};
function keepWaiting(t, f) {
  const keeper = f.codex.keepWaitingMessages({ firstMs: 10, everyMs: 200 });
  t.after(() => keeper.stop());
}
const held = (f, id, sessionId, status) => fs.writeFileSync(f.env.FAKE_ACTIVE, status ? JSON.stringify([{ sessionId, kind: "interactive", status, pid: process.pid }]) : "[]");

test("a message that waits when the Bridge stops goes out after it is back", async (t) => {
  const f = fixture(t, { FAKE_OLD: "1" });
  const first = await f.start("work:20000 build");
  await working(f, first.job_id);
  const second = await f.send(first.agent_session_id, "and then this");
  process.kill(state(f, first.job_id).supervisorPid, "SIGTERM");
  assert.equal((await finished(f, first.job_id)).error_type, "bridge_stopped");
  await sleep(300);
  const waits = f.codex.publicStatus(second.job_id);
  assert.deepEqual([waits.state, waits.delivery], ["queued", "waiting"]);
  keepWaiting(t, f);
  const end = await finished(f, second.job_id);
  assert.deepEqual([end.state, end.final, end.delivery], ["completed", "answer to and then this", "delivered"]);
});

test("a message Claude Code had not taken yet goes back to waiting when its process dies", async (t) => {
  const f = fixture(t);
  const first = await f.start("ask push");
  await reaches(f, first.job_id, (status) => status.pending_requests?.length);
  const second = await f.send(first.agent_session_id, "and then this");
  await until(() => fs.existsSync(path.join(f.env.SHAPES_CODEX_JOB_DIR, second.job_id, "supervisor.lock")), Boolean);
  const { supervisorPid } = state(f, first.job_id);
  process.kill(supervisorPid, "SIGKILL");
  process.kill(-f.processes()[0].start, "SIGKILL");
  await until(() => { try { process.kill(supervisorPid, 0); return false; } catch { return true; } }, Boolean);
  keepWaiting(t, f);
  assert.equal((await finished(f, second.job_id)).final, "answer to and then this");
  assert.equal(f.codex.publicStatus(first.job_id).state, "failed");
});

// A turn that hits the account's limit while a message waits behind it.
async function limited(f) {
  const first = await f.start("ask limit");
  const { pending_requests: [request] } = await reaches(f, first.job_id, (status) => status.pending_requests?.length);
  const second = await f.send(first.agent_session_id, "and then this");
  assert.equal(second.delivery, "waiting");
  f.codex.respondJob(first.job_id, request.id, { decision: "accept" });
  return { first, second };
}

test("at a usage limit messages wait until it resets, and are not spent on it", async (t) => {
  const f = fixture(t, { FAKE_RESET: String(Math.floor(Date.now() / 1000) + 3600) });
  const { first, second } = await limited(f);
  const failed = await finished(f, first.job_id);
  assert.deepEqual([failed.state, failed.error_type], ["failed", "agent_error"]);
  assert.match(failed.error, /usage or rate limit/);
  const waits = await reaches(f, second.job_id, (status) => status.waiting_reason === "usage_limit");
  assert.deepEqual([waits.state, waits.delivery], ["queued", "waiting"]);
  assert.ok(Date.parse(waits.waiting_until) > Date.now() + 3500000);
  keepWaiting(t, f);
  await sleep(500);
  assert.equal(f.codex.publicStatus(second.job_id).delivery, "waiting");
  change(f, second.job_id, (value) => { value.waiting.until = new Date(Date.now() - 1000).toISOString(); });
  assert.equal((await finished(f, second.job_id)).final, "answer to and then this");
});

test("a new message tries again before the limit ends; while it still holds, all wait on in their order", async (t) => {
  const f = fixture(t, { FAKE_RESET: String(Math.floor(Date.now() / 1000) + 3600) });
  t.after(() => { delete process.env.FAKE_LIMITED; });
  process.env.FAKE_LIMITED = path.join(f.dir, "limited");
  const { first, second } = await limited(f);
  await finished(f, first.job_id);
  await reaches(f, second.job_id, (status) => status.waiting_reason === "usage_limit");
  // What is sent while a process lets go is only tried at the next look.
  const closed = () => until(() => queue.host(path.join(f.env.SHAPES_CODEX_JOB_DIR, "sessions"), "claude", first.agent_session_id), (host) => !host);
  await closed();
  fs.writeFileSync(process.env.FAKE_LIMITED, "");
  const before = f.taken().length;
  const third = await f.send(first.agent_session_id, "does it work again?");
  await until(() => f.taken(), (taken) => taken.length > before, "It was not tried");
  for (const { job_id } of [second, third]) {
    const waits = await reaches(f, job_id, (status) => status.waiting_reason === "usage_limit");
    assert.deepEqual([waits.state, waits.delivery, waits.error], ["queued", "waiting", null]);
  }
  await closed();
  fs.rmSync(process.env.FAKE_LIMITED);
  const fourth = await f.send(first.agent_session_id, "and now?");
  for (const { job_id } of [second, third, fourth]) assert.equal((await finished(f, job_id)).state, "completed");
  assert.deepEqual(f.taken().slice(-3), ["and then this", "does it work again?", "and now?"]);
});

test("a message written while the limit's news still comes in is tried all the same", async (t) => {
  const f = fixture(t, { FAKE_RESET: String(Math.floor(Date.now() / 1000) + 3600), FAKE_SLOW_EXIT: "1" });
  const { first, second } = await limited(f);
  await finished(f, first.job_id);
  const third = await f.send(first.agent_session_id, "does it work again?");
  assert.equal(f.processes().length, 1, "the process that hit it is still on its way out");
  for (const { job_id } of [second, third]) assert.equal((await finished(f, job_id)).state, "completed");
  assert.deepEqual(f.taken().slice(-2), ["and then this", "does it work again?"]);
});

test("a message whose process died while taking it doesn't hold up the ones behind it", async (t) => {
  const f = fixture(t);
  const first = await f.start("begin"), id = first.agent_session_id, directory = path.join(f.env.SHAPES_CODEX_JOB_DIR, "sessions");
  await finished(f, first.job_id);
  await until(() => queue.host(directory, "claude", id), (host) => !host);
  const dead = await f.codex.startJob({ prompt: "gone", cwd: path.join(f.dir, "work"), agent: "claude", sandbox: "workspace-write", sessionScope: SCOPE,
    resumeSessionId: id, waiting: { reason: "working" } });
  const file = path.join(f.env.SHAPES_CODEX_JOB_DIR, dead.job_id, "state.json"), { waiting, ...state } = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...state, status: "running", startedAt: new Date().toISOString(), supervisorPid: 999999 }));
  const next = await f.send(id, "hello?");
  assert.equal((await finished(f, next.job_id)).final, "answer to hello?");
  assert.equal(f.codex.publicStatus(dead.job_id).state, "failed");
});

test("a usage limit without a known end says so instead of keeping a message forever", async (t) => {
  const f = fixture(t);
  const { second } = await limited(f);
  const end = await finished(f, second.job_id);
  assert.deepEqual([end.state, end.delivery], ["failed", "not_delivered"]);
  assert.match(end.error, /usage or rate limit, so this message was not delivered/);
  assert.equal(end.final, "");
});

test("while the person works in their own app a message waits, then goes on in a copy", async (t) => {
  const f = fixture(t);
  const first = await f.start("build");
  const id = first.agent_session_id;
  await finished(f, first.job_id);
  await until(() => f.codex.listSessions({ sessionScope: SCOPE }).sessions[0].state, (value) => value === "idle");
  await sleep(300);
  held(f, null, id, "busy");
  const sent = await Promise.all([f.send(id, "one"), f.send(id, "two")]);
  assert.deepEqual(sent.map((message) => [message.state, message.delivery, message.waiting_reason]),
    [["queued", "waiting", "open_elsewhere"], ["queued", "waiting", "working"]]);
  keepWaiting(t, f);
  await sleep(700);
  assert.equal(f.processes().length, 1, "never two programs in one session");
  held(f, null, id, "idle");
  const one = await finished(f, sent[0].job_id), two = await finished(f, sent[1].job_id);
  assert.deepEqual([one.forked_from, two.agent_session_id, /answer to one/.test(one.final), /two/.test(two.final)], [id, one.agent_session_id, true, true]);
  assert.notEqual(one.agent_session_id, id);
  assert.match(one.model_note, /open in the Claude app/);
  const session = await f.codex.sessionStatus({ agentSessionId: id, sessionScope: SCOPE });
  assert.deepEqual([session.agent_session_id, session.forked_from, session.turns], [one.agent_session_id, id, 2]);
});

test("a message nobody could take for a day ends, and is never sent out of the blue", async (t) => {
  const f = fixture(t);
  const first = await f.start("build");
  const id = first.agent_session_id;
  await finished(f, first.job_id);
  await sleep(300);
  held(f, null, id, "busy");
  const sent = await f.send(id, "old news");
  change(f, sent.job_id, (value) => { value.createdAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString(); });
  held(f, null, id, null);
  keepWaiting(t, f);
  const end = await finished(f, sent.job_id);
  assert.deepEqual([end.state, end.delivery, end.error_type], ["failed", "not_delivered", "not_delivered"]);
  assert.deepEqual(f.taken(), ["build"]);
});
