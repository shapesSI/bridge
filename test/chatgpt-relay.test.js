"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { fixture } = require("./chatgpt-fixture.cjs");
const { createPlanRelay } = require("../src/chatgpt-relay");
const { startServer } = require("../src/server");

test("paired HTTP channel binds one-use intent, active account, cancellation and computer", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "plan-http-"));
  const device = "fixture-computer", owner = "fixture-owner", token = crypto.randomUUID();
  const tickets = new Map();
  const fake = fixture(directory, owner);
  let current = true;
  const plan = createPlanRelay({ directory, owner, device, current: () => current, create: () => fake.client,
    claim: async (ticket, digest) => {
      const record = tickets.get(ticket);
      tickets.delete(ticket);
      if (record?.digest !== digest) throw Error("denied");
      return record;
    } });
  const server = await startServer({ port: 0, token, plan });
  t.after(() => {
    server.closeAllConnections(); server.close(); plan.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const envelope = (action, who = owner) => {
    const payload = JSON.stringify(action), ticket = crypto.randomBytes(32).toString("base64url");
    tickets.set(ticket, { success: true, device, owner: who, digest: crypto.createHash("sha256").update(payload).digest("hex") });
    return { ticket, payload };
  };
  const request = (body, secret = token) => fetch("http://127.0.0.1:" + server.address().port + "/chatgpt", {
    method: "POST", headers: { "x-token": secret, connection: "close" }, body: JSON.stringify(body),
  });
  const call = async action => (await request(envelope(action))).json();
  const start = envelope({ op: "connect" });
  assert.equal((await request(start, "other")).status, 401);
  assert.equal((await request(envelope({ op: "status" }, "other"))).status, 403);
  assert.equal((await request({ ...envelope({ op: "status" }), payload: start.payload })).status, 403);
  assert.equal((await request(start)).status, 200);
  assert.equal((await request(start)).status, 403);
  assert.equal((await fetch(fake.callback())).status, 200);
  const result = await call({ op: "status" });
  assert.equal(result.enabled, true);
  assert.doesNotMatch(JSON.stringify(result), /token|secret|fixture_/);
  const account = result.accounts[0].id;
  assert.deepEqual((await call({ op: "models", account })).models, [{ id: "sample-text", name: "Sample GPT" }]);
  const turn = { op: "reply", id: crypto.randomUUID(), room: "private", history: [], engine: "sample-text", text: "Hello", account };
  assert.equal((await call({ ...turn, account: "wrong" })).state, "reconnect");
  assert.equal((await call({ op: "pause", account, paused: true })).paused, true);
  assert.equal((await call(turn)).state, "paused");
  await call({ op: "pause", account, paused: false });
  await call({ op: "cancel", id: turn.id });
  assert.equal((await call(turn)).state, "cancelled");
  assert.equal(fake.state.count, 0);
  turn.id = crypto.randomUUID();
  assert.equal((await call(turn)).state, "completed");
  assert.equal((await call(turn)).state, "duplicate");
  assert.equal(fake.state.count, 1);
  assert.equal((await call({ op: "disconnect", account })).enabled, false);
  current = false;
  assert.equal((await request(envelope({ op: "status" }))).status, 403);
});
