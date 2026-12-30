"use strict";

const { createHash } = require("node:crypto");
const { createPlanClient } = require("./chatgpt-plan");

// The regular tunnel credential alone cannot authorize an account action.
// Redeem a one-use ticket against the paired API with this device's own
// credential. The app binds the exact intent to the ticket, including text and engine.
function createPlanRelay({ directory, owner, device, current, claim, create = createPlanClient }) {
  let client, principal, closed = false;
  const stopped = new Map();
  const active = () => !closed && current() === true;
  async function handle({ ticket, payload }, response) {
    if (!active() || !/^[\w-]{43}$/.test(ticket) || typeof ticket !== "string") throw Error("ticket");
    if (typeof payload !== "string" || payload.length > 250000) throw Error("payload");
    const digest = createHash("sha256").update(payload).digest("hex");
    for (const [key, expires] of stopped) if (expires < Date.now()) stopped.delete(key);
    const grant = await claim(ticket, digest);
    if (!active() || !grant?.success || !device || grant.device !== device ||
        typeof grant.owner !== "string" || !grant.owner || (owner && owner !== grant.owner) ||
        (principal && principal !== grant.owner) || response.destroyed) throw Error("account");
    principal = grant.owner;
    client ||= create({ directory, owner: principal, device, current: active });
    const action = JSON.parse(payload);
    const { op, account, id } = action;
    const selected = () => client.status().accounts.find(a => a.selected)?.id;
    try {
      switch (op) {
        case "status": return client.status();
        case "connect": return await client.begin(account);
        case "stop": client.cancelLogin(); return client.status();
        case "disconnect": {
          const result = await client.disconnect(account);
          return { ...client.status(), ...result };
        }
        case "cancel":
          stopped.set(id, Date.now() + 90000);
          client.cancel(id);
          return { state: "cancelled" };
      }
      if (!account || account !== selected()) return { state: "reconnect" };
      if (op === "pause") return client.pause(action.paused);
      if (op === "models") {
        const models = await client.models();
        if (account !== selected()) return { state: "reconnect" };
        return { state: "ready", models };
      }
      if (op !== "reply" || typeof id !== "string" || !id ||
          !Array.isArray(action.history) || action.history.length > 12 ||
          !action.history.every(item => ["assistant", "user"].includes(item?.role) &&
            typeof item.content === "string" && item.content.length <= 16000)) throw Error("forbidden");
      if (stopped.has(id)) return { state: "cancelled" };
      let text = "";
      const abort = () => client.cancel(id);
      response.once("close", abort);
      try {
        const state = await client.reply({ id, room: action.room, text: action.text, engine: action.engine,
          actor: principal, device, trigger: "owner", foreground: true, visibility: "private",
          history: action.history.map(({ role, content }) => ({ role, content })) },
        () => active() && !stopped.has(id) && !response.destroyed && account === selected(), delta => { text += delta; });
        return { state, text: ["completed", "interrupted"].includes(state) ? text : "" };
      } finally { response.off("close", abort); }
    } catch (error) {
      return { state: ["busy", "paused", "duplicate", "reconnect", "limit", "cancelled", "unavailable",
        "interrupted", "accounts_full"].includes(error.message) ? error.message : "failed" };
    }
  }
  return { handle, close() { closed = true; client?.close(); } };
}

module.exports = { createPlanRelay };
