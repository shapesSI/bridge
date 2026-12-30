"use strict";

// Plan credentials live only in a single owner's private Bridge profile. The
// shape server supplies authenticated intent, never arbitrary OpenAI requests.
const crypto = require("node:crypto");
const http = require("node:http");
const { stateForDirectory } = require("./state");
const { openBrowser } = require("./personal-codex");
const issuer = "https://auth.openai.com";
const api = "https://api.openai.com/v1";
const dynamic = "dynamic_agent_client";
const tokenURL = issuer + "/api/accounts/oauth/token";
const direct = "chatgpt.tokens.use.direct";
const random = () => crypto.randomBytes(32).toString("base64url");
const hash = value => crypto.createHash("sha256").update(value).digest("base64url");
const fail = code => { throw new Error(code); };
const present = s => typeof s === "string" && s.length > 0;
const parse = part => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const locked = new Set();

async function verifyIdentity(jwt, client, nonce, request) {
  if (!present(jwt) || jwt.length > 32768) fail("identity");
  const parts = jwt.split(".");
  if (parts.length !== 3) fail("identity");
  const [header, body, signature] = parts;
  const { alg, kid, crit } = parse(header);
  if (alg !== "RS256" || !present(kid) || crit) fail("identity");
  const keys = await request(issuer + "/.well-known/jwks.json", { redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!keys.ok) fail("unavailable");
  const jwk = (await keys.json()).keys.find(k => k.kid === kid && k.kty === "RSA" &&
    (!k.use || k.use === "sig") && (!k.alg || k.alg === alg));
  if (!jwk || !crypto.verify("RSA-SHA256", Buffer.from(header + "." + body),
    crypto.createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url"))) fail("identity");
  const p = parse(body), now = Date.now() / 1000;
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (p.iss !== issuer || !aud.includes(client) || ((aud.length > 1 || p.azp !== undefined) && p.azp !== client) ||
    !present(p.sub) || !Number.isFinite(p.exp) || p.exp <= now || !Number.isFinite(p.iat) ||
    p.iat > now + 30 || (p.nbf !== undefined && !(Number.isFinite(p.nbf) && p.nbf <= now)) ||
    (nonce != null && p.nonce !== nonce)) fail("identity");
  return { sub: p.sub, email: p.email_verified === true && present(p.email) ? p.email.slice(0, 254) : null };
}

async function* streamEvents(body) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 2_000_000) fail("interrupted");
    let end;
    while ((end = /\r?\n\r?\n/.exec(pending))) {
      const raw = pending.slice(0, end.index);
      pending = pending.slice(end.index + end[0].length);
      const payload = raw.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
      if (payload && payload !== "[DONE]") yield JSON.parse(payload);
    }
  }
}

function providerFailure(status, code) {
  if (status === 401 || code === "invalid_grant") return "reconnect";
  if (code === "usage_limit_reached" || code === "insufficient_quota" || code === "chatgpt_usage_limit_reached") return "limit";
  if (status === 429) return "busy";
  if (status === 403) return "unavailable";
  return "interrupted";
}

