"use strict";

// One Claude Code process and the jobs it carries.
//
// A job is one message and its answer. A session's process can carry several:
// it stays open while a command it started in the background runs (a page
// server, a test run), takes messages sent meanwhile over its open input, and
// goes on by itself when that command ends. So "the answer is there" and "the
// process has ended" are two different moments:
//
// - A result ends the jobs whose message that turn answered. A background
//   command doesn't hold them open. Claude Code's own helpers do: their work is
//   the job's work, and it reports once they are back.
// - A message goes to Claude Code as soon as it is there. Claude Code queues it
//   itself, takes it at its next step or as its next turn, and reports by the
//   message's id when it did. Only then is the message delivered.
// - When Claude Code goes on without a new message, the job whose command or
//   helper ended goes on (`resumed`).
//
// Runs outside a session (no `sessionScope`) keep one job per process and end
// with it.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { argumentsFor } = require("./agents");
const agentImages = require("./agent-images");
const { normalizeRequest } = require("./approvals");
const { agentEnvironment } = require("./login-shell-env");
const { spawnOwned, signalOwned } = require("./owned-process");
const { closeProcessGroup } = require("./process-close");
const queue = require("./session-queue");

// Background work of these kinds is the job's own; anything else (a shell command) isn't.
const HELPERS = new Set(["local_agent", "remote_agent", "local_workflow"]);
// When background work ended during a turn, Claude Code can go on about it right after that turn's result.
const SETTLE_MS = 750;
// From closing the input to the process's exit; a command Claude Code didn't report can hold it longer.
const EXIT_MS = 3000;
// How long a waiting message lets such a leftover command run before the process is ended for it.
const LEAVE_MS = Number(process.env.SHAPES_SESSION_LEAVE_MS) || 10000;
const IDLE_MS = 2000;
const POLL_MS = 250;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOT_SHOWN = "This approval couldn't be shown in the shapesSI chat. Continue without it, or say what you need.";
const LIMIT = /usage limit|rate limit|spend(?:ing)? limit|hit your (?:[\w-]+ ){0,3}limit|limit resets|\b429\b|quota|too many requests|credit balance|out of credits/i;

/**
 * Runs `first` and every message its session gets while the process lives.
 * `tools`: the job helpers of codex.js. Resolves with `ended`: false when the
 * Bridge itself was stopped or the process may still live, so nothing follows.
 */
