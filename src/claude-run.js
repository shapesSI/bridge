"use strict";

// One Claude Code process and the jobs it carries.
//
// A job is one message and its answer. A session's process can carry several:
// it stays open while a command it started in the background runs (a page
// server, a test run), takes messages sent meanwhile over its open input, and
// goes on by itself when that command ends. So "the answer is there" and "the
// process has ended" are two different moments:
//
// - A result ends the jobs whose message that turn answered, unless they still
//   wait: for Claude Code's own helpers, or for a command such as a test run
//   that brings it back when it ends. A server left on doesn't hold them, and
//   no command does for longer than HOLD_MS. Messages are taken all the while.
// - A command that takes longer keeps its process, for LONG_MS at most, and its
//   end is reported. If its process has to end before that, its job says so.
// - A message goes to Claude Code as soon as it is there. Claude Code queues it
//   itself, takes it at its next step or as its next turn, and reports by the
//   message's id when it did. Only then is the message delivered.
// - When Claude Code goes on without a new message, the job whose command or
//   helper ended goes on (`resumed`), whichever turn ran when that happened.
// - Between turns the person can work in the session in their own app. Then this
//   process is out of date, and the next message gets a new one.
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
const { servers, commandsToEnd } = require("./left-running");

// Background work of these kinds is the job's own; anything else (a shell command) isn't.
const HELPERS = new Set(["local_agent", "remote_agent", "local_workflow"]);
// When background work ended during a turn, Claude Code can go on about it right after that turn's result.
const SETTLE_MS = 750;
// From closing the input to the process's exit; a command Claude Code didn't report can hold it longer.
const EXIT_MS = 3000;
// How long a waiting message lets such a leftover command run before the process is ended for it.
const LEAVE_MS = Number(process.env.SHAPES_SESSION_LEAVE_MS) || 10000;
// How long a job that has its answer waits for a command it left running.
const HOLD_MS = Number(process.env.SHAPES_SESSION_HOLD_MS) || 10 * 60 * 1000;
// How long a message that needs a process of its own waits for a longer command than that.
const LONG_MS = Number(process.env.SHAPES_SESSION_LONG_MS) || 60 * 60 * 1000;
// How long until the next look for a server. One can take a moment to start.
const nextLook = (looks) => (looks < 10 ? 1000 : looks < 30 ? 3000 : 30000);
// Its helper or command has ended and Claude Code says nothing about it: then the answer before that was the last one.
const REPORT_MS = Number(process.env.SHAPES_SESSION_LEAVE_MS) || 10000;
// Claude Code writes the session's file within a moment of what it streams; what comes later is somebody else's.
const WRITES_MS = Number(process.env.SHAPES_SESSION_WRITES_MS) || 3000;
const LOOK_MS = 2000;
// Claude Code ends a turn at once when it is asked to. One that doesn't is ended with its process.
const INTERRUPT_MS = 5000;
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
  const { readOutput, writePrivate, saveState, noteActivity, deniedSummary, failureReason, bindSession, delivered, withdraw, waitAgain, inLine, holdUntil, currentTurn, sessionsDirectory,
    stopAsked, waitElsewhere, othersInSession, findSessionFile, live, loadJob, BRIDGE_STOPPED, MAX_OUTPUT, BACKGROUND_WAIT, BACKGROUND_WAIT_NOTE_MS, FAILURE_HINTS } = tools;
  const { request } = first;
  const inSession = Boolean(request.sessionScope);
  const sessionId = first.state.agentSessionId; // Messages wait under this id, whatever id the run reports.
  Object.assign(first, { uuid: crypto.randomUUID(), given: true, begun: true, open: true });
  const jobs = [first]; // In the order Claude Code got them.
  let turn = [first]; // The jobs whose message the running turn answers.
  let tasks = new Map(); // What runs in the background: id -> { helper, job }.
  let reported = [], reportedAt = 0; // Jobs whose background work ended, until Claude Code goes on about it.
  let reportsMessages = false, turnsDone = 0;
  // Jobs that share an answer stay together: in the turn, while helpers work, and at the end.
  let holding = []; // Groups of jobs that have an answer, but wait for a helper or a command.
  let probing = null, probes = 0, probeAfter = 0;
  let settling = null; // Groups whose answer is there, for the moment in which their turn may still go on.
  let unsaved = new Set(); // Ended jobs whose state could not be written yet.
  let quietSince = null, lastOutput = Date.now(), fileSize = null, changed = false, foreign = false, interruptedAt = null, looking = null, lookAfter = 0, alone = false;
  let child, poll, deadline, shutdown, finishExit, stopped, bridgeStopped = false, backgroundWait, cutShort = [];
  // Only a run that asks its host keeps its input open, for approvals and for more messages.
  let inputClosed = !request.claudeHost, idleSince = null;
  // What it does, step by step, for the person who watches.
  const watched = live.watch(() => turn.at(-1) || openJobs()[0] || first);
  if (inSession) watched.open(sessionsDirectory(), "claude", sessionId);
  const steps = live.claudeSteps(watched.put, { cwd: request.cwd });
  let limitResetsAt = null, limited = 0, limitText, lastFinished = Date.now();
  let lineBuffer = "";
  const decoder = new StringDecoder("utf8");
  const logs = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const pending = new Map(); // Approvals (`can_use_tool`) waiting for the person: id -> { native, display, requestId, job }.

  const save = (job) => { try { saveState(job.directory, job.state); } catch { /* The next change or its end saves it. */ } };
  const openJobs = () => jobs.filter((job) => job.open);
  const helpersOf = (job) => [...tasks.values()].filter((task) => task.helper && task.job === job).length;
  const commandsOf = (job) => [...tasks.values()].filter((task) => !task.helper && task.job === job).length;
  const waitingMessages = () => (inSession ? inLine("claude", sessionId) : []);
  // Whether this job goes on when something it started ends.
  const waits = (job) => helpersOf(job) > 0 || (Date.now() < (job.answeredAt || 0) + HOLD_MS
    && [...tasks.values()].some((task) => task.job === job && !task.server));
  const due = () => holding.filter((jobs) => !jobs.some(waits));
  // Between two turns: no message is being answered, though a job can still wait. And with none that waits either.
  const between = () => turnsDone > 0 && !turn.length && !settling;
  // Finished jobs with a command that isn't a server: its end is news.
  const unfinished = (sure) => jobs.filter((job) => job.begun && !job.open && !job.dropped
    && [...tasks.values()].some((task) => task.job === job && !task.helper && (sure ? task.server === false : !task.server)));
  // A command that just ended is news Claude Code still has to tell.
  const news = () => reported.length > 0 && Date.now() - reportedAt < REPORT_MS;
  const free = () => between() && !openJobs().length && !news() && !unfinished(true).some((job) => Date.now() < (job.answeredAt || 0) + LONG_MS);
  // When the usage limit is over, if that is known and soon enough to wait for.
  const limitEnds = () => (limitResetsAt > Date.now() - 60000 && limitResetsAt - Date.now() < DAY_MS ? limitResetsAt + 60000 : null);
  const attempt = (work) => { try { work(); } catch { /* A full disk, say. The next look tries again. */ } };
  const show = (step) => attempt(() => watched.put(step));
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
    cutShort = unfinished();
    shutdown = commandsToEnd(child.pid).catch(() => null).then(async (endCommands) => {
      const result = await closeProcessGroup(child);
      await endCommands?.();
      finishExit?.(result);
      return result;
    });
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
    show({ id, state: entry.outcome || "stopped", ended_at: new Date().toISOString() });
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
    const helped = turn.length ? null : openJobs().find(helpersOf);
    if (!turn.length && !helped && (settling || !openJobs().length)) goOn();
    const job = turn[0] || helped || openJobs()[0];
    wake(job);
    const native = { method: "claude/canUseTool", params: { tool_name: ask.tool_name, input: ask.input, description: ask.description, cwd: request.cwd } };
    // Never approve what the chat can't show; the agent hears why.
    const refuse = () => {
      answer(value.request_id, { behavior: "deny", message: NOT_SHOWN });
      attempt(() => steps.denied(ask.tool_use_id));
      addDenied(job, { tool: ask.tool_name, summary: deniedSummary(ask.tool_name, ask.input) });
    };
    let display;
    try {
      if (stopped || pending.size >= 16) throw new Error("No room for another approval.");
      display = normalizeRequest(native);
    } catch { refuse(); save(job); return; }
    try {
      pending.set(display.id, { native, display, requestId: value.request_id, job, step: ask.tool_use_id });
      writePrivate(path.join(job.directory, `${display.id}.request.json`), JSON.stringify({ native, display }));
      persistPending(job);
      show(live.askStep(job, display, ask.tool_use_id));
    } catch { pending.delete(display.id); refuse(); } // Unsaved means nobody can answer it: deny now rather than leave Claude Code waiting.
  }
  function answerHost(id, entry, response) {
    answer(entry.requestId, response.result);
    entry.outcome = response.result?.behavior === "deny" ? "denied" : "done";
    if (response.result?.behavior === "deny") {
      attempt(() => steps.denied(entry.step));
      addDenied(entry.job, { tool: entry.native.params.tool_name, summary: deniedSummary(entry.native.params.tool_name, entry.native.params.input), by: "person" });
    }
    clearHostRequest(id); // Removed from pending first, so a failed save never answers twice.
  }

  // --- How a job begins and ends --------------------------------------------

  // Claude Code took this message.
  function begin(job) {
    show(live.messageStep(job));
    // Word about a helper that ended can still come, after this message: its jobs keep waiting for it.
    const waits = (settling?.held || []).filter((jobs) => jobs.some((item) => reported.includes(item)));
    if (settling) settling.groups = settling.groups.filter((jobs) => !waits.includes(jobs));
    holding.push(...waits);
    endSettled();
    Object.assign(job, { begun: true, open: true });
    // Into a turn that already runs: one answer for both, until that turn shows otherwise.
    turn = turn.filter((item) => item.open);
    const [joined] = turn;
    turn.push(job);
    delivered(job, { status: "running", startedAt: new Date().toISOString(), supervisorPid: process.pid, agentPid: child.pid,
      threadId: first.state.threadId, ...(first.state.permissionMode ? { permissionMode: first.state.permissionMode } : {}),
      ...(joined ? { joinedJobId: joined.id } : {}) });
  }

  // Claude Code goes on without a new message: for the job whose command or
  // helper ended. One that waits for its helper comes before one that is finished.
  function goOn() {
    const about = reported.find((job) => job.open) || reported[0] || null;
    reported = reported.filter((job) => job !== about);
    const settled = settling?.groups || [];
    clearTimeout(settling?.timer);
    settling = null;
    let group = about ? settled.find((jobs) => jobs.includes(about)) : settled[0];
    for (const jobs of settled) if (jobs !== group) end(jobs);
    if (!group && (group = holding.find((jobs) => !about || jobs.includes(about)))) holding = holding.filter((jobs) => jobs !== group);
    const job = about || openJobs()[0] || jobs.filter((item) => item.begun).at(-1);
    turn = group || (job ? [job] : []);
    for (const { state } of turn) delete state.answered;
  }

  // A finished job is working again. Not for every turn: one that only takes
  // note of an ended command says nothing, and the answer before it stands.
  function wake(job) {
    if (job.open || job.dropped) return;
    job.open = true;
    Object.assign(job.state, { status: "running", resumed: (job.state.resumed || 0) + 1 });
    for (const key of ["finishedAt", "error", "errorType", "agentError", "exitCode", "signal", "leftRunning", "joinedJobId"]) delete job.state[key];
    save(job);
    show({ id: `end:${job.id}`, kind: "end", job: job.id, state: "running" });
    if (inSession) currentTurn(job.state);
  }

  function finish(job, status, detail = {}) {
    for (const [id, entry] of [...pending]) if (entry.job === job) forgetRequest(id);
    const left = commandsOf(job);
    Object.assign(job.state, detail, { status, pendingRequests: [], finishedAt: new Date().toISOString() });
    if (left && !stopped) job.state.leftRunning = left; else delete job.state.leftRunning;
    delete job.state.answered;
    job.open = false;
    lastFinished = Date.now();
    attempt(() => watched.ended(job, readOutput(job.directory, "result.txt")));
    if (job === first) clearTimeout(deadline);
    try { saveState(job.directory, job.state); unsaved.delete(job); } catch { unsaved.add(job); }
    show(live.endStep(job));
    // A job that still waits is what the session is doing now.
    const waiting = !stopped && holding.flat().find((item) => item.open);
    if (waiting) currentTurn(waiting.state);
  }

  // These jobs end now, with what they started. The others go on.
  function drop(jobs) {
    holding = holding.filter((group) => group !== jobs);
    for (const [task_id, task] of tasks) {
      if (jobs.includes(task.job)) send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "stop_task", task_id } });
    }
    for (const job of jobs) { job.dropped = true; finish(job, "cancelled"); }
  }

  // Stop for one job. The process goes on when others still need it: Claude Code ends the turn
  // that runs, and the commands of other jobs stay.
  function stopJob(job) {
    const group = [holding, settling?.groups || [], [turn.filter((item) => item.open)]].flat().find((jobs) => jobs.includes(job)) || [];
    const others = [...openJobs(), ...[...tasks.values()].map((task) => task.job)].some((other) => !group.includes(other));
    if (!group.length || !others) { stop("cancelled"); return; }
    if (settling?.groups.includes(group)) return; // It has its answer and ends in this moment.
    if (!holding.includes(group)) {
      interruptedAt = Date.now();
      send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "interrupt" } });
    }
    drop(group);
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
    const { groups, timer } = settling;
    clearTimeout(timer);
    settling = null;
    for (const jobs of groups) end(jobs);
    // Nothing more goes to an account that is at its limit; what waits is kept until it resets.
    // Claude Code may have taken the next message already, but the limit left it unanswered, so it goes in again then.
    if (limited && (waitingMessages().length || jobs.some((job) => job.given && !job.begun))) stop("limited");
  }

  // Answers are there: a turn's, and those of jobs whose helpers have ended
  // meanwhile. They end now, or with the process when nothing keeps that open.
  function settle(group, ready = due()) {
    clearTimeout(settling?.timer);
    const held = [...(settling?.held || []), ...ready];
    const groups = [...new Set([...(settling?.groups || []), ...(group.length ? [group] : []), ...held])];
    settling = null;
    if (!groups.length) return;
    holding = holding.filter((jobs) => !groups.includes(jobs));
    const ending = new Set(groups.flat());
    const busy = tasks.size || openJobs().some((job) => !ending.has(job)) || jobs.some((job) => job.given && !job.begun)
      || waitingMessages().length;
    if (!busy) closeInput();
    // Nothing came of what ended meanwhile: Claude Code took note of it in the turn that ran.
    const over = () => attempt(() => { reported = []; endSettled(); });
    settling = { groups, held, timer: setTimeout(over, busy ? (reported.length ? SETTLE_MS : 0) : EXIT_MS) };
    if (limited) endSettled(); // Before Claude Code spends the next message on the same limit.
  }

  function endTurn(value) {
    const members = turn.length ? turn : openJobs().slice(0, 1);
    attempt(() => steps.over());
    turn = [];
    turnsDone++;
    interruptedAt = null;
    const text = typeof value.result === "string" ? value.result.trim() : "";
    const succeeded = value.subtype === "success" && value.is_error === false;
    const denials = Array.isArray(value.permission_denials) ? value.permission_denials : [];
    for (const job of members) {
      if (job.dropped || (!job.open && succeeded && !text)) continue;
      wake(job);
      const { state } = job;
      if (typeof value.session_id === "string") state.threadId = value.session_id;
      state.permissionDenials = Math.max(state.permissionDenials || 0, denials.length);
      // Named by the agent's own description, never the raw command or path: receipts can reach a group chat.
      for (const denial of denials) {
        addDenied(job, { tool: denial?.tool_name, summary: deniedSummary(denial?.tool_name, denial?.tool_input) });
        attempt(() => steps.denied(denial?.tool_use_id));
      }
      if (succeeded && text) {
        Object.assign(job, { answered: true, answeredAt: Date.now(), failed: false });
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
      if (typeof state.agentError === "string" && LIMIT.test(state.agentError)) {
        limited = Date.now();
        limitText = state.agentError;
        // It had waited in line, and Claude Code did nothing with it: it waits on.
        if (state.deliveredAt && !job.worked && limitEnds()) Object.assign(job, { begun: false, open: false, again: true });
      }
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
    const group = members.filter((job) => job.open);
    if (!group.length && jobs.some((job) => job.again)) { stop("limited"); return; }
    [probes, probeAfter] = [0, 0];
    if (!group.some(waits)) { settle(group); return; }
    holding.push(group);
    // The answer is there, though something it started still runs.
    for (const job of group) if (job.answered) job.state.answered = true;
    group.forEach(save);
    settle([]);
  }

  // What they wait for may be a server, which never ends.
  async function lookForServers() {
    const commands = [...tasks.values()].filter((task) => !task.helper);
    const found = await servers(child.pid, commands.length);
    if (stopped || !between()) return;
    if (found) commands.forEach((task, index) => { task.server = found[index]; });
    for (const job of holding.flat()) {
      if (!waits(job) || helpersOf(job) || job.state.activity?.text === BACKGROUND_WAIT) continue;
      job.state.activity = { text: BACKGROUND_WAIT, at: new Date().toISOString() };
      save(job);
    }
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
    for (const [id, { job }] of tasks) if (!now.has(id) && job && !job.dropped && !reported.includes(job)) { reported.push(job); reportedAt = Date.now(); }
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
    attempt(() => steps.event(value));
    if (value.type === "stream_event") return;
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
        && (value.message?.content || []).some((part) => part?.type === "tool_use" || (part?.type === "text" && part.text?.trim()))) {
      for (const job of turn) { job.worked = true; wake(job); }
    }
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

  // Has somebody else worked in this session since our last turn, or is doing so
  // now? Then this process no longer knows the whole conversation, and two would
  // write it. Asked for a message that comes between turns; it goes in after that.
  let sessionFile = null;
  const sizeNow = () => {
    sessionFile ||= findSessionFile(sessionId, request.cwd);
    try { return sessionFile && fs.statSync(sessionFile).size; } catch { return null; }
  };
  async function look() {
    const other = await othersInSession(sessionId, request.executable, child.pid);
    if (stopped || !between()) return;
    if (other === "busy") { foreign = true; waitElsewhere("claude", sessionId); return; }
    const written = fileSize !== null && Date.now() - lastOutput > WRITES_MS && sizeNow() !== fileSize;
    // Not while a job still waits for its command: that would end with the process.
    if (other || foreign || written) { foreign = true; if (free()) stop("left"); return; }
    alone = true;
    feed();
  }

  function feed() {
    const entries = waitingMessages().filter(({ jobId }) => !jobs.some((job) => job.id === jobId));
    if (!entries.length) return;
    if (inputClosed || limited) {
      // It has answered and only a command it left running holds it: that ends for a message that waits.
      const since = Math.max(lastFinished, Date.parse(loadJob(entries[0].jobId)?.state.createdAt) || 0);
      if (free() && Date.now() - since > LEAVE_MS) stop("left");
      return;
    }
    if (between() && !alone) {
      if (!looking && Date.now() >= lookAfter) looking = look().catch(() => {}).finally(() => { looking = null; lookAfter = Date.now() + LOOK_MS; });
      return;
    }
    alone = false;
    for (const { jobId } of entries) {
      const job = loadJob(jobId);
      if (!job?.state.waiting) continue;
      if (Date.parse(job.state.waiting.until || 0) > Date.now()) return;
      // Other access than this process has: that message gets a process of its own.
      if (job.request.sandbox !== request.sandbox || job.request.claudeHost !== true) {
        if (free()) closeInput();
        return;
      }
      // An older Claude Code doesn't say when it takes a message: one at a time, between turns.
      if (!reportsMessages && !between()) return;
      if (!queue.lock(path.join(job.directory, "supervisor.lock"))) return;
      Object.assign(job, { uuid: crypto.randomUUID(), given: true, begun: false, open: false });
      jobs.push(job);
      send({ ...agentImages.claudeUserMessage(job.request.prompt, job.request.images), uuid: job.uuid });
      if (!reportsMessages) { begin(job); return; }
    }
  }

  function tick() {
    if (stopped) return;
    if (inSession && queue.endAsked(sessionsDirectory(), "claude", sessionId)) { stop("cancelled"); cutShort = []; return; }
    if (interruptedAt && Date.now() - interruptedAt > INTERRUPT_MS) { stop("cancelled"); return; }
    for (const job of openJobs().filter(stopAsked)) {
      if (job.open) stopJob(job);
      if (stopped) return;
    }
    for (const job of [...unsaved]) if (!job.open) { saveState(job.directory, job.state); unsaved.delete(job); }
    for (const [id, entry] of [...pending]) {
      const file = path.join(entry.job.directory, `${id}.response.json`);
      if (!fs.existsSync(file)) continue;
      let response;
      try { response = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (response.cancel) { stopJob(entry.job); return; }
      try { answerHost(id, entry, response); } catch { /* State is saved again on the next change or at the end. */ }
    }
    if (!inSession) return;
    // Taken back before Claude Code took it: only this message goes.
    for (const job of jobs) {
      if (job.begun || job.takenBack || !cancelAsked(job)) continue;
      job.takenBack = true;
      send({ type: "control_request", request_id: crypto.randomUUID(), request: { subtype: "cancel_async_message", message_uuid: job.uuid } });
    }
    // Between turns this process writes to the session's file only in the moment it says something.
    // What changes while it is silent, seen twice, is somebody else's work: it no longer knows all of it.
    const silent = Date.now() - lastOutput >= WRITES_MS;
    if (between() && !silent) fileSize = sizeNow();
    const now = between() && silent && fileSize !== null && sizeNow() !== fileSize;
    if (now && changed) foreign = true;
    changed = now;
    feed();
    if (!probing && Date.now() >= probeAfter && between() && (holding.flat().some((job) => !helpersOf(job) && commandsOf(job))
      || [...tasks.values()].some((task) => !task.helper && task.server === undefined))) {
      probeAfter = Date.now() + nextLook(probes++);
      probing = lookForServers().catch(() => {}).finally(() => { probing = null; });
    }
    // It is a server, or it takes too long. Or it has ended, and Claude Code has nothing to say about that.
    const ready = between() ? due() : [], still = ready.filter((jobs) => jobs.some(commandsOf));
    if (still.length) settle([], still);
    if (!ready.length || still.length) quietSince = null;
    else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince > REPORT_MS) settle([]);
    // Nothing left to do or to wait for: the process may go.
    const idle = free() && !tasks.size && !jobs.some((job) => !job.begun) && !waitingMessages().length;
    if (!idle) idleSince = null;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince > IDLE_MS) closeInput();
  }

  // --- The process ------------------------------------------------------------

  const onSignal = () => {
    if (stopped) return;
    bridgeStopped = true;
    const answered = new Set((settling?.groups || []).flat());
    for (const job of openJobs()) if (!answered.has(job)) Object.assign(job.state, BRIDGE_STOPPED);
    attempt(endSettled);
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
    for (const job of [...jobs].reverse()) {
      if (job.begun) continue;
      if (job.again) waitAgain(job, "usage_limit");
      if (cancelAsked(job)) withdraw(job, "cancelled");
      queue.unlock(path.join(job.directory, "supervisor.lock"));
    }
    if (stopped === "limited") holdUntil("claude", sessionId, limitEnds(), limited);
  };
  const outcome = (exitUnconfirmed = false) => ({ ended: !bridgeStopped && !exitUnconfirmed });

  try {
    Object.assign(first.state, { supervisorPid: process.pid, status: "running", startedAt: new Date().toISOString() });
    saveState(first.directory, first.state);
    if (fs.existsSync(path.join(first.directory, "cancel"))) { finish(first, "cancelled"); return outcome(); }
    // Before anybody can see that it runs: whoever ends this process then never leaves the agent behind.
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    child = spawnOwned(request.executable, argumentsFor("claude", request),
      { cwd: request.cwd, env: agentEnvironment(), detached: true, cleanupReceipt: true, stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) { first.state.agentPid = child.pid; saveState(first.directory, first.state); }
    child.stdin.on("error", () => {}); // Early CLI exits can close stdin before the prompt is consumed.
    show(live.messageStep(first));
    // The person's images go in the same first message as their task.
    const message = JSON.stringify({ ...agentImages.claudeUserMessage(request.prompt, request.images), uuid: first.uuid }) + "\n";
    if (request.claudeHost) child.stdin.write(message); // Stays open for approvals and further messages.
    else if (request.images?.length) child.stdin.end(message); // --input-format stream-json (argumentsFor)
    else child.stdin.end(request.prompt);
    child.stdout.on("data", (chunk) => {
      lastOutput = Date.now();
      lineBuffer += decoder.write(chunk);
      let newline, log = "";
      while ((newline = lineBuffer.indexOf("\n")) !== -1) {
        const text = lineBuffer.slice(0, newline);
        lineBuffer = lineBuffer.slice(newline + 1);
        // Each word on its way would push everything else out of the log.
        if (!text.startsWith('{"type":"stream_event"')) log += `${text}\n`;
        line(text);
      }
      if (log) capture("stdout", Buffer.from(log));
      if (lineBuffer.length > 1024 * 1024) lineBuffer = "";
    });
    child.stderr.on("data", (chunk) => capture("stderr", chunk));
    poll = setInterval(() => attempt(tick), POLL_MS);
    if (request.timeout) deadline = setTimeout(() => stop("timed_out"), request.timeout * 1000);
    const exit = await new Promise((resolve, reject) => {
      finishExit = resolve;
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ exitCode: code, signal }));
    });
    const cleanup = shutdown ? await shutdown : null;
    lineBuffer += decoder.end();
    if (lineBuffer) { capture("stdout", Buffer.from(lineBuffer)); line(lineBuffer); }
    quiet();
    tasks = new Map();
    const groups = [...(settling?.groups || [turn.filter((job) => job.open)]), ...holding];
    clearTimeout(settling?.timer);
    settling = null;
    const left = openJobs(), grouped = new Set(groups.flat());
    if (cleanup?.processExited === false) {
      for (const job of left) {
        finish(job, "failed", { errorType: "process_exit_unconfirmed",
          error: "The local agent was asked to stop, but its exit could not be confirmed. Check this computer before starting another task." });
      }
    } else if (stopped && !["left", "limited"].includes(stopped)) {
      for (const job of left) finish(job, stopped, exit);
    } else if (stopped === "limited") {
      // They waited for something to go on with, and the limit is in the way of that too.
      for (const job of left) { Object.assign(job, { failed: true }); Object.assign(job.state, { agentError: limitText, errorType: "agent_error" }); end([job], exit); }
    } else for (const group of [...groups, ...left.filter((job) => !grouped.has(job)).map((job) => [job])]) end(group.filter((job) => job.open), exit);
    for (const job of jobs) {
      const cut = cutShort.includes(job) && !job.open && job.state.status === "completed";
      if (!cut && !job.state.leftRunning) continue;
      delete job.state.leftRunning;
      // Its answer stands, but who waits for the command's end hears that it won't come.
      if (cut) Object.assign(job.state, { status: "failed", resumed: (job.state.resumed || 0) + 1, finishedAt: new Date().toISOString(), errorType: "command_ended",
        error: `A command it had left running was ended before it finished, because ${bridgeStopped ? "shapesSI Bridge stopped on this computer"
          : stopped === "limited" ? "the Claude Code account on this computer hit its usage limit"
          : stopped === "left" ? "another message needed its session" : "its session ended"}. Ask again if you still need its result.` });
      save(job);
    }
    giveBack();
    attempt(() => { steps.over({ everything: true }); watched.close(); });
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
    attempt(() => { steps.over({ everything: true }); watched.close(); });
    return outcome();
  }
}

module.exports = { runClaude };