function createPlanClient({ directory, owner, device, current, request = fetch, open = openBrowser }) {
  if (!present(owner) || !present(device) || typeof current !== "function") fail("account");
  const store = stateForDirectory(directory);
  const id = hash(JSON.stringify([owner, device]));
  const name = "chatgpt-" + id;
  if (locked.has(directory)) fail("busy");
  locked.add(directory);
  let closed = false, pending = null, flight = null, refresh = null, revision = 0;
  let last = "idle";
  const active = () => !closed && current(owner, device) === true;
  const check = () => { if (!active()) fail("account"); };
  const save = value => store.write(name, value, { durable: true });
  const read = () => store.read(name, { maxBytes: 524288 }) || { accounts: [] };
  const selected = data => data.accounts.find(a => a.client === data.selected);
  function status() {
    check();
    const data = read(), account = selected(data);
    return { state: pending ? "waiting" : last, paused: data.paused === true, enabled: !!account?.scopes?.includes(direct) && !!account.access,
      accounts: data.accounts.map((a, i) => ({ id: hash(a.client), label: a.email || "ChatGPT", number: i + 1,
        selected: a === account, connected: !!a.access })) };
  }
  async function token(fields, signal) {
    const res = await request(tokenURL, { method: "POST", redirect: "error", signal,
      body: new URLSearchParams({ ...fields, resource: api }) });
    const data = await res.json();
    if (!res.ok) fail(providerFailure(res.status, data.error));
    return data;
  }
  function updated(previous, result, isRefresh) {
    const scopes = typeof result.scope === "string" ? result.scope.split(" ") : isRefresh ? previous.scopes : [];
    if (scopes.includes(direct) && (!present(result.access_token) || !Number.isFinite(result.expires_in) || result.expires_in <= 0)) fail("grant");
    return { ...previous, scopes, access: result.access_token || null, refresh: result.refresh_token || (isRefresh && previous.refresh) || null,
      identity: result.id_token || previous.identity, expires: Date.now() + 1000 * (result.expires_in || 0) };
  }
  function stopLogin(state = "cancelled") {
    const attempt = pending;
    if (!attempt) return;
    pending = null; last = state;
    clearTimeout(attempt.timer);
    attempt.abort.abort();
    attempt.server.close();
  }
  async function begin(accountKey) {
    check();
    if (pending || flight || refresh) fail("busy");
    const data = read();
    const stored = accountKey ? data.accounts.find(a => hash(a.client) === accountKey) : null;
    if (accountKey && !stored) fail("account");
    if (!stored && data.accounts.length >= 8) fail("accounts_full");
    let host = store.read("chatgpt-host", { maxBytes: 1024 });
    if (!host) {
      host = { id: "urn:uuid:" + crypto.randomUUID() };
      store.write("chatgpt-host", host, { durable: true });
    }
    const nonce = random(), state = random(), verifier = random();
    const attempt = { abort: new AbortController() };
    let origin, redirect, consumed = false;
    const server = http.createServer(async (req, res) => {
      const send = (code, text) => res.writeHead(code, { "cache-control": "no-store",
        "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer",
        "content-type": "text/plain; charset=utf-8", connection: "close" }).end(text);
      if (req.method !== "GET" || !origin || req.headers.host !== new URL(origin).host ||
        !req.url.startsWith("/auth/callback?")) return send(404, "Not found");
      const query = new URL(req.url, origin).searchParams;
      if (pending !== attempt || consumed || query.getAll("state").length !== 1 || query.get("state") !== state)
        return send(400, "Invalid or expired sign-in.");
      consumed = true;
      try {
        check();
        if (query.has("error")) fail("cancelled");
        const issued = query.get("client_id") ?? stored?.client;
        if (!present(issued) || issued === dynamic || issued.length > 512 || query.getAll("client_id").length > 1 ||
          (stored && issued !== stored.client) || query.getAll("code").length !== 1 || !query.get("code")) fail("invalid");
        const grant = await token({ client_id: issued, code: query.get("code"), redirect_uri: redirect,
          grant_type: "authorization_code", code_verifier: verifier }, attempt.abort.signal);
        const claims = await verifyIdentity(grant.id_token, issued, nonce, request);
        if (pending !== attempt || !active()) fail("expired");
        const old = data.accounts.find(a => a.client === issued);
        if (old && old.sub !== claims.sub) fail("identity");
        const account = updated({ ...claims, client: issued }, grant, false);
        data.accounts = [...data.accounts.filter(a => a.client !== issued), account];
        data.selected = issued;
        data.paused = false;
        save(data); revision++;
        const ready = account.scopes.includes(direct);
        send(200, ready ? "ChatGPT connected. Return to shapesSI." : "Signed in. Plan access is off. Return to shapesSI.");
        stopLogin(ready ? "connected" : "identity_only");
      } catch (err) {
        send(400, "Sign-in did not finish. Return to shapesSI.");
        if (pending === attempt) stopLogin(err.message === "cancelled" ? "cancelled" : "failed");
      }
    });
    attempt.server = server;
    pending = attempt;
    attempt.timer = setTimeout(() => { if (pending === attempt) stopLogin("expired"); }, 300000);
    try {
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      if (pending !== attempt || !active()) fail("expired");
      origin = "http://127.0.0.1:" + server.address().port;
      redirect = origin + "/auth/callback";
      const params = new URLSearchParams({ client_id: stored?.client || dynamic, ext_agent_host_id: host.id,
        response_type: "code", redirect_uri: redirect, resource: api, state, nonce,
        scope: "openid profile email offline_access resource.invoke " + direct,
        code_challenge: hash(verifier), code_challenge_method: "S256" });
      if (!stored) params.set("agent_name_hint", "shapesSI Bridge");
      // Keep ID tokens out of process arguments and browser history.
      if (stored?.email) params.set("login_hint", stored.email);
      await open(issuer + "/api/accounts/authorize?" + params);
      return status();
    } catch {
      if (pending === attempt) stopLogin("failed");
      fail("login_failed");
    }
  }
  async function validAccount() {
    check();
    const data = read(), account = selected(data);
    if (data.paused) fail("paused");
    if (!account?.access || !account.scopes.includes(direct)) fail("reconnect");
    if (account.expires > Date.now() + 60000) return account;
    if (!account.refresh) fail("reconnect");
    if (refresh) return refresh;
    const generation = revision;
    refresh = (async () => {
      const result = await token({ grant_type: "refresh_token", refresh_token: account.refresh, client_id: account.client },
        AbortSignal.timeout(12000));
      if (result.id_token && (await verifyIdentity(result.id_token, account.client, null, request)).sub !== account.sub) fail("identity");
      if (generation !== revision || !active()) fail("cancelled");
      const next = updated(account, result, true);
      data.accounts[data.accounts.indexOf(account)] = next; save(data);
      if (!next.scopes.includes(direct)) fail("unavailable");
      return next;
    })().finally(() => { refresh = null; });
    return refresh;
  }
  async function models(signal = AbortSignal.timeout(15000)) {
    const account = await validAccount();
    const res = await request(api + "/models", { headers: { Authorization: "Bearer " + account.access }, signal, redirect: "error" });
    if (!res.ok) fail(providerFailure(res.status));
    check();
    const catalog = (await res.json()).models;
    if (!Array.isArray(catalog)) fail("unavailable");
    return catalog.filter(m => m?.visibility === "list" && present(m.slug) && m.slug.length <= 128)
      .slice(0, 100).map(m => ({ id: m.slug, name: present(m.display_name) ? m.display_name.slice(0, 128) : m.slug }));
  }
  // The host resolves chat membership and the explicit owner's intent before admission.
  async function reply(turn, admit, delta) {
    check();
    if (pending || flight) fail("busy");
    if (typeof admit !== "function" || turn.actor !== owner || turn.device !== device || !present(turn.room) ||
        !present(turn.id) || !present(turn.text) || turn.text.length > 32000 || turn.text.trim() === "" ||
        turn.visibility !== "private" || turn.trigger !== "owner" || turn.foreground !== true ||
        !(await admit(turn))) fail("forbidden");
    check();
    if (pending || flight) fail("busy");
    const key = "chatgpt-turn-" + hash(JSON.stringify([owner,device,turn.room,turn.id]));
    if (store.read(key)) fail("duplicate");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 90000);
    flight = { abort, id: turn.id };
    let result = "interrupted";
    try {
      const available = await models(abort.signal);
      if (!available.some(m => m.id === turn.engine)) fail("unavailable");
      const account = await validAccount();
      if (!await admit(turn) || abort.signal.aborted || !active()) fail("cancelled");
      store.write(key, { state: "submitted" }, { durable: true });
      const res = await request(api + "/responses", { method: "POST", redirect: "error", signal: abort.signal,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.access },
        body: JSON.stringify({ model: turn.engine, store: false, stream: true,
          input: [...(turn.history || []), { role: "user", content: turn.text }] }) });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        fail(providerFailure(res.status, body.error?.code));
      }
      let bytes = 0;
      for await (const event of streamEvents(res.body)) {
        if (abort.signal.aborted || !active()) fail("cancelled");
        if (event.type === "response.output_text.delta" && present(event.delta)) {
          bytes += Buffer.byteLength(event.delta);
          if (bytes > 512000) fail("interrupted");
          await delta(event.delta);
        } else if (event.type === "response.completed") {
          if (bytes && (!event.response?.status || event.response.status === "completed") && await admit(turn) && active() && !abort.signal.aborted) result = "completed";
          break;
        } else if (["error","response.failed","response.incomplete"].includes(event.type)) {
          fail(providerFailure(null, event.code || event.response?.error?.code));
        }
      }
    } catch (err) {
      if (abort.signal.aborted || !active()) result = "cancelled";
      else if (["reconnect","unavailable","cancelled","limit","busy","paused"].includes(err.message)) result = err.message;
    } finally {
      clearTimeout(timer); flight = null;
      if (store.read(key)) store.write(key, { state: result }, { durable: true });
    }
    return result;
  }
  async function disconnect(accountKey) {
    check();
    stopLogin(); revision++; flight?.abort.abort();
    const data = read(), account = data.accounts.find(a => hash(a.client) === accountKey);
    if (!account) fail("account");
    const refreshToken = account.refresh || account.access;
    data.accounts[data.accounts.indexOf(account)] = { client: account.client, sub: account.sub, email: account.email, scopes: [] };
    if (data.selected === account.client) delete data.selected;
    save(data); last = "disconnected";
    if (!refreshToken) return { revoked: false };
    try {
      const config = await request(issuer + "/.well-known/openid-configuration", { redirect: "error", signal: AbortSignal.timeout(8000) });
      const endpoint = (await config.json()).revocation_endpoint;
      if (new URL(endpoint).origin !== issuer) fail("endpoint");
      const result = await request(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ client_id: account.client, token_type_hint: account.refresh ? "refresh_token" : "access_token", token: refreshToken }) });
      return { revoked: result.status === 200 };
    } catch { return { revoked: false }; }
  }
  return { begin, status, models, reply, disconnect,
    pause(value) {
      check();
      if (pending || flight || refresh) fail("busy");
      const data = read();
      if (!selected(data)?.access || typeof value !== "boolean") fail("account");
      save({ ...data, paused: value });
      return status();
    },
    cancelLogin() { check(); stopLogin(); },
    cancel(id) { check(); if (flight?.id === id) flight.abort.abort(); },
    close() { closed = true; revision++; flight?.abort.abort(); stopLogin(); locked.delete(directory); } };
}

module.exports = { createPlanClient };
