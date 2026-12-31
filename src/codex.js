"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const { selectAgent, argumentsFor, verifyInteractiveCodex, claudePermissionMode } = require("./agents");
const agentImages = require("./agent-images");
const { normalizeRequest, nativeResponse } = require("./approvals");
const { localEnvironment } = require("./local-workspace");
const { agentEnvironment } = require("./login-shell-env");
const { bundledRuntime, launchConfiguration } = require("./bundled-runtime");
const { spawnOwned, signalOwned } = require("./owned-process");
const { createNativeToolProxy } = require("./native-tool-proxy");
const { createToolBroker } = require("./native-tool-broker");
const { closeProcessGroup } = require("./process-close");
const { replaceStateFile } = require("./state");
const { normalizeSessionInput, runtimeSessionInput } = require("./session-input");
const sessions = require("./agent-sessions");
const queue = require("./session-queue");
const live = require("./live-steps");
const { runClaude } = require("./claude-run");

const MAX_OUTPUT = 64 * 1024;
const MAX_PROMPT = 64 * 1024;
const TERMINAL = new Set(["completed", "failed", "cancelled", "timed_out"]);
const BUILT_IN_TIMEOUT_SECONDS = 30 * 60;
// A supervisor gets SIGTERM or SIGINT only from outside: the app that owns the
// bridge quitting, restarting or updating, or the computer shutting down. The
// person's Stop is the cancel file, so this is never reported as their Stop.
const BRIDGE_STOPPED = Object.freeze({ errorType: "bridge_stopped",
  error: "The run stopped partway because shapesSI Bridge on this computer quit, restarted or updated, or the computer shut down. It may have made partial changes; its session can be continued." });
// A message for a working session waits for it; these say why one never reached the agent.
const NOT_DELIVERED = "Stopped before this message was delivered, so the agent never saw it.";
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
// Shown with a turn that had to continue in a copy of the session.
const FORK_NOTE = "The session was open in the Claude app or a terminal, so this message continued in a new copy of it with the same history. The copy is the one to open and follow from now on.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Only inspect failed native tool results. A page or an agent's prose can quote
// a denial without establishing that the runtime actually refused an action.
function isCodexPermissionDenial(item) {
  if (item?.type !== "mcp_tool_call" || item.server !== "cua_repl" || item.status !== "failed") return false;
  const content = item.result?.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => part?.type === "text" && typeof part.text === "string" && (
    part.text.startsWith("Browser Use rejected this action due to browser security policy.")
    || /^Computer Use is not allowed to use the app '[^'\n]+' for safety reasons\.$/.test(part.text.trim())
  ));
}

const FAILURE_HINTS = [
  ["auth_required", /not logged in|unauthori[sz]ed|\b401\b|invalid api key|authenticat|log ?in again|sign ?in again|token (?:has )?expired|refresh token/i,
    (name) => `Sign in to ${name} on this computer again, then retry.`],
  // Claude Code's plan cap reads "You've hit your monthly spend limit ... your limit resets ...".
  ["usage_limit", /usage limit|rate limit|spend(?:ing)? limit|hit your (?:[\w-]+ ){0,3}limit|limit resets|\b429\b|quota|too many requests|credit balance|out of credits/i,
    (name) => `The ${name} account on this computer hit a usage or rate limit. Wait for it to reset or check its plan, then retry.`],
  ["model_unavailable", /unknown model|invalid model|model\b[^.]{0,80}\b(?:not (?:found|supported|available)|does not exist|unsupported)/i,
    (name) => `The model configured for ${name} on this computer is unavailable. Choose a supported model in its settings, then retry.`],
  ["network_error", /stream disconnected|\bnetwork\b(?!\s+access)|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection (?:error|refused|reset)|failed to connect|could not resolve/i,
    (name) => `${name} could not reach its service from this computer. Check the internet connection, then retry.`],
];

// Agent-reported errors are short, user-facing messages; stdout/stderr logs
// stay private. Credentials, long opaque values, home paths and email
// addresses are removed regardless: the quote can reach a group chat.
function sanitizeAgentError(text) {
  if (typeof text !== "string") return "";
  return text.replace(/\b(?:sk|rk|pk|sess)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    // A URL's user:password, up to the last @ before its host.
    .replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/]*@/g, "$1[redacted]@")
    // An Authorization value whatever its scheme; elsewhere "Basic" needs a credential-shaped value ("Basic plan" stays).
    .replace(/\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)((?:basic|bearer|digest|token)\s+)?[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(basic)\s+(?=[A-Za-z0-9+/]*[\d=])[A-Za-z0-9+/]{8,}={0,2}/gi, "$1 [redacted]")
    .replace(/\b([A-Za-z0-9_-]*(?:token|key|password|passwd|secret))(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^\s/\\"']+/g, "~")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

// Claude result text can be model prose, so it is only classified, never quoted.
function failureReason({ agent, agentError, exitCode, signal, errorType, funding }) {
  const name = agentName(agent);
  const funded = funding === "shapes_credits";
  const reported = sanitizeAgentError(agentError);
  if (reported) {
    // Classify the raw text: redaction can remove the words a hint needs.
    const hint = FAILURE_HINTS.find(([, pattern]) => pattern.test(agentError));
    const advice = funded ? ({
      auth_required: "Retry the task or contact shapesSI support.",
      usage_limit: "Check shapesSI credits or retry later.",
      model_unavailable: "Retry later or contact shapesSI support.",
      network_error: "Check your internet connection, then retry.",
    }[hint?.[0]] || "Retry the task or restart shapesSI.")
      : hint ? hint[2](name) : `Open ${name} on this computer to check the problem, then retry.`;
    return { errorType: errorType || "agent_error",
      error: agent === "claude" ? `${name} reported an error before finishing. ${advice}` : `${name} reported: "${reported}". ${advice}` };
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    return { errorType: errorType || "process_error",
      error: `${name} exited with code ${exitCode} before reporting a result. ${funded ? "Retry the task or restart shapesSI." : `Open ${name} on this computer to check that it is signed in and up to date, then retry.`}` };
  }
  if (signal) {
    return { errorType: errorType || "process_error",
      error: `${name} was stopped by ${signal} before reporting a result. Make sure nothing on this computer is closing it, then retry.` };
  }
  return { errorType: errorType || "missing_completion",
    error: `${name} exited without finishing the task. ${funded ? "Update shapesSI, then retry." : `Update ${name} on this computer, then retry.`}` };
}

function privateDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Agent job storage must be a directory owned by the current user, not a symlink.");
  }
  fs.chmodSync(directory, 0o700);
  return directory;
}

function root() {
  return privateDir(path.resolve(process.env.SHAPES_CODEX_JOB_DIR || path.join(os.homedir(), ".shapes-bridge", "codex-jobs")));
}

function sessionsDirectory() { return privateDir(path.join(root(), "sessions")); }

function jobDir(id) {
  if (!UUID.test(id)) throw new Error("Invalid job ID.");
  const directory = path.join(root(), id);
  if (!fs.existsSync(directory)) throw new Error("Unknown job ID.");
  return privateDir(directory);
}

// Job files are replaced whole. On Windows a status reader in another process
// can hold the file for a moment and make the replacement fail;
// replaceStateFile waits that out within a bounded budget. If it still fails,
// this process's temporary file is removed so its next write (the terminal
// receipt, say) is not refused because the temporary name is taken.
const JOB_FILE_REPLACE_MS = 2000;
function writePrivate(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  try { replaceStateFile(temporary, file, { budgetMs: JOB_FILE_REPLACE_MS }); }
  catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
}

function saveState(directory, state) {
  writePrivate(path.join(directory, "state.json"), JSON.stringify(state));
}

function loadState(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, "state.json"), "utf8"));
}

// Any folder the person points at, as their own CLI would take it. Whether to
// branch, use a worktree or touch a sibling repository is the agent's call
// under the person's own settings and instructions, not this Bridge's: a
// worktree rule here boxed in Claude Code (2026-11-22, "you lobotomized my
// claude").
function validateCwd(value) {
  if (!value || !path.isAbsolute(value)) throw new Error("--cwd must be an explicit absolute directory.");
  const cwd = onDiskPath(value);
  if (!fs.statSync(cwd).isDirectory()) throw new Error("--cwd must be a directory.");
  return cwd;
}

// The folder as it is spelled on disk. macOS and Windows open
// "/applications/shapesinc/app" as /Applications/shapesinc/app, but Claude Code,
// Codex and the Claude app key sessions and saved permission modes by the exact
// spelling. The native lookup gives that spelling (and Windows' long names for
// short ones like RUNNER~1); symlinks resolve as before. A mapped Windows drive
// that comes back as its network share keeps the drive the person named.
function onDiskPath(value, realpath = fs.realpathSync) {
  const resolved = realpath(value);
  let native;
  try { native = realpath.native(value); } catch { return resolved; }
  if (typeof native !== "string" || !native || (/^[a-z]:/i.test(resolved) && !/^[a-z]:/i.test(native))) return resolved;
  return native;
}

const REQUEST_KEY = /^[A-Za-z0-9_-]{16,128}$/;

function agentName(agent) { return agent === "claude" ? "Claude Code" : "Codex"; }

function requestFile(requestKey) {
  const directory = privateDir(path.join(root(), "requests"));
  return path.join(directory, `${crypto.createHash("sha256").update(requestKey).digest("hex")}.json`);
}