async function runClaude(first, tools) {
  const { writePrivate, saveState, noteActivity, deniedSummary, failureReason, bindSession, delivered, withdraw, holdUntil, currentTurn, sessionsDirectory,
    loadJob, BRIDGE_STOPPED, MAX_OUTPUT, BACKGROUND_WAIT, BACKGROUND_WAIT_NOTE_MS, FAILURE_HINTS } = tools;
  const { request } = first;
  const inSession = Boolean(request.sessionScope);
  const sessionId = first.state.agentSessionId; // Messages wait under this id, whatever id the run reports.
  Object.assign(first, { uuid: crypto.randomUUID(), given: true, begun: true, open: true });
  const jobs = [first]; // In the order Claude Code got them.
  let turn = [first]; // The jobs whose message the running turn answers.
  let tasks = new Map(); // What runs in the background: id -> { helper, job }.
  let taskEnded = false, lastEnded = null, reportsMessages = false, turnsDone = 0;
  let settling = null; // Jobs whose answer is there, for the moment in which their turn may still go on.
  let child, poll, deadline, shutdown, finishExit, stopped, bridgeStopped = false, backgroundWait;
  // Only a run that asks its host keeps its input open, for approvals and for more messages.
  let inputClosed = !request.claudeHost, idleSince = null;
  let limitResetsAt = null, limited = false, lastFinished = Date.now();
  let lineBuffer = "";
  const decoder = new StringDecoder("utf8");
  const logs = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const pending = new Map(); // Approvals (`can_use_tool`) waiting for the person: id -> { native, display, requestId, job }.

  const save = (job) => { try { saveState(job.directory, job.state); } catch { /* The next change or its end saves it. */ } };
  const openJobs = () => jobs.filter((job) => job.open);
  const helpersOf = (job) => [...tasks.values()].filter((task) => task.helper && task.job === job).length;
  const commandsOf = (job) => [...tasks.values()].filter((task) => !task.helper && task.job === job).length;
  const waitingMessages = () => (inSession ? queue.waiting(sessionsDirectory(), "claude", sessionId) : []);
  const cancelAsked = (job) => fs.existsSync(path.join(job.directory, "cancel"));
  const send = (value) => { if (inputClosed) return; try { child.stdin.write(JSON.stringify(value) + "\n"); } catch {} };
  const closeInput = () => {
    if (inputClosed) return;
    inputClosed = true;
    try { child.stdin.end(); } catch {}
  };
  const stop = (status) => {
    if (stopped) return;
    stopped = status;
    shutdown = closeProcessGroup(child).then((result) => { finishExit?.(result); return result; });
  };

  // --- Approvals -----------------------------------------------------------

  const persistPending = (job) => {
    job.state.pendingRequests = [...pending.values()].filter((entry) => entry.job === job).map((entry) => entry.display);
    if (!stopped && job.open) job.state.status = job.state.pendingRequests.length ? "waiting_on_user" : "running";
    saveState(job.directory, job.state);
  };
  const forgetRequest = (id) => {
    const entry = pending.get(id);
    if (!entry) return null;
    pending.delete(id);
    fs.rmSync(path.join(entry.job.directory, `${id}.request.json`), { force: true });
    fs.rmSync(path.join(entry.job.directory, `${id}.response.json`), { force: true });
    return entry.job;
  };
  const clearHostRequest = (id) => { const job = forgetRequest(id); if (job) persistPending(job); };
  const answer = (requestId, response) => send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  const addDenied = (job, { tool, summary, by }) => {
    const entry = { tool: String(tool || "tool").slice(0, 80), summary: String(summary || "").replace(/\s+/g, " ").trim().slice(0, 300),
      ...(by ? { by } : {}) };
    const list = job.state.deniedActions || [];
    if (!list.some((item) => item.tool === entry.tool && item.summary === entry.summary) && list.length < 10) job.state.deniedActions = [...list, entry];
  };
  function hostRequest(value) {
    const ask = value.request || {};
    // Once the input is closed an answer could never arrive, so never show the request.
    if (inputClosed) return;
    if (ask.subtype !== "can_use_tool" || typeof value.request_id !== "string") {
      send({ type: "control_response", response: { subtype: "error", request_id: value.request_id, error: "Not supported here." } });
      return;
    }
    // A helper can ask between two turns, when no message is being answered.
    if (settling || (!turn.length && !openJobs().length)) goOn();
    const job = turn[0] || openJobs()[0];
    wake(job);
    const native = { method: "claude/canUseTool", params: { tool_name: ask.tool_name, input: ask.input, description: ask.description, cwd: request.cwd } };
    // Never approve what the chat can't show; the agent hears why.
    const refuse = () => {
      answer(value.request_id, { behavior: "deny", message: NOT_SHOWN });
      addDenied(job, { tool: ask.tool_name, summary: deniedSummary(ask.tool_name, ask.input) });
    };
    let display;
    try {
      if (stopped || pending.size >= 16) throw new Error("No room for another approval.");
      display = normalizeRequest(native);
    } catch { refuse(); save(job); return; }
    try {
      pending.set(display.id, { native, display, requestId: value.request_id, job });
      writePrivate(path.join(job.directory, `${display.id}.request.json`), JSON.stringify({ native, display }));
      persistPending(job);
    } catch { pending.delete(display.id); refuse(); } // Unsaved means nobody can answer it: deny now rather than leave Claude Code waiting.
  }
  function answerHost(id, entry, response) {
    answer(entry.requestId, response.result);
    if (response.result?.behavior === "deny") {
      addDenied(entry.job, { tool: entry.native.params.tool_name, summary: deniedSummary(entry.native.params.tool_name, entry.native.params.input), by: "person" });
    }
    clearHostRequest(id); // Removed from pending first, so a failed save never answers twice.
  }

  // --- How a job begins and ends --------------------------------------------

  // Claude Code took this message.
  function begin(job) {
    if (settling) endSettled();
    Object.assign(job, { begun: true, open: true });
    // Into a turn that already runs: one answer for both, until that turn shows otherwise.
    turn = turn.filter((item) => item.open);
    const [joined] = turn;
    turn.push(job);
    delivered(job, { status: "running", startedAt: new Date().toISOString(), supervisorPid: process.pid, agentPid: child.pid,
      threadId: first.state.threadId, ...(first.state.permissionMode ? { permissionMode: first.state.permissionMode } : {}),
      ...(joined ? { joinedJobId: joined.id } : {}) });
  }

  // Claude Code goes on without a new message: for the job whose command or helper ended.
  function goOn() {
    if (settling) { clearTimeout(settling.timer); turn = settling.jobs; settling = null; }
    else {
      const job = (lastEnded && jobs.includes(lastEnded) ? lastEnded : null) || openJobs()[0] || jobs.filter((item) => item.begun).at(-1);
      turn = job ? [job] : [];
    }
    lastEnded = null;
  }

  // A finished job is working again. Not for every turn: one that only takes
  // note of an ended command says nothing, and the answer before it stands.
  function wake(job) {
    if (job.open) return;
    job.open = true;
    Object.assign(job.state, { status: "running", resumed: (job.state.resumed || 0) + 1 });
    for (const key of ["finishedAt", "error", "errorType", "agentError", "exitCode", "signal", "leftRunning", "joinedJobId"]) delete job.state[key];
    save(job);
    if (inSession) currentTurn(job.state);
  }

  function finish(job, status, detail = {}) {
    for (const [id, entry] of [...pending]) if (entry.job === job) forgetRequest(id);
    const left = commandsOf(job);
    Object.assign(job.state, detail, { status, pendingRequests: [], finishedAt: new Date().toISOString() });
    if (left && !stopped) job.state.leftRunning = left; else delete job.state.leftRunning;
    job.open = false;
    lastFinished = Date.now();
    if (job === first) clearTimeout(deadline);
    saveState(job.directory, job.state);
  }

  // These jobs got the same answer: the first one carries it, the others say whose turn they joined.
  function end(ended, exit) {
    ended.forEach((job, index) => {
      if (index) job.state.joinedJobId = ended[0].id; else delete job.state.joinedJobId;
      const success = job.answered === true && !job.failed && (!exit || exit.exitCode === 0);
      if (success) { delete job.state.error; delete job.state.errorType; delete job.state.agentError; }
      finish(job, success ? "completed" : "failed", {
        // A finished turn whose process stays open has no exit yet; its own result says it succeeded.
        ...(exit || (success ? { exitCode: 0, signal: null } : {})),
        ...(success ? {} : job.state.errorType === "permission_denied" ? {
          error: request.claudeHost
            ? "Claude Code couldn't finish: an action it needed was denied."
            : "The local agent was blocked by tool permissions. This background runner cannot handle interactive approval; review access in the local agent before continuing.",
        } : failureReason({ agent: "claude", agentError: job.state.agentError, exitCode: exit?.exitCode, signal: exit?.signal,
          errorType: job.state.errorType || (!exit || exit.exitCode === 0 ? undefined : "process_error") })),
      });
    });
  }

  function endSettled() {
    if (!settling) return;
    const { jobs: ended, timer } = settling;
    clearTimeout(timer);
    settling = null;
    taskEnded = false;
    end(ended);
    // Nothing more goes to an account that is at its limit; what waits is kept until it resets.
    if (limited && (waitingMessages().length || jobs.some((job) => job.given && !job.begun))) stop("limited");
  }

  // The turn's answer is there. Its jobs end now, or with the process when nothing keeps that open.
  function settle(ready) {
    if (settling) { clearTimeout(settling.timer); ready = [...new Set([...settling.jobs, ...ready])]; }
    const busy = tasks.size || openJobs().some((job) => !ready.includes(job)) || jobs.some((job) => job.given && !job.begun)
      || waitingMessages().length;
    if (!busy) closeInput();
    settling = { jobs: ready, timer: setTimeout(endSettled, busy ? (taskEnded ? SETTLE_MS : 0) : EXIT_MS) };
    if (limited) endSettled(); // Before Claude Code spends the next message on the same limit.
  }

  function endTurn(value) {
    const members = turn.length ? turn : openJobs().slice(0, 1);
    turn = [];
    turnsDone++;
    const text = typeof value.result === "string" ? value.result.trim() : "";
    const succeeded = value.subtype === "success" && value.is_error === false;
    const denials = Array.isArray(value.permission_denials) ? value.permission_denials : [];
    for (const job of members) {
      if (!job.open && succeeded && !text) continue;
      wake(job);
      const { state } = job;
      if (typeof value.session_id === "string") state.threadId = value.session_id;
      state.permissionDenials = Math.max(state.permissionDenials || 0, denials.length);
      // Named by the agent's own description, never the raw command or path: receipts can reach a group chat.
      for (const denial of denials) addDenied(job, { tool: denial?.tool_name, summary: deniedSummary(denial?.tool_name, denial?.tool_input) });
      if (succeeded && text) {
        Object.assign(job, { answered: true, failed: false });
        delete state.agentError; delete state.errorType;
        saveResult(job, value.result);
        continue;
      }
      // Nothing to add after an ended command or helper: the answer before it stands.
      if (succeeded && job.answered) continue;
      job.failed = true;
      if (text) state.agentError = value.result.slice(0, 4000);
      else if (Array.isArray(value.errors) && typeof value.errors[0] === "string") state.agentError = value.errors[0].slice(0, 4000);
      // A denial it worked around doesn't explain a usage limit, sign-in or network failure.
      const known = typeof state.agentError === "string" && FAILURE_HINTS.some(([, pattern]) => pattern.test(state.agentError));
      state.errorType = state.permissionDenials > 0 && !known ? "permission_denied" : "agent_error";
      if (typeof state.agentError === "string" && LIMIT.test(state.agentError)) limited = true;
    }
    if (!inSession) {
      closeInput(); // The run's turn is over, and its process ends it.
      // Still alive a few seconds later: it is waiting on its own background command.
      backgroundWait = setTimeout(() => {
        if (stopped) return;
        first.state.activity = { text: BACKGROUND_WAIT, at: new Date().toISOString() };
        save(first);
      }, BACKGROUND_WAIT_NOTE_MS);
      return;
    }
    // Its own helpers are still at work, so the job is too.
    const ready = members.filter((job) => job.open && !helpersOf(job));
    for (const job of members) if (job.open && !ready.includes(job)) save(job);
    if (ready.length) settle(ready);
  }

  function saveResult(job, text) {
    const bytes = Buffer.from(text);
    job.state.resultTruncated = bytes.length > MAX_OUTPUT;
    writePrivate(path.join(job.directory, "result.txt"), bytes.subarray(0, MAX_OUTPUT));
  }

  // --- What Claude Code streams ----------------------------------------------

  function backgroundTasks(list) {
    const now = new Map();
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item?.task_id !== "string") continue;
      now.set(item.task_id, tasks.get(item.task_id)
        || { helper: HELPERS.has(item.task_type), job: turn[0] || openJobs()[0] || jobs.filter((job) => job.begun).at(-1) });
    }
    for (const [id, task] of tasks) if (!now.has(id)) { lastEnded = task.job; taskEnded = true; }
    tasks = now;
    // A finished job still says how many of its commands run.
    for (const job of jobs) {
      if (job.open || !job.begun || (job.state.leftRunning || 0) === commandsOf(job)) continue;
      job.state.leftRunning = commandsOf(job);
      save(job);
    }
  }

  function event(value) {
    if (stopped === "limited") return;
    if (value.type === "control_request" && request.claudeHost) { hostRequest(value); return; }
    if (value.type === "control_cancel_request" && request.claudeHost) {
      for (const [id, entry] of [...pending]) if (entry.requestId === value.request_id) clearHostRequest(id);
      return;
    }
    if (value.type === "command_lifecycle") {
      reportsMessages = true;
      const job = jobs.find((item) => item.uuid === value.command_uuid);
      if (!job || job.begun || limited) return;
      if (value.state === "started") begin(job);
      else if (["cancelled", "discarded", "refused"].includes(value.state)) {
        jobs.splice(jobs.indexOf(job), 1);
        withdraw(job, cancelAsked(job) ? "cancelled" : "failed");
      }
      return;
    }
    if (value.type === "rate_limit_event") {
      const info = value.rate_limit_info;
      if (info?.status === "rejected" && Number.isFinite(info.resetsAt)) limitResetsAt = info.resetsAt * 1000;
      return;
    }
    if (value.type === "system" && value.subtype === "background_tasks_changed") { backgroundTasks(value.tasks); return; }
    // Anything it streams after a turn's result means it is working again.
    clearTimeout(backgroundWait);
    if (value.type === "system" && value.subtype === "init" && typeof value.session_id === "string") {
      if (!turn.length && turnsDone) goOn();
      for (const { state, request: own } of turn) {
        state.threadId = value.session_id;
        if (typeof value.permissionMode === "string") state.permissionMode = value.permissionMode.slice(0, 40);
        if (inSession) bindSession(state, own, value.session_id);
      }
    }
    const helper = Boolean(value.parent_tool_use_id);
    if (value.type === "assistant" && !helper && !value.error && value.message?.model !== "<synthetic>"
        && (value.message?.content || []).some((part) => part?.type === "tool_use" || (part?.type === "text" && part.text?.trim()))) turn.forEach(wake);
    const working = helper ? openJobs().filter((job) => helpersOf(job)) : turn;
    for (const job of working.length ? working : openJobs().slice(0, 1)) {
      if (!job.open) continue;
      noteActivity(job.directory, job.state, value);
      // A denied action is a fact about the run, not its outcome: the agent
      // often works around it and finishes. The result decides.
      if (value.type === "system" && value.subtype === "permission_denied") job.state.permissionDenials = (job.state.permissionDenials || 0) + 1;
      if (value.type !== "assistant" || helper || job.answered || value.error || value.message?.model === "<synthetic>") continue;
      // The latest thing it said (its own words, not a helper's or an API error)
      // survives a stop, a crash or a lost result.
      const text = (value.message?.content || []).filter((part) => part?.type === "text").map((part) => part.text).join("\n").trim();
      if (text) saveResult(job, text);
    }
    if (value.type === "result") endTurn(value);
  }

  function line(text) {
    let value;
    try { value = JSON.parse(text); } catch { return; } // Diagnostic lines stay in stdout.log.
    if (value && typeof value === "object") try { event(value); } catch { /* One odd event never ends the run. */ }
  }

  // --- Messages for the running session ---------------------------------------

  function feed() {
    const entries = waitingMessages().filter(({ jobId }) => !jobs.some((job) => job.id === jobId));
    if (!entries.length) return;
    if (inputClosed || limited) {
      // It has answered and only a command it left running holds it: that ends for a message that waits.
      if (turnsDone && !turn.length && !openJobs().length && Date.now() - lastFinished > LEAVE_MS) stop("left");
      return;
    }
    for (const { jobId } of entries) {
      const job = loadJob(jobId);
      if (!job?.state.waiting) { queue.remove(sessionsDirectory(), "claude", sessionId, jobId); continue; }
      if (Date.parse(job.state.waiting.until || 0) > Date.now()) return;
      // Other access than this process has: that message gets a process of its own.
      if (job.request.sandbox !== request.sandbox || job.request.claudeHost !== true) {
        if (turnsDone && !turn.length && !openJobs().length) closeInput();
        return;
      }
      // An older Claude Code doesn't say when it takes a message: one at a time, between turns.
      if (!reportsMessages && (!turnsDone || turn.length || openJobs().length)) return;
      if (!queue.lock(path.join(job.directory, "supervisor.lock"))) return;
      Object.assign(job, { uuid: crypto.randomUUID(), given: true, begun: false, open: false });
      jobs.push(job);
      send({ ...agentImages.claudeUserMessage(job.request.prompt, job.request.images), uuid: job.uuid });
      if (!reportsMessages) { begin(job); return; }
    }
  }

  function tick() {
    if (stopped) return;
    if (openJobs().some(cancelAsked) || (inSession && queue.endAsked(sessionsDirectory(), "claude", sessionId))) { stop("cancelled"); return; }
    for (const [id, entry] of [...pending]) {
      const file = path.join(entry.job.directory, `${id}.response.json`);
      if (!fs.existsSync(file)) continue;
      let response;
      try { response = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (response.cancel) { stop("cancelled"); return; }
      try { answerHost(id, entry, response); } catch { /* State is saved again on the next change or at the end. */ }
    }
    if (!inSession) return;
    // Taken back before Claude Code took it: only this message goes.
    for (const job of jobs) {
      if (job.begun || job.takenBack || !cancelAsked(job)) continue;
      job.takenBack = true;
      send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "cancel_async_message", message_uuid: job.uuid } });
    }
    feed();
    // Nothing left to do or to wait for: the process may go.
    const idle = turnsDone && !turn.length && !settling && !tasks.size && !openJobs().length && !jobs.some((job) => !job.begun) && !waitingMessages().length;
    if (!idle) idleSince = null;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince > IDLE_MS) closeInput();
  }

  // --- The process ------------------------------------------------------------

  const onSignal = () => {
    if (stopped) return;
    bridgeStopped = true;
    for (const job of openJobs()) if (!settling?.jobs.includes(job)) Object.assign(job.state, BRIDGE_STOPPED);
    if (settling) endSettled();
    stop("failed");
  };
  function capture(kind, chunk) {
    const combined = Buffer.concat([logs[kind], chunk]);
    if (combined.length > MAX_OUTPUT) first.state[`${kind}Truncated`] = true;
    logs[kind] = combined.subarray(Math.max(0, combined.length - MAX_OUTPUT));
    writePrivate(path.join(first.directory, `${kind}.log`), logs[kind]);
  }
  const quiet = () => {
    clearInterval(poll); clearTimeout(deadline); clearTimeout(backgroundWait);
    process.removeListener("SIGTERM", onSignal); process.removeListener("SIGINT", onSignal);
  };
  // What was handed to a process that ended before it took it goes back to waiting, in its place.
  const giveBack = () => {
    for (const job of jobs) {
      if (job.begun) continue;
      if (cancelAsked(job)) withdraw(job, "cancelled");
      queue.unlock(path.join(job.directory, "supervisor.lock"));
    }
    if (stopped === "limited") holdUntil("claude", sessionId, limitResetsAt && limitResetsAt - Date.now() < DAY_MS ? limitResetsAt + 60000 : null);
  };
  const outcome = (exitUnconfirmed = false) => ({ ended: !bridgeStopped && !exitUnconfirmed });

  try {
    Object.assign(first.state, { supervisorPid: process.pid, status: "running", startedAt: new Date().toISOString() });
    saveState(first.directory, first.state);
    if (fs.existsSync(path.join(first.directory, "cancel"))) { finish(first, "cancelled"); return outcome(); }
    child = spawnOwned(request.executable, argumentsFor("claude", request),
      { cwd: request.cwd, env: agentEnvironment(), detached: true, cleanupReceipt: true, stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) { first.state.agentPid = child.pid; saveState(first.directory, first.state); }
    child.stdin.on("error", () => {}); // Early CLI exits can close stdin before the prompt is consumed.
    // The person's images go in the same first message as their task.
    const message = JSON.stringify({ ...agentImages.claudeUserMessage(request.prompt, request.images), uuid: first.uuid }) + "\n";
    if (request.claudeHost) child.stdin.write(message); // Stays open for approvals and further messages.
    else if (request.images?.length) child.stdin.end(message); // --input-format stream-json (argumentsFor)
    else child.stdin.end(request.prompt);
    child.stdout.on("data", (chunk) => {
      capture("stdout", chunk);
      lineBuffer += decoder.write(chunk);
      let newline;
      while ((newline = lineBuffer.indexOf("\n")) !== -1) {
        const text = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        line(text);
      }
      if (lineBuffer.length > 1024 * 1024) lineBuffer = "";
    });
    child.stderr.on("data", (chunk) => capture("stderr", chunk));
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    poll = setInterval(tick, POLL_MS);
    if (request.timeout) deadline = setTimeout(() => stop("timed_out"), request.timeout * 1000);
    const exit = await new Promise((resolve, reject) => {
      finishExit = resolve;
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ exitCode: code, signal }));
    });
    const cleanup = shutdown ? await shutdown : null;
    lineBuffer += decoder.end();
    if (lineBuffer) line(lineBuffer);
    quiet();
    tasks = new Map();
    const groups = settling ? [settling.jobs] : [turn.filter((job) => job.open)];
    if (settling) { clearTimeout(settling.timer); settling = null; }
    const left = openJobs();
    if (cleanup?.processExited === false) {
      for (const job of left) {
        finish(job, "failed", { errorType: "process_exit_unconfirmed",
          error: "The local agent was asked to stop, but its exit could not be confirmed. Check this computer before starting another task." });
      }
    } else if (stopped && !["left", "limited"].includes(stopped)) {
      for (const job of left) finish(job, stopped, exit);
    } else for (const group of [...groups, ...left.filter((job) => !groups[0].includes(job)).map((job) => [job])]) end(group, exit);
    for (const job of jobs) if (job.state.leftRunning) { delete job.state.leftRunning; save(job); }
    giveBack();
    return outcome(cleanup?.processExited === false);
  } catch (error) {
    quiet();
    if (child?.pid) signalOwned(child, "SIGKILL");
    for (const job of openJobs()) {
      finish(job, "failed", { errorType: "process_error", error: error?.code
        ? `Claude Code could not be started on this computer (${error.code}). Reinstall or update Claude Code, then retry.`
        : "Claude Code stopped unexpectedly before reporting a result. Open Claude Code on this computer to check that it works, then retry." });
    }
    giveBack();
    return outcome();
  }
}

module.exports = { runClaude };