function readRequest(requestKey) {
  try { return JSON.parse(fs.readFileSync(requestFile(requestKey), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function validRequestKey(value) {
  if (value !== undefined && (typeof value !== "string" || !REQUEST_KEY.test(value))) {
    throw new Error("request_key must be 16-128 letters, digits, '-' or '_'.");
  }
  return value;
}

// A job that failed before its runner started never executed anything, so the
// same request may run again; any job that started is returned instead.
function neverRan(id) {
  try {
    const state = loadState(jobDir(id));
    return !state.startedAt && getStatus(id).state === "failed";
  } catch { return true; }
}

function existingRequest(requestKey, fingerprint) {
  const existing = readRequest(requestKey);
  if (!existing) return null;
  if (existing.fingerprint !== fingerprint) {
    const error = new Error("This request_key already belongs to a different task. Use a new request_key for a new task.");
    error.statusCode = 409;
    throw error;
  }
  return neverRan(existing.job_id) ? null : existing.job_id;
}

// Bind a request key to one job atomically. Returns the existing job ID when a
// concurrent retry of the same request already claimed it.
function claimRequest(requestKey, id, fingerprint) {
  const file = requestFile(requestKey);
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ job_id: id, fingerprint }), { mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { fs.linkSync(temporary, file); return null; }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      const existing = existingRequest(requestKey, fingerprint);
      if (existing) return existing;
      fs.rmSync(file, { force: true });
    }
    throw new Error("This task is being started by another request. List recent jobs to find it before retrying.");
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// The Bridge's record of a session this chat started: which scope may use it,
// its folder and its latest turn. The vendor keeps the conversation itself.
function saveSessionRecord({ agent, id, scope, cwd, sandbox, title, startedBy, jobId, executable, forkedFrom, sameTurn = false }) {
  const directory = sessionsDirectory();
  const existing = sessions.readRecord(directory, agent, id);
  if (existing && existing.scope !== scope) throw Object.assign(new Error("Unknown session for this chat."), { statusCode: 404 });
  const now = new Date().toISOString();
  writePrivate(sessions.recordPath(directory, agent, id), JSON.stringify({
    agent, agent_session_id: id, scope, cwd, sandbox, title: existing?.title || title || null,
    started_by: existing ? existing.started_by ?? null : startedBy ?? null,
    created_at: existing?.created_at || now, updated_at: now, last_job_id: jobId,
    turns: (existing?.turns || 0) + (sameTurn ? 0 : 1), ...(executable ? { executable } : {}),
    ...(existing?.forked_from || forkedFrom ? { forked_from: existing?.forked_from || forkedFrom } : {}),
    ...(existing?.forked_to ? { forked_to: existing.forked_to } : {}),
  }));
}

// A session forked because the person had it open: later turns sent to the
// original go to its newest copy, which holds the whole history.
function markForked(record, forkId) {
  const directory = sessionsDirectory();
  writePrivate(sessions.recordPath(directory, record.agent, record.agent_session_id),
    JSON.stringify({ ...record, forked_to: forkId, updated_at: new Date().toISOString() }));
}

// The session a chat's request means: the one it named, or that one's newest copy.
function resolvedSession(agentSessionId, sessionScope, agent) {
  const requested = scopedRecord(agentSessionId, sessionScope, agent);
  const record = latestFork(requested, sessionScope);
  const marker = record.agent_session_id !== requested.agent_session_id ? { forked_from: requested.agent_session_id } : {};
  return { requested, record, marker };
}

function latestFork(record, sessionScope) {
  let current = record;
  for (let hops = 0; current.forked_to && hops < 20; hops++) {
    const next = sessions.findRecord(sessionsDirectory(), current.forked_to);
    if (!next || next.scope !== sessionScope || next.agent !== current.agent) break;
    current = next;
  }
  return current;
}

function sessionReceipt(agent, id, title) {
  if (!id) return {};
  return { agent_session_id: id, ...(title ? { session_title: title } : {}), open: sessions.openLinks(agent, id) };
}

function publicStatus(id, expectedAgent) {
  const { diagnostics_directory, diagnostics_available, ...receipt } = getStatus(id, expectedAgent);
  return receipt;
}

async function startJob({ promptFile, prompt: suppliedPrompt, input: suppliedInput, deliveredInputContext, cwd, sandbox = "read-only", timeoutSeconds, agent = "codex", interactive = false, requestKey, builtIn, resumeThreadId, usageBaseline,
  sessionScope, title, startedBy, resumeSessionId, forkFromSessionId, preselected, like, images: suppliedImages, waiting }) {
  if (!["read-only", "workspace-write"].includes(sandbox)) throw new Error("Unsupported sandbox.");
  // Already validated by the route; normalized again for direct callers.
  const images = Array.isArray(suppliedImages) && suppliedImages.every((image) => Buffer.isBuffer(image?.bytes))
    ? suppliedImages : agentImages.normalizeImages(suppliedImages);
  if (images.length && builtIn) throw new Error("Images go to a built-in session through its typed input.");
  // A session start or turn: the same Claude Code session or Codex thread the
  // person sees in their own apps, bound to the chat's server-derived scope.
  if (sessionScope !== undefined) {
    sessions.sessionScope(sessionScope);
    if (builtIn) throw new Error("Built-in sessions have their own continuation.");
  }
  if (resumeSessionId !== undefined && (sessionScope === undefined || sessions.sessionId(resumeSessionId) !== resumeSessionId)) {
    throw new Error("A session turn needs its session id and scope.");
  }
  if (forkFromSessionId !== undefined && (sessionScope === undefined || resumeSessionId !== undefined || agent !== "claude"
      || sessions.sessionId(forkFromSessionId) !== forkFromSessionId)) {
    throw new Error("A fork needs the Claude Code session id it continues and its scope.");
  }
  if (title !== undefined && (typeof title !== "string" || title.length > 400)) throw new Error("title must be short text.");
  if (startedBy !== undefined && (typeof startedBy !== "string" || startedBy.length > 80)) throw new Error("started_by must be short text.");
  cwd = validateCwd(cwd);
  // The person's own Claude Code or Codex works as long as the task takes, days
  // if need be, and Stop ends it. A caller can still set a deadline. Built-in
  // sessions run on shapesSI credits and keep theirs.
  const timeout = timeoutSeconds === undefined || timeoutSeconds === null
    ? (builtIn ? BUILT_IN_TIMEOUT_SECONDS : null) : Number(timeoutSeconds);
  if (timeout !== null && (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400)) throw new Error("Timeout must be between 1 and 86400 seconds.");
  if (promptFile && suppliedPrompt !== undefined) throw new Error("Supply a prompt or a prompt file, not both.");
  let prompt = suppliedPrompt;
  if (prompt === undefined) {
    if (!promptFile) throw new Error("--prompt-file is required.");
    const promptStat = fs.statSync(promptFile);
    if (!promptStat.isFile() || promptStat.size > MAX_PROMPT) throw new Error("Prompt must be a regular file no larger than 64 KiB.");
    prompt = fs.readFileSync(promptFile, "utf8");
  }
  if (typeof prompt !== "string" || Buffer.byteLength(prompt) > MAX_PROMPT) throw new Error("Prompt must be text no larger than 64 KiB.");
  if (!prompt.trim()) throw new Error("Prompt must not be empty.");
  if (suppliedInput !== undefined && !builtIn) throw new Error("Typed input requires a built-in session.");
  const input = suppliedInput === undefined ? undefined : normalizeSessionInput(suppliedInput);
  if (typeof interactive !== "boolean") throw new Error("interactive must be boolean.");
  validRequestKey(requestKey);
  const sessionTitle = sessionScope && !resumeSessionId ? sessions.sessionTitle(title, prompt) : undefined;
  const fingerprint = requestKey && crypto.createHash("sha256")
    .update(JSON.stringify([prompt, cwd, sandbox, timeout, agent, interactive,
      ...(builtIn ? [builtIn.sessionId, builtIn.scopeId, builtIn.gateway.model] : []),
      ...(input ? [input] : []),
      ...(sessionScope ? [sessionScope, resumeSessionId || null, sessionTitle || null] : []),
      ...(forkFromSessionId ? [forkFromSessionId] : [])])).digest("hex");
  if (requestKey && fs.existsSync(root())) {
    const existing = existingRequest(requestKey, fingerprint);
    if (existing) return { ...publicStatus(existing), deduplicated: true };
  }
  // Idempotency uses the complete packet above. Only a genuinely new job may
  // omit source items already acknowledged on this session's resumed thread.
  const preparedInput = input ? runtimeSessionInput(input, deliveredInputContext) : undefined;
  let selected;
  if (builtIn) {
    const runtime = bundledRuntime();
    if (!runtime.available) throw new Error("The built-in runtime is unavailable. Update shapesSI on this computer.");
    selected = { ...runtime, id: "codex" };
  } else if (like) {
    // Another message for an agent that already runs this session.
    selected = { id: like.agent, executable: like.executable, hostPrompts: like.claudeHost === true, nameFlag: like.nameFlag === true, partialText: like.partialText === true,
      ...(like.personalProfile ? { transport: "bundled_personal", profile: like.personalProfile, version: bundledRuntime().version } : {}) };
  } else selected = preselected || await selectAgent(agent, cwd);
  agent = selected.id;
  // Session Codex threads always use the app-server: `codex exec` threads are
  // left out of the Codex app's thread list and can't be continued here.
  interactive = (interactive || selected.transport === "bundled_personal" || Boolean(sessionScope)) && agent === "codex";
  if (interactive && !builtIn && !like) await verifyInteractiveCodex(selected, cwd);
  // Claude Code write runs ask the person through this Bridge instead of
  // skipping permissions, in the person's own permission mode; read-only runs
  // (only when the person asked for no changes) stay limited to read-only tools.
  const claudeHost = agent === "claude" && sandbox === "workspace-write" && selected.hostPrompts === true;
  // Every Claude Code write run uses the person's own mode, with or without host prompts.
  const permissionMode = like ? like.permissionMode : agent === "claude" && sandbox === "workspace-write"
    ? claudePermissionMode(cwd, { autoMode: selected.autoMode }) : undefined;
  if (claudeHost) interactive = true;
  const executable = selected.executable;
  const id = crypto.randomUUID();
  // Claude Code takes the session id up front, so the session is bound before
  // it runs; a Codex thread id is known once the app-server starts it.
  const agentSessionId = resumeSessionId || (sessionScope && agent === "claude" ? crypto.randomUUID() : undefined);
  const directory = privateDir(path.join(root(), id));
  const savedImages = agentImages.saveImages(directory, images, writePrivate);
  const state = { id, status: "queued", cwd, sandbox, agent, interactive, createdAt: new Date().toISOString(),
    ...(savedImages.length ? { images: savedImages.length } : {}),
    ...(claudeHost ? { claudeHost: true } : {}),
    ...(selected.transport === "bundled_personal" ? { funding: "personal", runtimeVersion: selected.version, personalTransport: selected.transport } : {}),
    ...(builtIn ? { sessionId: builtIn.sessionId, scopeId: builtIn.scopeId, funding: "shapes_credits", runtimeVersion: selected.version,
      ...(usageBaseline ? { runtimeUsageTotal: usageBaseline } : {}) } : {}),
    ...(sessionScope ? { sessionScope, ...(agentSessionId ? { agentSessionId } : {}), ...(resumeSessionId ? { resumedSession: true } : {}) } : {}),
    ...(forkFromSessionId ? { forkedFrom: forkFromSessionId, modelNote: FORK_NOTE } : {}),
    ...(waiting ? { waiting } : {}),
    promptPreview: prompt.trim().replace(/\s+/g, " ").slice(0, 160) };
  writePrivate(path.join(directory, "request.json"), JSON.stringify({ prompt, cwd, sandbox, timeout, executable, agent, interactive,
    ...(savedImages.length ? { images: savedImages } : {}),
    ...(input ? { input, ...preparedInput } : {}),
    ...(selected.transport === "bundled_personal" ? { personalProfile: selected.profile } : {}),
    ...(builtIn ? { gateway: builtIn.gateway, resumeThreadId, usageBaseline } : {}),
    // The person's own Codex picks a model this account offers.
    ...(!builtIn && agent === "codex" && selected.transport !== "bundled_personal" ? { pickAvailableModel: true } : {}),
    ...(claudeHost ? { claudeHost: true } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(sessionScope ? { sessionScope, title: sessionTitle, startedBy, agentSessionId, resumeSessionId, forkFromSessionId,
      ...(agent === "claude" && selected.nameFlag ? { nameFlag: true } : {}),
      ...(agent === "claude" && selected.partialText ? { partialText: true } : {}) } : {}) }));
  saveState(directory, state);
  if (requestKey) {
    let existing;
    try { existing = claimRequest(requestKey, id, fingerprint); }
    catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
    if (existing) {
      fs.rmSync(directory, { recursive: true, force: true });
      return { ...publicStatus(existing), deduplicated: true };
    }
  }
  // The session is working: the message waits in its queue, and the process that
  // has the session open (or the next one) takes it from there.
  if (waiting) {
    try { queue.add(sessionsDirectory(), agent, agentSessionId, id); }
    catch (error) {
      withdraw(loadJob(id), "failed", `The message could not be kept for the session (${error.code || "storage failed"}), so it was not delivered.`);
      throw Object.assign(error, { jobId: id });
    }
    const title = sessions.readRecord(sessionsDirectory(), agent, agentSessionId)?.title;
    return { ...publicStatus(id), ...(title ? { session_title: title } : {}) };
  }
  if (sessionScope && agentSessionId) {
    try { saveSessionRecord({ agent, id: agentSessionId, scope: sessionScope, cwd, sandbox, title: sessionTitle, startedBy, jobId: id, executable, forkedFrom: forkFromSessionId }); }
    catch (error) {
      Object.assign(state, { status: "failed", error: error.message, errorType: "session_unavailable", finishedAt: new Date().toISOString() });
      saveState(directory, state);
      throw Object.assign(error, { jobId: id });
    }
  }
  // The job is durably queued and listable from here on; a launch failure is
  // recorded on it so a status or list call explains what happened.
  try {
    // Profile sign-in settings are for the person's own agents, never a credits-funded built-in session.
    await launch(id, builtIn ? { ...localEnvironment(), SHAPES_RUNTIME_TOKEN: builtIn.token, SHAPES_NATIVE_TOOL_TOKEN: builtIn.toolToken || "" } : agentEnvironment());
  } catch (error) {
    const message = `The local job runner could not be launched (${error.code || "spawn failed"}), so the task did not run. Restart shapesSI Bridge on this computer, then start the task again.`;
    Object.assign(state, { status: "failed", error: message, errorType: "process_error", finishedAt: new Date().toISOString() });
    saveState(directory, state);
    const failure = new Error(message);
    failure.jobId = id;
    throw failure;
  }
  return { job_id: id, state: "queued", cwd, sandbox, agent, interactive, created_at: state.createdAt,
    ...(savedImages.length ? { images: savedImages.length } : {}),
    ...(builtIn ? { session_id: builtIn.sessionId, funding: "shapes_credits", runtime_version: selected.version } : {}),
    ...(sessionScope ? sessionReceipt(agent, agentSessionId, resumeSessionId ? sessions.readRecord(sessionsDirectory(), agent, agentSessionId)?.title : sessionTitle) : {}),
    ...(forkFromSessionId ? { forked_from: forkFromSessionId, model_note: FORK_NOTE } : {}),
    ...(agent === "claude" ? { permission_scope: claudeScope(sandbox, claudeHost) } : {}) };
}

async function launch(id, environment) {
  const child = spawnOwned(process.execPath, [path.join(__dirname, "../bin/codex.js"), "_supervise", id], {
    // Durable jobs outlive a short CLI start request. On Windows the native
    // app's enclosing Job still owns the full runtime and every nested job.
    parentPid: null, detached: true, stdio: "ignore", env: { ...environment, SHAPES_CODEX_JOB_DIR: root() },
  });
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
}

// Read-only tools; the person's own Claude Code permissions with approvals
// asked in chat; or (older Claude Code) their own permissions, prompts denied.
function claudeScope(sandbox, host) {
  if (sandbox === "read-only") return "read-only-tools";
  return host ? "ask-in-chat" : "own-settings";
}

function listJobs({ requestKey, limit = 10, agent } = {}) {
  const count = Number(limit);
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error("limit must be between 1 and 50.");
  validRequestKey(requestKey);
  const base = root();
  let ids;
  if (requestKey) {
    const mapping = readRequest(requestKey);
    ids = mapping && UUID.test(mapping.job_id || "") ? [mapping.job_id] : [];
  } else {
    ids = fs.readdirSync(base).filter((name) => UUID.test(name)).map((name) => {
      try { return { name, time: fs.statSync(path.join(base, name, "state.json")).mtimeMs }; } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.time - a.time).slice(0, 200).map((item) => item.name);
  }
  const jobs = [];
  for (const id of ids) {
    try {
      const status = getStatus(id);
      if (agent && status.agent !== agent) continue;
      const state = loadState(jobDir(id));
      jobs.push({
        job_id: id, state: status.state, agent: status.agent, interactive: status.interactive, cwd: status.cwd,
        sandbox: status.sandbox, created_at: status.created_at, finished_at: status.finished_at,
        error: status.error, error_type: status.error_type, thread_id: status.thread_id,
        ...(status.agent_session_id ? { agent_session_id: status.agent_session_id } : {}),
        task_preview: typeof state.promptPreview === "string" ? state.promptPreview : null,
      });
    } catch { /* A partially written or removed job is not listable. */ }
  }
  jobs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return { jobs: jobs.slice(0, count) };
}

const { alive } = queue;

function loadJob(id) {
  try {
    const directory = jobDir(id);
    return { id, directory, state: loadState(directory), request: JSON.parse(fs.readFileSync(path.join(directory, "request.json"), "utf8")) };
  } catch { return null; }
}

function readOutput(directory, name) {
  try { return fs.readFileSync(path.join(directory, name), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

// Cap encoded fields, including JSON escapes, so /run's output limit cannot
// chop the status response into invalid JSON.
function bounded(value, budget, tail = false) {
  let text = value;
  while (Buffer.byteLength(JSON.stringify(text)) > budget) {
    const count = Math.max(1, Math.ceil(text.length / 4));
    text = tail ? text.slice(count) : text.slice(0, -count);
  }
  return text;
}

function getStatus(id, expectedAgent) {
  const directory = jobDir(id);
  let state = loadState(directory);
  const agent = state.agent || "codex";
  if (expectedAgent && agent !== expectedAgent) throw new Error("This job belongs to a different local agent.");
  // The supervisor can save its terminal state and exit between our read and
  // the liveness check. Once it is gone its last save is complete, so read
  // again before calling the job lost.
  if (!TERMINAL.has(state.status) && state.supervisorPid && !alive(state.supervisorPid)) state = loadState(directory);
  const agentSession = state.agentSessionId;
  const waits = !TERMINAL.has(state.status) && state.waiting;
  if (waits) {
    // It has all the time its session needs, as long as it is still in line.
    const inLine = (session) => queue.waiting(sessionsDirectory(), agent, session).some(({ jobId }) => jobId === id);
    if (Date.now() - Date.parse(state.createdAt) > 30000 && !inLine(agentSession)) {
      // It may have been taken from the line, or have moved to the line of a copy, between the two reads.
      state = loadState(directory);
      if (state.waiting && !TERMINAL.has(state.status) && !inLine(state.agentSessionId)) Object.assign(state, { status: "failed", errorType: "not_delivered", finishedAt: new Date().toISOString(),
        error: "This message was lost before it was delivered, so the agent never saw it. Send it again." });
    }
  } else if (!TERMINAL.has(state.status)) {
    let lost = false;
    if (state.supervisorPid) {
      const gone = !alive(state.supervisorPid) || queue.beforeStart(Date.parse(state.startedAt || state.deliveredAt || state.createdAt));
      lost = gone && (state.startedAt
        ? "The local job runner stopped before the agent reported a result, for example because the bridge restarted or the computer shut down. The task may have made partial changes; review them before starting it again."
        : "The local job runner stopped before the task began, so it did not run. Start it again.");
    } else if (Date.now() - Date.parse(state.createdAt) > 30000) {
      lost = "The local job runner never started, so the task did not run. Restart shapesSI Bridge on this computer, then start the task again.";
    }
    if (lost) {
      state.status = "failed";
      state.error = lost;
      state.errorType = "process_error";
      state.finishedAt = new Date().toISOString();
    }
  }
  const final = readOutput(directory, "result.txt");
  const finalResult = bounded(final, 8000);
  return {
    job_id: id, state: state.status, agent, interactive: state.interactive === true,
    ...(state.sessionId ? { session_id: state.sessionId, funding: state.funding, runtime_version: state.runtimeVersion, usage: state.usage || null } : {}),
    final: finalResult, error: state.error ? bounded(state.error, 1000) : null,
    cwd: state.cwd, sandbox: state.sandbox, thread_id: typeof state.threadId === "string" ? bounded(state.threadId, 512) : null,
    ...(state.sessionScope ? sessionReceipt(agent, state.agentSessionId) : {}),
    ...(typeof state.forkedFrom === "string" ? { forked_from: state.forkedFrom } : {}),
    ...(typeof state.modelNote === "string" ? { model_note: state.modelNote } : {}),
    ...deliveryStatus(state),
    // It has answered, and still waits for something it started.
    ...(state.answered && !TERMINAL.has(state.status) ? { answered: true } : {}),
    // What the agent actually got and ran under: how many of the person's
    // images, and Claude Code's own permission mode from its init event.
    ...(Number.isInteger(state.images) ? { images: state.images } : {}),
    ...(typeof state.permissionMode === "string" ? { permission_mode: bounded(state.permissionMode, 40) } : {}),
    ...(state.activity?.text ? { activity: { text: bounded(state.activity.text, 400), at: state.activity.at } } : {}),
    ...(Array.isArray(state.deniedActions) && state.deniedActions.length ? { denied_actions: state.deniedActions.slice(0, 10) } : {}),
    started_at: state.startedAt || null,
    created_at: state.createdAt, finished_at: state.finishedAt || null,
    exit_code: state.exitCode ?? null,
    error_type: state.errorType || null,
    permission_denials: state.permissionDenials || 0,
    ...(state.errorType === "permission_denied" && state.status === "failed"
      ? { needs_user_action: true } : {}),
    ...(agent === "claude" ? { permission_scope: claudeScope(state.sandbox, state.claudeHost) } : {}),
    cancel_requested: fs.existsSync(path.join(directory, "cancel")),
    diagnostics_available: fs.existsSync(path.join(directory, "stdout.log")) || fs.existsSync(path.join(directory, "stderr.log")),
    diagnostics_directory: directory,
    output_truncated: Boolean(state.stdoutTruncated || state.stderrTruncated || state.resultTruncated || finalResult !== final),
    // Display one pending prompt at a time, keeping receipts bounded. The next
    // native request becomes visible after the current one is answered.
    ...(state.interactive ? { pending_requests: TERMINAL.has(state.status) ? [] : (state.pendingRequests || []).slice(0, 1) } : {}),
  };
}

// Where a message sent to a working session is: still waiting (behind which job
// and why), or delivered, and then into whose turn. And for any turn of a
// session that ended: how many commands it left running, and how often it went
// on by itself because one of them ended.
function deliveryStatus(state) {
  if (state.waiting) {
    return { delivery: TERMINAL.has(state.status) ? "not_delivered" : "waiting", waiting_reason: state.waiting.reason,
      ...(state.waiting.behind ? { behind_job_id: state.waiting.behind } : {}),
      ...(state.waiting.until ? { waiting_until: state.waiting.until } : {}) };
  }
  return {
    ...(state.deliveredAt ? { delivery: "delivered", delivered_at: state.deliveredAt } : {}),
    ...(state.joinedJobId ? { joined_job_id: state.joinedJobId } : {}),
    ...(state.leftRunning && state.supervisorPid && alive(state.supervisorPid) ? { left_running: state.leftRunning } : {}),
    ...(state.resumed ? { resumed: state.resumed } : {}),
  };
}

function respondJob(id, requestId, response) {
  const directory = jobDir(id);
  const state = getStatus(id);
  if (!UUID.test(requestId || "") || state.state !== "waiting_on_user" || state.cancel_requested
      || !state.pending_requests?.some((request) => request.id === requestId)) {
    const error = new Error("This request is no longer waiting for a response.");
    error.statusCode = 409;
    throw error;
  }
  const request = JSON.parse(fs.readFileSync(path.join(directory, `${requestId}.request.json`), "utf8"));
  // Validate against the original native schema, not fields supplied by a caller.
  const result = nativeResponse(request.native, request.display, response);
  const file = path.join(directory, `${requestId}.response.json`);
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ result, cancel: response.decision === "cancel" }), { mode: 0o600, flag: "wx" });
    fs.linkSync(temporary, file); // Atomic publication, and only the first response wins.
  } catch (error) {
    if (error.code === "EEXIST") { error.statusCode = 409; error.message = "This request already has a response."; }
    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { job_id: id, request_id: requestId, accepted: true };
}

function cancelJob(id, expectedAgent) {
  const directory = jobDir(id);
  const state = getStatus(id, expectedAgent);
  if (!TERMINAL.has(state.state)) {
    // It shares the turn of another job, which goes on: only Stop for that one, or for the session, ends it.
    const shared = state.joined_job_id && loadJob(state.joined_job_id);
    if (shared && !TERMINAL.has(shared.state.status)) return { job_id: id, state: state.state, agent: state.agent, cancel_requested: false };
    if (state.delivery === "waiting") takeBack(id);
    else {
      writePrivate(path.join(directory, "cancel"), "cancel\n");
      // Stop means stop: what already waits behind this turn doesn't start once it is gone.
      // A job that has its answer and only waits for a command holds nobody up.
      if (state.agent_session_id && state.activity?.text !== BACKGROUND_WAIT) for (const { jobId } of queue.waiting(sessionsDirectory(), state.agent, state.agent_session_id)) takeBack(jobId);
    }
  }
  // Whoever asked for the stop can leave it at that: its end is saved, by the
  // process that ran it, and nothing it started is left.
  const over = TERMINAL.has(loadState(directory).status) && !state.left_running
    && !["process_exit_unconfirmed", "tool_transport_cleanup_unconfirmed"].includes(state.error_type);
  return { job_id: id, state: state.state, agent: state.agent, cancel_requested: !TERMINAL.has(state.state) || state.cancel_requested,
    ...(over ? { cleanup_confirmed: true } : {}) };
}

// A message nobody has taken yet is taken back here and now. One already handed
// to the agent's own queue is taken back there by the process that did it.
function takeBack(id) {
  const directory = jobDir(id), file = path.join(directory, "supervisor.lock");
  writePrivate(path.join(directory, "cancel"), TAKE_BACK);
  if (!queue.lock(file)) return;
  const job = loadJob(id);
  if (job?.state.waiting) withdraw(job, "cancelled");
  queue.unlock(file);
}

const TAKE_BACK = "take back\n";

// Whether this job's turn has to stop. A message can be taken back in the very
// moment the agent takes it into a turn it shares with others. Then it is too
// late: ending that turn would end the others' work too.
function stopAsked(job) {
  const file = path.join(job.directory, "cancel");
  let word;
  try { word = fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (word !== TAKE_BACK || !job.state.joinedJobId) return true;
  fs.rmSync(file, { force: true });
  return false;
}

// The end of a message that never reached the agent.
function withdraw(job, status, error) {
  Object.assign(job.state, { status, finishedAt: new Date().toISOString(), errorType: status === "cancelled" ? null : "not_delivered",
    error: error || (status === "cancelled" ? NOT_DELIVERED : `${agentName(job.state.agent)} on this computer didn't take this message, so it was not delivered.`) });
  saveState(job.directory, job.state);
  queue.remove(sessionsDirectory(), job.state.agent, job.state.agentSessionId, job.id);
}

// A waiting message reached the agent: it is this session's turn now.
function delivered(job, changes = {}) {
  delete job.state.waiting;
  Object.assign(job.state, changes, { deliveredAt: new Date().toISOString() });
  saveState(job.directory, job.state);
  queue.remove(sessionsDirectory(), job.state.agent, job.state.agentSessionId, job.id);
  recordTurn(job.state, job.request);
}

// A message was taken, and the agent did nothing with it: it waits again, before the others.
function waitAgain(job, reason) {
  for (const key of ["startedAt", "deliveredAt", "supervisorPid", "agentPid", "joinedJobId", "activity", "agentError", "error", "errorType"]) delete job.state[key];
  Object.assign(job.state, { status: "queued", waiting: { reason } });
  saveState(job.directory, job.state);
  queue.add(sessionsDirectory(), job.state.agent, job.state.agentSessionId, job.id, { first: true });
}

// Who really waits for this session. A process that died between saving a
// message's state and taking it from the line left it there; it goes now,
// or everything behind it would wait for good.
function inLine(agent, agentSessionId) {
  return queue.waiting(sessionsDirectory(), agent, agentSessionId).filter(({ jobId }) => {
    const state = loadJob(jobId)?.state;
    if (state?.waiting && !TERMINAL.has(state.status)) return true;
    queue.remove(sessionsDirectory(), agent, agentSessionId, jobId);
    return false;
  });
}

function recordTurn(state, request) {
  try {
    saveSessionRecord({ agent: state.agent, id: state.agentSessionId, scope: request.sessionScope, cwd: request.cwd, sandbox: request.sandbox,
      title: request.title, startedBy: request.startedBy, jobId: state.id, executable: request.executable });
  } catch { /* The job itself says what happened. */ }
}

// A finished turn went on by itself: it is the session's current one again.
function currentTurn(state) {
  try {
    const record = sessions.readRecord(sessionsDirectory(), state.agent, state.agentSessionId);
    if (record && record.last_job_id !== state.id) saveSessionRecord({ ...record, id: record.agent_session_id, jobId: state.id, sameTurn: true });
  } catch { /* The job itself says so too. */ }
}

// The account is at its limit. What waits is kept until that resets, when
// Claude Code says so; otherwise it ends here with the reason. A message that
// was written after the limit was hit (`since`) is tried all the same.
function holdUntil(agent, agentSessionId, time, since) {
  const waiting = queue.waiting(sessionsDirectory(), agent, agentSessionId);
  const after = ({ jobId }) => Date.parse(loadJob(jobId)?.state.createdAt) > since;
  if (time && waiting.some(after)) { letGo(agent, agentSessionId); return; }
  for (const { jobId } of waiting.filter((entry) => time || !after(entry))) {
    const job = loadJob(jobId), file = path.join(jobDir(jobId), "supervisor.lock");
    if (!job?.state.waiting || !queue.lock(file)) continue;
    if (time) {
      job.state.waiting = { ...job.state.waiting, reason: "usage_limit", until: new Date(time).toISOString() };
      saveState(job.directory, job.state);
    } else withdraw(job, "failed", `The ${agentName(agent)} account on this computer hit a usage or rate limit, so this message was not delivered. Wait for it to reset or check its plan, then send it again.`);
    queue.unlock(file);
  }
}

// The person writes again before that time: perhaps the account works again, so
// what was held is tried now. If it doesn't, the limit holds it as before.
function tryHeld(agent, agentSessionId) {
  if (!queue.host(sessionsDirectory(), agent, agentSessionId)) letGo(agent, agentSessionId);
}

function letGo(agent, agentSessionId) {
  for (const { jobId } of inLine(agent, agentSessionId)) {
    const job = loadJob(jobId), file = path.join(jobDir(jobId), "supervisor.lock");
    if (!job?.state.waiting?.until || !queue.lock(file)) continue;
    job.state.waiting = { reason: "working" };
    saveState(job.directory, job.state);
    queue.unlock(file);
  }
}

// --- Sessions: the person's own Claude Code sessions and Codex threads -----
// Each operation names a session by its vendor id plus the scope the server
// derived for this chat. A record from another scope is "unknown", the same
// answer as no record, so a chat can't probe for another chat's sessions.

function scopedRecord(agentSessionId, sessionScope, expectedAgent) {
  const id = sessions.sessionId(agentSessionId);
  const scope = sessions.sessionScope(sessionScope);
  if (expectedAgent !== undefined && !["claude", "codex"].includes(expectedAgent)) throw new Error("agent must be codex or claude.");
  const record = sessions.findRecord(sessionsDirectory(), id);
  if (!record || record.scope !== scope) {
    throw Object.assign(new Error("No session with that id was started from this chat on this computer."), { statusCode: 404, errorType: "unknown_session" });
  }
  // A task bound to one agent (say, the person's saved Codex) never reaches the other's session.
  if (expectedAgent && record.agent !== expectedAgent) {
    throw Object.assign(new Error("That session belongs to the other local agent."), { statusCode: 409, errorType: "session_agent_mismatch" });
  }
  return record;
}

function lastTurn(record) {
  if (!UUID.test(record.last_job_id || "")) return null;
  try { return publicStatus(record.last_job_id, record.agent); } catch { return null; }
}

// The executable that ran the session, if it is still there; otherwise the
// current install. Reads and checks never need a fresh sign-in probe.
async function sessionExecutable(record) {
  try {
    if (record.executable && fs.statSync(record.executable).isFile()) return record.executable;
  } catch {}
  return (await selectAgent(record.agent, record.cwd)).executable;
}

// One turn at a time per session, inside this Bridge process.
const sessionLocks = new Map();
async function withSessionLock(id, work) {
  const previous = sessionLocks.get(id) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  sessionLocks.set(id, chained);
  await previous;
  try { return await work(); }
  finally { release(); if (sessionLocks.get(id) === chained) sessionLocks.delete(id); }
}

// Is the person (or anything else) running this Claude Code session right now,
// outside the turn this Bridge runs? Returns that process's entry, false when
// none holds it, or null when Claude Code couldn't say. Asked only when this
// Bridge runs no turn of the session, so any holder is the person's (or another tool's).
// A listed session whose process ended (a finished background session, or a pid
// that's gone) no longer holds it.
const HOLDER_ENDED = new Set(["done", "completed", "finished", "stopped", "exited", "failed", "errored", "killed", "crashed", "dead"]);

async function claudeEntries(executable, id) {
  const active = await sessions.claudeActiveSessions(executable);
  return active && active.filter((entry) => entry.session_id === id
    && !HOLDER_ENDED.has(entry.status) && !(Number.isInteger(entry.pid) && !alive(entry.pid)));
}

async function claudeHolder(record) {
  const entries = await claudeEntries(await sessionExecutable(record), record.agent_session_id);
  return entries && (entries[0] || false);
}

// The same question while this Bridge's own process has the session open: "busy"
// or "idle" when somebody else has it too, null when nobody has. Ours is listed
// under its process id, or, behind a launcher (Windows), under one we don't know.
async function othersInSession(id, executable, pid) {
  const entries = (await claudeEntries(executable, id) || []).sort((a, b) => (b.status === "idle") - (a.status === "idle"));
  const own = Math.max(0, entries.findIndex((entry) => entry.pid === pid));
  const others = entries.filter((entry, index) => index !== own);
  return others.length ? (others.every((entry) => entry.status === "idle") ? "idle" : "busy") : null;
}

// What waits says why: the person works in the session in their own app.
function waitElsewhere(agent, agentSessionId) {
  for (const { jobId } of queue.waiting(sessionsDirectory(), agent, agentSessionId)) {
    const file = path.join(jobDir(jobId), "supervisor.lock");
    if (!queue.lock(file)) continue;
    const job = loadJob(jobId);
    if (job?.state.waiting && !TERMINAL.has(job.state.status) && job.state.waiting.reason !== "open_elsewhere") {
      job.state.waiting = { reason: "open_elsewhere" };
      saveState(job.directory, job.state);
    }
    queue.unlock(file);
  }
}

async function claudeOpenElsewhere(record) {
  const holder = await claudeHolder(record);
  return holder === null ? null : Boolean(holder);
}

async function sendTurn({ agentSessionId, sessionScope, prompt, requestKey, sandbox, agent, images }) {
  const { requested, record } = resolvedSession(agentSessionId, sessionScope, agent);
  if (sandbox !== undefined && !["read-only", "workspace-write"].includes(sandbox)) throw new Error("Unsupported sandbox.");
  // The chat asked for this session; a turn that runs in a copy of it says so.
  const continued = (receipt) => receipt.agent_session_id !== requested.agent_session_id
    ? { ...receipt, forked_from: requested.agent_session_id } : receipt;
  // Under the session's lock, follow any copy made meanwhile and take the copy's
  // lock too, so two sends never fork the same session twice.
  const turn = async (id) => {
    const fresh = latestFork(scopedRecord(id, sessionScope), sessionScope);
    if (fresh.agent_session_id !== id) return withSessionLock(fresh.agent_session_id, () => turn(fresh.agent_session_id));
    const repeated = sentBefore(requestKey, fresh, prompt);
    if (repeated) return continued({ ...repeated, deduplicated: true });
    const common = { prompt, cwd: fresh.cwd, sandbox: sandbox || fresh.sandbox, agent: fresh.agent,
      interactive: fresh.agent === "codex", requestKey, sessionScope, images };
    const wait = async (waiting, how) => {
      const receipt = await startJob({ ...common, ...how, resumeSessionId: fresh.agent_session_id, waiting });
      if (!receipt.deduplicated) {
        tryHeld(fresh.agent, fresh.agent_session_id);
        await startWaiting(fresh.agent, fresh.agent_session_id);
      }
      return continued(receipt);
    };
    // Working, or its process is still open for a command it left running, or
    // other messages came first: this one takes its place behind them.
    const inFront = () => {
      const previous = lastTurn(fresh);
      const working = previous && !TERMINAL.has(previous.state);
      return (working || queue.host(sessionsDirectory(), fresh.agent, fresh.agent_session_id)
        || inLine(fresh.agent, fresh.agent_session_id).length)
        && { reason: "working", ...(working ? { behind: previous.job_id } : {}) };
    };
    // The agent that works right now needs no check of its version and sign-in, which can take seconds.
    const like = inFront() && runningLike(fresh, common.sandbox);
    if (like) return wait(inFront() || { reason: "working" }, { like });
    const selected = await selectAgent(fresh.agent, fresh.cwd);
    common.preselected = selected;
    // Things go on during that check: the session can have moved to a copy, or work again.
    const now = latestFork(scopedRecord(id, sessionScope), sessionScope).agent_session_id;
    if (now !== id) return withSessionLock(now, () => turn(now));
    const front = inFront();
    if (front) return wait(front);
    // Open in the Claude app or a terminal: two processes must never write one
    // session. An idle holder keeps its copy and this turn continues in a fork
    // with the same history; while a working one works, the message waits.
    // Codex threads have no such list; they always resume.
    const holder = fresh.agent === "claude" ? await claudeHolder({ ...fresh, executable: selected.executable }) : false;
    if (holder && holder.status !== "idle") return wait({ reason: "open_elsewhere" });
    if (!holder) return continued(await startJob({ ...common, resumeSessionId: fresh.agent_session_id }));
    const receipt = await startJob({ ...common, forkFromSessionId: fresh.agent_session_id, title: fresh.title || undefined,
      startedBy: fresh.started_by || undefined });
    // The receipt names the copy either way; without the pointer a later send just forks again.
    if (!receipt.deduplicated) { try { markForked(fresh, receipt.agent_session_id); } catch { /* see above */ } }
    return continued(receipt);
  };
  const receipt = await withSessionLock(record.agent_session_id, () => turn(record.agent_session_id));
  if (receipt.delivery !== "waiting" || receipt.waiting_reason !== "working") return receipt;
  // An agent between two steps takes it at once: then the receipt already says delivered.
  for (const deadline = Date.now() + DELIVERY_LOOK_MS; Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const now = publicStatus(receipt.job_id);
    const { session_title, deduplicated } = receipt;
    if (now.delivery !== "waiting") return continued({ ...now, ...(session_title ? { session_title } : {}), ...(deduplicated ? { deduplicated } : {}) });
  }
  return receipt;
}
const DELIVERY_LOOK_MS = 1500;

// How the session's last run was started, for a message that wants the same access.
function runningLike(record, sandbox) {
  const job = UUID.test(record.last_job_id || "") && loadJob(record.last_job_id);
  try { return job && job.request.sandbox === sandbox && job.request.agent === record.agent && fs.statSync(job.request.executable).isFile() ? job.request : null; }
  catch { return null; }
}

// A retry of a message that is waiting, running or done returns it, also when
// it ran in a copy of the session meanwhile.
function sentBefore(requestKey, record, prompt) {
  if (requestKey === undefined) return null;
  const id = readRequest(validRequestKey(requestKey))?.job_id;
  const job = id && loadJob(id);
  if (!job || job.state.agentSessionId !== record.agent_session_id || job.request.sessionScope !== record.scope
      || job.request.prompt !== prompt || neverRan(id)) return null;
  return publicStatus(id);
}

// --- Messages waiting for a session ----------------------------------------
// The process that has the session open takes them (claude-run.js, or a Codex
// turn below). When none has it, the first one gets a process of its own.

// Starts what waits for a session nobody runs. Safe to call at any time and
// from several places: the session's and the job's locks let one through.
async function startWaiting(agent, agentSessionId) {
  const directory = sessionsDirectory();
  const [first] = inLine(agent, agentSessionId);
  if (!first || queue.host(directory, agent, agentSessionId)) return;
  const job = loadJob(first.jobId);
  if (job?.state.waiting && Date.parse(job.state.waiting.until || 0) > Date.now()) return;
  const record = sessions.readRecord(directory, agent, agentSessionId);
  // It went on in a copy just as this message came: the message belongs there.
  const copy = record?.forked_to && sessions.readRecord(directory, agent, record.forked_to);
  if (copy?.scope === record?.scope && copy) {
    moveWaiting(agent, agentSessionId, copy.agent_session_id);
    await startWaiting(agent, copy.agent_session_id);
    return;
  }
  const last = record && lastTurn(record);
  // Also a turn that is just starting, or one an older Bridge still runs. A message that waits itself is neither.
  if (last && last.delivery !== "waiting" && (!TERMINAL.has(last.state) || mayStillRun(last.job_id))) return;
  if (job?.state.waiting?.reason === "open_elsewhere" && record) {
    const holder = await claudeHolder(record);
    if (holder && holder.status !== "idle") return;
  }
  await launch(first.jobId, agentEnvironment()).catch(() => { /* It keeps waiting, and the next look tries again. */ });
}

// Its process was asked to end and nobody saw it go: a second one could write the same session.
function mayStillRun(id) {
  const state = loadJob(id)?.state;
  return state?.errorType === "process_exit_unconfirmed" && Boolean(state.agentPid) && alive(state.agentPid);
}

// Messages can outlive the process they waited for: the Bridge restarted, the
// usage limit reset, or the person finished in their own app. The daemon looks
// for those as long as it runs.
function keepWaitingMessages({ firstMs = 3000, everyMs = 30000 } = {}) {
  let stopped = false, timer;
  const look = async () => {
    try {
      if (fs.existsSync(path.join(root(), "sessions", "queue"))) {
        for (const { agent, id } of queue.sessions(sessionsDirectory())) {
          if (stopped) return;
          await withSessionLock(id, () => startWaiting(agent, id)).catch(() => { /* The next look tries again. */ });
        }
      }
    } catch { /* The next look tries again. */ }
    if (!stopped) { timer = setTimeout(look, everyMs); timer.unref?.(); }
  };
  timer = setTimeout(look, firstMs);
  timer.unref?.();
  return { stop() { stopped = true; clearTimeout(timer); } };
}

// The next waiting message this process may run, now that it has the session to
// itself; null when there is none, or when it is not its time yet.
async function nextWaiting(agent, agentSessionId) {
  for (const { jobId } of inLine(agent, agentSessionId)) {
    const job = loadJob(jobId);
    if (!job?.state.waiting) continue;
    if (Date.parse(job.state.waiting.until || 0) > Date.now()) return null;
    if (!queue.lock(path.join(job.directory, "supervisor.lock"))) return null;
    const ready = await readyToRun(loadJob(jobId));
    if (ready === true) return loadJob(jobId);
    queue.unlock(path.join(job.directory, "supervisor.lock"));
    if (ready === null) return null;
  }
  return null;
}

// true: it runs now. false: it is over. null: it has to wait longer.
async function readyToRun(job) {
  const { state, request } = job;
  if (!state.waiting || TERMINAL.has(state.status)) return false;
  if (fs.existsSync(path.join(job.directory, "cancel"))) { withdraw(job, "cancelled"); return false; }
  // The Bridge was off, or the session busy elsewhere, for so long that nobody expects it any more.
  if (Date.now() - Date.parse(state.createdAt) > MAX_WAIT_MS) {
    withdraw(job, "failed", "The session couldn't take this message within a day, so it was not delivered. Send it again if it still matters.");
    return false;
  }
  const record = sessions.readRecord(sessionsDirectory(), state.agent, state.agentSessionId);
  if (state.agent === "claude" && record) {
    const holder = await claudeHolder(record);
    if (holder && holder.status !== "idle") {
      if (state.waiting.reason !== "open_elsewhere") {
        state.waiting = { reason: "open_elsewhere" };
        saveState(job.directory, state);
      }
      return null;
    }
    if (holder) toCopy(job, record);
  }
  if (!fs.existsSync(request.executable)) {
    request.executable = (await selectAgent(state.agent, request.cwd)).executable;
    writePrivate(path.join(job.directory, "request.json"), JSON.stringify(request));
  }
  return true;
}

// The person opened the session in their own app while the message waited: it
// goes on in a copy, like a message sent now would, and so does what waits behind it.
function toCopy(job, record) {
  const id = crypto.randomUUID(), original = record.agent_session_id, directory = sessionsDirectory();
  const { resumeSessionId, ...request } = job.request;
  Object.assign(job.request, { ...request, agentSessionId: id, forkFromSessionId: original, title: record.title || undefined,
    startedBy: record.started_by || undefined });
  delete job.request.resumeSessionId;
  Object.assign(job.state, { agentSessionId: id, forkedFrom: original, modelNote: FORK_NOTE });
  delete job.state.resumedSession;
  saveSessionRecord({ agent: record.agent, id, scope: record.scope, cwd: job.request.cwd, sandbox: job.request.sandbox, title: record.title,
    startedBy: record.started_by, jobId: job.id, executable: job.request.executable, forkedFrom: original, sameTurn: true });
  markForked(record, id);
  queue.open(directory, record.agent, id);
  writePrivate(path.join(job.directory, "request.json"), JSON.stringify(job.request));
  queue.add(directory, record.agent, id, job.id); // Before its state says so: it is in line all the while.
  saveState(job.directory, job.state);
  moveWaiting(record.agent, original, id, job.id);
  live.copy(directory, record.agent, original, id);
  queue.close(directory, record.agent, original);
}

function moveWaiting(agent, from, to, done) {
  for (const { jobId } of queue.waiting(sessionsDirectory(), agent, from)) {
    const job = jobId === done ? null : loadJob(jobId);
    if (!job?.state.waiting) continue;
    Object.assign(job.request, { resumeSessionId: to, agentSessionId: to });
    job.state.agentSessionId = to;
    writePrivate(path.join(job.directory, "request.json"), JSON.stringify(job.request));
    queue.add(sessionsDirectory(), agent, to, jobId); // Before its state says so: it is in line all the while.
    saveState(job.directory, job.state);
    queue.remove(sessionsDirectory(), agent, from, jobId);
  }
  queue.move(sessionsDirectory(), agent, from, to);
}

async function sessionStatus({ agentSessionId, sessionScope }) {
  const { record, marker } = resolvedSession(agentSessionId, sessionScope);
  const turn = lastTurn(record);
  const running = turn && !TERMINAL.has(turn.state);
  let openElsewhere = null;
  // While this Bridge's own turn runs, or its process still waits for a command,
  // Claude Code would list that; only an idle session needs its list.
  const own = queue.host(sessionsDirectory(), record.agent, record.agent_session_id);
  if (record.agent === "claude" && !running && !own) {
    try { openElsewhere = await claudeOpenElsewhere(record); } catch { openElsewhere = null; }
  }
  return {
    agent_session_id: record.agent_session_id, ...marker, agent: record.agent, title: record.title, cwd: record.cwd,
    sandbox: record.sandbox, started_by: record.started_by, created_at: record.created_at, updated_at: record.updated_at,
    turns: record.turns || 0,
    waiting_messages: queue.waiting(sessionsDirectory(), record.agent, record.agent_session_id).length,
    ...(turn?.left_running ? { left_running: turn.left_running } : {}),
    state: running ? (turn.state === "waiting_on_user" ? "waiting_on_user" : "running") : "idle",
    last_turn: turn ? { job_id: turn.job_id, state: turn.state, final: turn.final, error: turn.error, error_type: turn.error_type,
      created_at: turn.created_at, finished_at: turn.finished_at, ...(turn.model_note ? { model_note: turn.model_note } : {}) } : null,
    // Claude Code only: the session is running in the person's Claude app or a
    // terminal, beyond this Bridge's own turn. Codex can't report this.
    open_elsewhere: openElsewhere,
    open: sessions.openLinks(record.agent, record.agent_session_id),
  };
}

async function readSession({ agentSessionId, sessionScope, limit = 10, agent }) {
  const { record, marker } = resolvedSession(agentSessionId, sessionScope, agent);
  const count = Number(limit);
  if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error("limit must be between 1 and 30.");
  let read;
  if (record.agent === "claude") {
    const file = sessions.claudeTranscriptFile(record.agent_session_id, record.cwd);
    read = file ? sessions.claudeTranscriptMessages(file, count) : { messages: [], truncated: false, not_saved_yet: true };
  } else {
    try { read = await sessions.codexThreadMessages(await sessionExecutable(record), record.agent_session_id, { cwd: record.cwd, limit: count }); }
    catch (error) {
      throw Object.assign(new Error("Codex could not read this thread right now. Check that Codex is installed and signed in, then retry."),
        { statusCode: 502, errorType: "session_read_failed" });
    }
  }
  return { agent_session_id: record.agent_session_id, ...marker, agent: record.agent, title: record.title,
    source: record.agent === "claude" ? "claude_code_session" : "codex_thread", ...read,
    open: sessions.openLinks(record.agent, record.agent_session_id) };
}

function stopSession({ agentSessionId, sessionScope }) {
  const { record, marker } = resolvedSession(agentSessionId, sessionScope);
  const { agent, agent_session_id: id } = record;
  const turn = lastTurn(record);
  if (!turn || TERMINAL.has(turn.state)) {
    // Between turns: what waits is taken back, and a command it left running ends with its process.
    const waiting = queue.waiting(sessionsDirectory(), agent, id);
    for (const { jobId } of waiting) takeBack(jobId);
    const open = queue.host(sessionsDirectory(), agent, id);
    queue.askToEnd(sessionsDirectory(), agent, id);
    return { agent_session_id: id, ...marker, agent, stopped: Boolean(open) || waiting.length > 0, state: "idle",
      ...(turn ? { job_id: turn.job_id } : {}) };
  }
  // The message that shares another one's turn doesn't end that turn; Stop for the session does, with all the session still runs.
  const joined = turn.joined_job_id && loadJob(turn.joined_job_id);
  for (const { jobId } of queue.waiting(sessionsDirectory(), agent, id)) takeBack(jobId);
  const cancelled = cancelJob(joined && !TERMINAL.has(joined.state.status) ? joined.id : turn.job_id, agent);
  queue.askToEnd(sessionsDirectory(), agent, id);
  return { agent_session_id: id, ...marker, agent, stopped: cancelled.cancel_requested === true,
    job_id: turn.job_id, state: cancelled.state, cancel_requested: cancelled.cancel_requested };
}

// What this job's chat may show of its work to everybody in it.
const jobStory = (id) => live.storyOf(jobDir(id));

/**
 * What the agent does in this job's session, for the computer's owner who
 * watches it (live-steps.js). It follows the session into its copy.
 */
function liveSteps({ jobId, after }) {
  const job = UUID.test(jobId || "") && loadJob(jobId);
  if (!job) throw new Error("No local job has that id.");
  const { agent, agentSessionId } = job.state, scope = job.request.sessionScope;
  if (!scope) throw new Error("This job has no session to watch.");
  if (!agentSessionId) return { steps: [], cursor: null, reset: true, state: "running" }; // A new Codex thread gets its id in a moment.
  const record = latestFork(scopedRecord(agentSessionId, scope), scope), last = lastTurn(record);
  const working = last && !TERMINAL.has(last.state);
  return { ...live.read(sessionsDirectory(), agent, record.agent_session_id, after), agent, agent_session_id: record.agent_session_id,
    state: working ? last.state : "idle", ...(last ? { job_id: last.job_id } : {}) };
}

function listSessions({ sessionScope, limit = 10 }) {
  const scope = sessions.sessionScope(sessionScope);
  const count = Number(limit);
  if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error("limit must be between 1 and 30.");
  return { sessions: sessions.listRecords(sessionsDirectory(), scope, count).map((record) => {
    const turn = lastTurn(record);
    return { agent_session_id: record.agent_session_id, agent: record.agent, title: record.title, cwd: record.cwd,
      started_by: record.started_by, updated_at: record.updated_at, turns: record.turns || 0,
      state: turn && !TERMINAL.has(turn.state) ? "running" : "idle", last_job_id: turn?.job_id || null,
      open: sessions.openLinks(record.agent, record.agent_session_id) };
  }) };
}

async function superviseInteractive({ id: ownId, directory, state, request }) {
  const { createCodexRpcSession } = require("./codex-rpc");
  const pending = new Map();
  const joined = []; // Messages this turn took on while it ran; they end with it.
  let steering = null, steerAfter = 0, bridgeStopped = false;
  let stopped, failed = false, timer, poll, session, toolProxy, toolBroker, resourceClosure;
  const logs = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  // What it does, step by step, for the person who watches and for the chat. The built-in runtime has its own.
  const own = { id: ownId, directory, state, request };
  const watched = request.gateway ? null : live.watch(() => joined.at(-1) || own);
  const steps = watched && live.codexSteps(watched.put, { cwd: request.cwd });
  const show = (work) => { if (watched) try { work(); } catch { /* A full disk, say. The work itself goes on. */ } };
  const watchSession = (id) => show(() => { if (request.sessionScope) watched.open(sessionsDirectory(), "codex", id); });
  const persist = () => {
    state.pendingRequests = [...pending.values()].map((value) => value.display);
    if (!stopped) state.status = pending.size ? "waiting_on_user" : "running";
    saveState(directory, state);
  };
  const clearRequest = (nativeId, outcome = "stopped") => {
    for (const [id, value] of pending) {
      if (value.native.id !== nativeId) continue;
      pending.delete(id);
      show(() => watched.put({ id, state: outcome, ended_at: new Date().toISOString() }));
      fs.rmSync(path.join(directory, `${id}.request.json`), { force: true });
      fs.rmSync(path.join(directory, `${id}.response.json`), { force: true });
    }
    persist();
  };
  const closeResources = () => {
    // Run both independent closures even if private-file cleanup or a transport
    // rejects. A rejected close must not skip the owned runtime's cancellation.
    if (!resourceClosure) resourceClosure = Promise.allSettled([
      Promise.resolve().then(() => toolBroker ? toolBroker.close() : toolProxy?.close()),
      Promise.resolve().then(() => session?.close()),
    ]);
    return resourceClosure;
  };
  const stop = (status) => {
    if (stopped) return;
    stopped = status;
    void closeResources();
  };
  const onSignal = () => {
    if (stopped) return;
    bridgeStopped = failed = true;
    Object.assign(state, BRIDGE_STOPPED);
    stop("failed");
  };
  // Codex takes a message into its running turn ("steering"). A turn that can't
  // take it (it is ending, or this Codex is older) leaves it for the next one.
  const steer = async () => {
    if (Date.now() < steerAfter || !request.sessionScope || !session?.turnId) return;
    const [next] = queue.waiting(sessionsDirectory(), "codex", state.agentSessionId);
    const job = next && loadJob(next.jobId);
    if (!job?.state.waiting || job.request.sandbox !== request.sandbox || Date.parse(job.state.waiting.until || 0) > Date.now()) return;
    const lock = path.join(job.directory, "supervisor.lock");
    if (!queue.lock(lock)) return;
    if (fs.existsSync(path.join(job.directory, "cancel"))) { withdraw(job, "cancelled"); queue.unlock(lock); return; } // Taken back meanwhile.
    try {
      await session.steer(job.request.images?.length ? agentImages.codexInput(job.request.prompt, job.request.images) : job.request.prompt);
      joined.push(job);
      delivered(job, { status: "running", startedAt: new Date().toISOString(), supervisorPid: process.pid, agentPid: state.agentPid,
        threadId: state.threadId, joinedJobId: ownId });
      show(() => watched.put(live.messageStep(job)));
    } catch (error) {
      steerAfter = error.unsupported ? Infinity : Date.now() + 2000;
      queue.unlock(lock);
    }
  };
  Object.assign(state, { supervisorPid: process.pid, status: "running", startedAt: new Date().toISOString() });
  persist();
  if (state.agentSessionId) watchSession(state.agentSessionId);
  show(() => watched.put(live.messageStep(own)));
  try {
    if (fs.existsSync(path.join(directory, "cancel"))) { stopped = "cancelled"; return { ended: true }; }
    if (request.gateway) toolProxy = createNativeToolProxy({ gateway: request.gateway, token: process.env.SHAPES_NATIVE_TOOL_TOKEN,
      getContext: () => ({ threadId: session?.threadId, turnId: session?.turnId }) });
    if (toolProxy?.definitions.length) {
      toolBroker = await createToolBroker(toolProxy);
      state.toolBrokerDirectory = toolBroker.directory;
      persist();
    }
    const runtimeConfig = request.gateway ? launchConfiguration(request.gateway) : {};
    if (toolBroker) runtimeConfig.launchArgs.push(...toolBroker.launchArgs);
    session = createCodexRpcSession({
      executable: request.executable, cwd: request.cwd, sandbox: request.sandbox,
      ...(request.personalProfile ? require("./personal-codex").personalConfiguration(request.personalProfile) : {}),
      ...(request.gateway ? { ...runtimeConfig, resumeThreadId: request.resumeThreadId, usageBaseline: request.usageBaseline } : {
        ...(request.resumeSessionId ? { resumeThreadId: request.resumeSessionId } : { threadName: request.title }),
        pickAvailableModel: request.pickAvailableModel === true,
      }),
      startupRetries: request.gateway ? 1 : 0,
      onLifecycle(value) {
        state.runtimeStartup = { ...value, at: new Date().toISOString() };
        // The retry owns a new process; retain the actual PID for diagnostics.
        state.agentPid = session?.child?.pid;
        persist();
        if (state.sessionId) appendJobEvent(directory, { type: "runtime.startup", ...state.runtimeStartup });
      },
      onEvent(value) {
        if (request.gateway) value = redactRuntimeValue(value);
        if (!request.gateway) for (const job of [{ directory, state }, ...joined]) noteActivity(job.directory, job.state, value);
        show(() => steps.event(value));
        if (state.sessionId) appendJobEvent(directory, value);
        if (value.type === "usage.updated") { state.usage = value.usage; state.runtimeUsageTotal = value.total_usage; persist(); }
        if (value.type === "thread.started") {
          state.threadId = value.thread_id;
          if (request.sessionScope) bindSession(state, request, value.thread_id);
          watchSession(value.thread_id);
          persist();
        }
        if (value.type === "model.substituted") {
          state.modelNote = `Codex's configured model ${value.configured} isn't offered on this account, so this turn used ${value.model}, the account's default.`;
          persist();
        }
        if (value.type === "input.delivered" && request.input) {
          state.inputDelivered = true;
          state.inputDeliveredThreadId = value.thread_id;
          state.inputContext = request.inputContext || {};
          persist();
        }
        if (value.type === "item.completed" && isCodexPermissionDenial(value.item)) {
          state.permissionDenials = (state.permissionDenials || 0) + 1;
          state.errorType = "permission_denied";
          failed = true;
          persist();
        }
        if (value.type === "turn.failed") {
          failed = true;
          if (typeof value.error?.message === "string" && value.error.message.trim()) state.agentError = value.error.message.slice(0, 4000);
        }
        if (value.type === "item.completed" && value.item?.type === "agent_message") {
          const result = Buffer.from(value.item.text || "");
          state.resultTruncated = result.length > MAX_OUTPUT;
          writePrivate(path.join(directory, "result.txt"), result.subarray(0, MAX_OUTPUT));
        }
      },
      ...(watched ? { onLive(value) { show(() => steps.event(value)); } } : {}),
      onDiagnostic(kind, chunk) {
        if (!Object.prototype.hasOwnProperty.call(logs, kind)) return;
        if (request.gateway && process.env.SHAPES_RUNTIME_TOKEN) chunk = Buffer.from(String(chunk).split(process.env.SHAPES_RUNTIME_TOKEN).join("[redacted]"));
        const combined = Buffer.concat([logs[kind], Buffer.from(chunk)]);
        if (combined.length > MAX_OUTPUT) state[`${kind}Truncated`] = true;
        logs[kind] = combined.subarray(Math.max(0, combined.length - MAX_OUTPUT));
        writePrivate(path.join(directory, `${kind}.log`), request.gateway ? redactRuntimeValue(logs[kind].toString()) : logs[kind]);
      },
      onServerRequest(native) {
        try {
          if (request.gateway) native = redactRuntimeValue(native);
          if (stopped || pending.size >= 16 || Buffer.byteLength(JSON.stringify(native)) > 128 * 1024) throw new Error("Unsupported approval request.");
          const display = normalizeRequest(native);
          pending.set(display.id, { native, display });
          writePrivate(path.join(directory, `${display.id}.request.json`), JSON.stringify({ native, display }));
          persist();
          show(() => watched.put(live.askStep(joined.at(-1) || own, display, native.params?.itemId)));
        } catch {
          failed = true;
          state.errorType = "unsupported_approval";
          state.error = "This request requires approval in the local app. The computer task stopped without granting it.";
          stop("failed");
        }
      },
      onRequestResolved({ id: nativeId }) { clearRequest(nativeId); },
    });
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    poll = setInterval(() => {
      if ([{ directory, state }, ...joined].some(stopAsked)) { stop("cancelled"); return; }
      if (stopped) return;
      steering ||= steer().finally(() => { steering = null; });
      for (const [id, value] of pending) {
        const file = path.join(directory, `${id}.response.json`);
        if (!fs.existsSync(file)) continue;
        try {
          const response = JSON.parse(fs.readFileSync(file, "utf8"));
          if (response.cancel) { stop("cancelled"); return; }
          session.respond(value.native.id, response.result);
          clearRequest(value.native.id, "done");
        } catch {
          failed = true;
          state.error = "The local agent could not accept the response. The task stopped.";
          stop("failed");
        }
      }
    }, 100);
    if (request.timeout) timer = setTimeout(() => stop("timed_out"), request.timeout * 1000);
    const completion = session.start(request.runtimeInput || request.input
      || (request.images?.length ? agentImages.codexInput(request.prompt, request.images) : request.prompt));
    state.agentPid = session.child?.pid;
    persist();
    const result = await completion;
    Object.assign(state, { usage: result.usage, ...(result.totalUsage ? { runtimeUsageTotal: result.totalUsage } : {}), exitCode: result.exitCode, signal: result.signal });
    if (result.status !== "completed") failed = true;
    if (typeof result.error?.message === "string" && result.error.message.trim()) state.agentError ||= redactRuntimeValue(result.error.message).slice(0, 4000);
  } catch (error) {
    // Not the agent's own report: never quote it (it can carry local paths).
    // A cancel or deadline closes the session on purpose, and a permission
    // denial keeps its own explanation.
    failed = true;
    if (!stopped && !state.error && !state.agentError && state.errorType !== "permission_denied") {
      const startupTimeout = error.code === "CODEX_RPC_TIMEOUT" && ["initialize", "thread_start", "turn_start"].includes(error.phase);
      Object.assign(state, { errorType: startupTimeout ? "startup_timeout" : "process_error",
        error: startupTimeout ? (error.phase === "initialize"
          ? "The runtime could not initialize in time. No task was sent to the model. Restart shapesSI on this computer and try again."
          : "The runtime timed out while starting the task. It was not automatically retried. Check the task status before trying again.")
          : request.gateway ? "The built-in runtime stopped before reporting a result. Retry the task or restart shapesSI on this computer."
          : "Codex stopped before reporting a result. Check that Codex is installed, signed in and up to date on this computer, then retry; if it keeps happening, restart shapesSI Bridge." });
    }
  } finally {
    clearInterval(poll); clearTimeout(timer);
    process.removeListener("SIGTERM", onSignal); process.removeListener("SIGINT", onSignal);
    const [transportClosure, processClosure] = await closeResources();
    await steering;
    if (transportClosure.status === "rejected") {
      stopped = "failed";
      state.errorType = "tool_transport_cleanup_unconfirmed";
      state.error = "The local capability transport could not finish cleanup. Check this computer and read operation receipts before retrying an action.";
    }
    if (processClosure.status === "rejected" || processClosure.value?.processExited === false) {
      stopped = "failed";
      state.errorType = "process_exit_unconfirmed";
      state.error = "The local agent was asked to stop, but its exit could not be confirmed. Check this computer before starting another task.";
    }
    for (const value of [...pending.values()]) clearRequest(value.native.id);
    state.pendingRequests = [];
    state.status = stopped || (failed ? "failed" : "completed");
    state.finishedAt = new Date().toISOString();
    if (state.status === "failed" && state.errorType === "permission_denied") state.error = "The local agent was blocked by tool permissions.";
    else if (state.status === "failed" && !state.error) Object.assign(state, failureReason({ agent: "codex", funding: state.funding, agentError: state.agentError, exitCode: state.exitCode, signal: state.signal, errorType: state.errorType }));
    // The terminal state is the job's last write: whoever sees it can rely
    // on the complete event history (and may remove the job directory).
    if (state.sessionId) appendJobEvent(directory, { type: "job.finished", state: state.status });
    show(() => { steps.over(); for (const job of [own, ...joined]) watched.ended(job, readOutput(directory, "result.txt")); });
    saveState(directory, state);
    show(() => { for (const { id } of [own, ...joined]) watched.put(live.endStep({ id, state })); watched.close(); });
    for (const job of joined) {
      const result = readOutput(directory, "result.txt");
      if (result) writePrivate(path.join(job.directory, "result.txt"), result);
      for (const key of ["status", "finishedAt", "error", "errorType", "exitCode", "signal", "resultTruncated", "modelNote", "permissionDenials"]) {
        if (state[key] !== undefined) job.state[key] = state[key];
      }
      saveState(job.directory, job.state);
    }
  }
  return { ended: !bridgeStopped && state.errorType !== "process_exit_unconfirmed" };
}

function redactRuntimeValue(value) {
  const tokens = [process.env.SHAPES_RUNTIME_TOKEN, process.env.SHAPES_NATIVE_TOOL_TOKEN].filter(Boolean);
  if (!tokens.length) return value;
  const clean = text => tokens.reduce((result, token) => result.split(token).join("[redacted]"), text);
  if (typeof value === "string") return clean(value);
  return JSON.parse(clean(JSON.stringify(value)));
}

function appendJobEvent(directory, value) {
  const file = path.join(directory, "events.jsonl");
  if (fs.existsSync(file) && fs.statSync(file).size >= 8 * 1024 * 1024) return;
  let encoded = JSON.stringify(value);
  encoded = redactRuntimeValue(encoded);
  if (Buffer.byteLength(encoded) > 32768) encoded = JSON.stringify({ type: value.type, truncated: true,
    item: value.item ? { id: value.item.id, type: value.item.type, status: value.item.status,
      text: String(value.item.text || "").slice(0, 4000) } : undefined });
  encoded = redactRuntimeValue(encoded);
  fs.appendFileSync(file, encoded + "\n", { mode: 0o600 });
}

function jobEvents(id, cursor = 0, limit = 100) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid event cursor or limit.");
  const file = path.join(jobDir(id), "events.jsonl");
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
  if (cursor > lines.length) throw new Error("Event cursor exceeds available history.");
  const events = lines.slice(cursor, cursor + limit).map((line) => JSON.parse(line));
  return { events, cursor: cursor + events.length, has_more: cursor + events.length < lines.length };
}

function resumeContext(id) {
  const state = loadState(jobDir(id));
  return { resumeThreadId: state.threadId, usageBaseline: state.runtimeUsageTotal,
    inputDeliveredThreadId: state.inputDelivered ? state.inputDeliveredThreadId : undefined,
    inputContext: state.inputDelivered ? state.inputContext || {} : {} };
}

// How a denied action is named in receipts: the agent's own description of a
// command, or the file's name; never the raw command or full path.
function deniedSummary(tool, input) {
  const value = input && typeof input === "object" ? input : {};
  if (typeof value.description === "string" && value.description.trim()) return value.description;
  if (tool === "Bash") return live.commandName(value.command);
  const file = value.file_path || value.notebook_path;
  if (typeof file === "string" && file) return `Editing ${path.basename(file)}`;
  return "";
}

// "What it's doing now" for the chat's task card: one short line from the
// agent's own stream (a step it named, a command's program, a file), never its
// private reasoning. Saved at most every two seconds.
function activityLine(value) {
  const short = (text, limit = 160) => String(text || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const base = (file) => path.basename(String(file || ""));
  if (value?.type === "system" && value.subtype === "task_started") return short(value.description);
  // API errors the CLI streams as synthetic assistant messages are not a step.
  if (value?.type === "assistant" && Array.isArray(value.message?.content) && !value.error && value.message?.model !== "<synthetic>") {
    for (const block of [...value.message.content].reverse()) {
      if (block?.type === "tool_use") {
        const input = block.input || {};
        if (block.name === "Bash") return short(input.description || live.commandName(input.command));
        if (["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(block.name)) return short(`Editing ${base(input.file_path || input.notebook_path)}`);
        if (block.name === "Read") return short(`Reading ${base(input.file_path)}`);
        if (["Grep", "Glob"].includes(block.name)) return "Searching the code";
        if (block.name === "Task" || block.name === "Agent") return short(input.description || "Working on a subtask");
        return short(`Using ${block.name}`);
      }
      if (block?.type === "text" && block.text?.trim()) return short(block.text.split(/(?<=[.!?])\s/)[0]);
    }
  }
  const item = value?.item;
  if (value?.type === "item.started" && item?.type === "command_execution") return live.commandName(item.command);
  if (value?.type === "item.started" && item?.type === "file_change") return "Editing files";
  if (value?.type === "item.completed" && item?.type === "agent_message" && item.text?.trim()) return short(item.text.split(/(?<=[.!?])\s/)[0]);
  return "";
}

// Claude Code ends a turn while a command it started in the background is still
// running, stays alive for it, and picks the work up again when the command
// reports. Between those two moments it streams nothing, so the status line kept
// the last thing it did and the run looked stuck while its session looked idle.
const BACKGROUND_WAIT = "Waiting on a command it left running";
const BACKGROUND_WAIT_NOTE_MS = Number(process.env.SHAPES_BACKGROUND_WAIT_NOTE_MS) || 5000;

function noteActivity(directory, state, value) {
  const text = activityLine(value);
  if (!text || state.activity?.text === text) return;
  state.activity = { text, at: new Date().toISOString() };
  const now = Date.now();
  if (!state.activitySavedAt || now - state.activitySavedAt > 2000) { state.activitySavedAt = now; saveState(directory, state); }
}

// The vendor reported its session id. A new Codex thread registers here; if a
// resumed Claude Code session continued under a new id, the record follows it
// so later turns keep reaching the conversation the person sees.
function bindSession(state, request, reported) {
  const id = typeof reported === "string" ? reported.toLowerCase() : "";
  if (!sessions.SESSION_ID.test(id) || state.agentSessionId === id) return;
  const previous = state.agentSessionId;
  state.agentSessionId = id;
  try {
    const record = previous ? sessions.readRecord(sessionsDirectory(), state.agent, previous) : null;
    saveSessionRecord({ agent: state.agent, id, scope: request.sessionScope, cwd: request.cwd, sandbox: request.sandbox,
      title: record?.title || request.title, startedBy: record?.started_by ?? request.startedBy, jobId: state.id, executable: request.executable });
    // A new Codex thread: messages sent from now on wait for this process.
    if (!previous) queue.open(sessionsDirectory(), state.agent, id);
  } catch { /* The receipt still carries the vendor id. */ }
}

async function supervise(id) {
  // A second supervisor invocation must never start the same task twice.
  if (!queue.lock(path.join(jobDir(id), "supervisor.lock"))) return;
  let job = loadJob(id);
  if (!job || job.state.startedAt || TERMINAL.has(job.state.status)) return;
  const { agent = "codex", sessionScope } = job.request;
  if (!sessionScope) { await runJob(job); return; }
  // One process per session. It also takes what waits for the session, one turn after the other.
  let held = job.state.agentSessionId;
  if (held && !queue.open(sessionsDirectory(), agent, held)) {
    // Another one has the session: this message waits for it.
    if (!job.state.waiting) {
      job.state.waiting = { reason: "working" };
      saveState(job.directory, job.state);
      queue.add(sessionsDirectory(), agent, held, id);
    }
    queue.unlock(path.join(job.directory, "supervisor.lock"));
    return;
  }
  try {
    if (job.state.waiting) {
      // In line like the others: the first one is not always the one this process was started for.
      queue.unlock(path.join(job.directory, "supervisor.lock"));
      job = await nextWaiting(agent, held);
    }
    while (job) {
      held = job.state.agentSessionId || held;
      queue.endHandled(sessionsDirectory(), agent, held);
      if (job.state.waiting) delivered(job, { supervisorPid: process.pid });
      const { ended } = await runJob(job);
      held = job.state.agentSessionId && agent === "codex" ? job.state.agentSessionId : held;
      if (!ended || !held) return;
      job = await nextWaiting(agent, held);
      if (job) continue;
      // A message can arrive just as this process lets go of the session.
      queue.close(sessionsDirectory(), agent, held);
      if (!queue.waiting(sessionsDirectory(), agent, held).length || !queue.open(sessionsDirectory(), agent, held)) return;
      job = await nextWaiting(agent, held);
    }
  } finally { if (held) queue.close(sessionsDirectory(), agent, held); }
}

const CLAUDE_RUN = { readOutput, writePrivate, saveState, noteActivity, deniedSummary, failureReason, bindSession, delivered, withdraw, waitAgain, inLine, holdUntil, currentTurn,
  stopAsked, waitElsewhere, othersInSession, findSessionFile: sessions.claudeTranscriptFile, live, sessionsDirectory, loadJob, BRIDGE_STOPPED, MAX_OUTPUT, BACKGROUND_WAIT, BACKGROUND_WAIT_NOTE_MS, FAILURE_HINTS };

// Runs one job. `ended`: its process is gone and the Bridge wasn't stopped, so another may follow.
function runJob(job) {
  if (job.request.agent === "claude") return runClaude(job, CLAUDE_RUN);
  return job.request.interactive ? superviseInteractive(job) : superviseExec(job);
}

// Codex without a session: one `codex exec` run.
async function superviseExec({ directory, state, request }) {
  let child, poll, deadline, shutdown, finishExit, stopped, bridgeStopped = false;
  let turnCompleted = false, turnFailed = false;
  let lineBuffer = "";
  const decoder = new StringDecoder("utf8");
  const logs = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const stop = (status) => {
    if (stopped) return;
    stopped = status;
    shutdown = closeProcessGroup(child).then((result) => { finishExit?.(result); return result; });
  };
  const finish = (status, detail = {}) => {
    clearInterval(poll); clearTimeout(deadline);
    Object.assign(state, detail, { status, pendingRequests: [], finishedAt: new Date().toISOString() });
    saveState(directory, state);
  };
  function capture(kind, chunk) {
    const combined = Buffer.concat([logs[kind], chunk]);
    if (combined.length > MAX_OUTPUT) state[`${kind}Truncated`] = true;
    logs[kind] = combined.subarray(Math.max(0, combined.length - MAX_OUTPUT));
    writePrivate(path.join(directory, `${kind}.log`), logs[kind]);
  }
  function event(line) {
    try {
      const value = JSON.parse(line);
      if (value.type === "thread.started" && typeof value.thread_id === "string") {
        state.threadId = value.thread_id;
        // The desktop task must be discoverable while the job is still running.
        saveState(directory, state);
      }
      if (value.type === "item.completed" && isCodexPermissionDenial(value.item)) {
        state.permissionDenials = (state.permissionDenials || 0) + 1;
        state.errorType = "permission_denied";
        turnFailed = true;
        saveState(directory, state);
      }
      if (value.type === "turn.completed") { turnCompleted = true; state.usage = value.usage; }
      if (value.type === "turn.failed" || value.type === "error") {
        turnFailed = true;
        const message = value.type === "error" ? value.message : value.error?.message;
        if (typeof message === "string" && message.trim()) state.agentError = message.slice(0, 4000);
      }
      if (value.type === "item.completed" && value.item?.type === "agent_message") {
        const result = Buffer.from(value.item.text || "");
        state.resultTruncated = result.length > MAX_OUTPUT;
        writePrivate(path.join(directory, "result.txt"), result.subarray(0, MAX_OUTPUT));
      }
    } catch { /* Non-JSON diagnostic lines are retained in stdout.log. */ }
  }
  try {
    Object.assign(state, { supervisorPid: process.pid, status: "running", startedAt: new Date().toISOString() });
    saveState(directory, state);
    if (fs.existsSync(path.join(directory, "cancel"))) { finish("cancelled"); return { ended: true }; }
    child = spawnOwned(request.executable, argumentsFor("codex", request),
      { cwd: request.cwd, env: agentEnvironment(), detached: true, cleanupReceipt: true, stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) { state.agentPid = child.pid; saveState(directory, state); }
    child.stdin.on("error", () => {}); // Early CLI exits can close stdin before the prompt is consumed.
    child.stdin.end(request.prompt);
    child.stdout.on("data", (chunk) => {
      capture("stdout", chunk);
      lineBuffer += decoder.write(chunk);
      let newline;
      while ((newline = lineBuffer.indexOf("\n")) !== -1) {
        event(lineBuffer.slice(0, newline)); lineBuffer = lineBuffer.slice(newline + 1);
      }
      if (lineBuffer.length > 1024 * 1024) lineBuffer = "";
    });
    child.stderr.on("data", (chunk) => capture("stderr", chunk));
    const onSignal = () => {
      if (stopped) return;
      bridgeStopped = true;
      Object.assign(state, BRIDGE_STOPPED);
      stop("failed");
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    poll = setInterval(() => { if (fs.existsSync(path.join(directory, "cancel"))) stop("cancelled"); }, 250);
    if (request.timeout) deadline = setTimeout(() => stop("timed_out"), request.timeout * 1000);
    const exit = await new Promise((resolve, reject) => {
      finishExit = resolve;
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ exitCode: code, signal }));
    });
    const cleanup = shutdown ? await shutdown : null;
    lineBuffer += decoder.end();
    if (lineBuffer) event(lineBuffer);
    if (cleanup?.processExited === false) {
      finish("failed", { errorType: "process_exit_unconfirmed",
        error: "The local agent was asked to stop, but its exit could not be confirmed. Check this computer before starting another task." });
      return { ended: false };
    }
    const success = exit.exitCode === 0 && turnCompleted && !turnFailed;
    finish(stopped || (success ? "completed" : "failed"), {
      ...exit,
      ...(!stopped && !success ? {
        ...(state.errorType === "permission_denied" ? {
          error: "The local agent was blocked by tool permissions. This background runner cannot handle interactive approval; review access in the local agent before continuing.",
        } : failureReason({ agent: "codex", agentError: state.agentError, exitCode: exit.exitCode, signal: exit.signal,
          errorType: state.errorType || (exit.exitCode === 0 ? undefined : "process_error") })),
      } : {}),
    });
  } catch (error) {
    if (child?.pid) signalOwned(child, "SIGKILL");
    finish("failed", { errorType: "process_error", error: error?.code
      ? `Codex could not be started on this computer (${error.code}). Reinstall or update Codex, then retry.`
      : "Codex stopped unexpectedly before reporting a result. Open Codex on this computer to check that it works, then retry." });
  }
  return { ended: !bridgeStopped };
}

module.exports = { startJob, getStatus, publicStatus, listJobs, cancelJob, respondJob, supervise, validateCwd, onDiskPath, failureReason, jobEvents, resumeContext, MAX_OUTPUT,
  keepWaitingMessages, sendTurn, sessionStatus, readSession, stopSession, listSessions, liveSteps, jobStory };
