"use strict";

// Messages to a Codex thread that is working: steered into the running turn
// where this Codex can, otherwise the next turn.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCOPE = "b".repeat(64);
const THREAD = "019f1234-abcd-7123-8123-0123456789ab";
const TERMINAL = new Set(["completed", "failed", "cancelled", "timed_out"]);

// A fake Codex app-server whose turns last until the `go` file exists.
function fixture(t, steer) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shapes-codex-messages-")));
  const executable = path.join(dir, "codex"), go = path.join(dir, "go"), log = path.join(dir, "log.jsonl");
  fs.writeFileSync(executable, `#!${process.execPath}
const fs=require('node:fs'),a=process.argv;
if(a.includes('--version')){console.log('codex-cli 0.180.0');process.exit(0);}
if(a.includes('--help')){console.log('--json --sandbox --ephemeral --listen');process.exit(0);}
if(a.includes('login')){console.log('Logged in using ChatGPT');process.exit(0);}
const send=v=>process.stdout.write(JSON.stringify(v)+'\\n'),log=v=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(v)+'\\n');
const threadId=${JSON.stringify(THREAD)},text=p=>p.input.map(i=>i.text||i.path).join('');
let texts=[],turnId;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const v=JSON.parse(line);
 if(v.method==='initialize')send({id:v.id,result:{}});
 if(['config/read','model/list','thread/name/set'].includes(v.method))send({id:v.id,error:{code:-32601,message:'method not found'}});
 if(v.method==='thread/start'||v.method==='thread/resume'){log({[v.method]:true});send({id:v.id,result:{thread:{id:threadId},approvalPolicy:'never'}});}
 if(v.method==='turn/start'){turnId='turn-'+process.pid;texts=[text(v.params)];log({turn:texts[0]});
  send({id:v.id,result:{turn:{id:turnId,status:'inProgress'}}});send({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}});
  const wait=setInterval(()=>{if(!fs.existsSync(${JSON.stringify(go)}))return;clearInterval(wait);
   send({method:'item/completed',params:{threadId,turnId,item:{id:'a',type:'agentMessage',text:'answer to '+texts.join(' + '),phase:'final_answer'}}});
   send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',error:null}}});},30);}
 if(v.method==='turn/steer'){log({steer:text(v.params),into:v.params.expectedTurnId===turnId});
  if(${steer}){texts.push(text(v.params));send({id:v.id,result:{turnId}});}
  else send({id:v.id,error:{code:-32600,message:'Invalid request: unknown variant \`turn/steer\`'}});}
}).on('close',()=>process.exit(0));
`, { mode: 0o700 });
  const env = { SHAPES_CODEX_JOB_DIR: path.join(dir, "jobs"), SHAPES_CODEX_BINARY: executable };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    fs.writeFileSync(go, "");
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const codex = require("../src/codex");
  const reaches = async (id, done) => {
    let status;
    for (let i = 0; i < 320; i++) { status = codex.publicStatus(id); if (done(status)) return status; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error(`The job did not get there: ${JSON.stringify(status)}`);
  };
  return { codex, reaches, finished: (id) => reaches(id, (status) => TERMINAL.has(status.state)), finishTurns: () => fs.writeFileSync(go, ""),
    log: () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    start: () => codex.startJob({ prompt: "build", cwd: dir, agent: "codex", sandbox: "workspace-write", sessionScope: SCOPE }),
    send: (prompt) => codex.sendTurn({ agentSessionId: THREAD, sessionScope: SCOPE, prompt }) };
}

test("Codex takes messages into its running turn, in order", async (t) => {
  const f = fixture(t, true);
  const first = await f.start();
  await f.reaches(first.job_id, (status) => status.agent_session_id);
  const sent = await Promise.all([f.send("one"), f.send("two")]);
  assert.deepEqual(sent.map((message) => [message.delivery, message.joined_job_id]), [["delivered", first.job_id], ["delivered", first.job_id]]);
  f.finishTurns();
  for (const { job_id: id } of [first, ...sent]) {
    const end = await f.finished(id);
    assert.deepEqual([end.state, end.final], ["completed", "answer to build + one + two"]);
  }
  assert.deepEqual(f.log(), [{ "thread/start": true }, { turn: "build" }, { steer: "one", into: true }, { steer: "two", into: true }]);
});

test("a Codex that can't be steered answers a waiting message in the next turn of the same thread", async (t) => {
  const f = fixture(t, false);
  const first = await f.start();
  await f.reaches(first.job_id, (status) => status.agent_session_id);
  const second = await f.send("one");
  assert.deepEqual([second.delivery, second.behind_job_id], ["waiting", first.job_id]);
  f.finishTurns();
  assert.equal((await f.finished(first.job_id)).final, "answer to build");
  const end = await f.finished(second.job_id);
  assert.deepEqual([end.state, end.final, end.delivery, end.joined_job_id], ["completed", "answer to one", "delivered", undefined]);
  assert.deepEqual(f.log(), [{ "thread/start": true }, { turn: "build" }, { steer: "one", into: true }, { "thread/resume": true }, { turn: "one" }]);
});

test("who watches a Codex thread sees its messages, its answer and its end, each with its own job", async (t) => {
  const f = fixture(t, true);
  const first = await f.start();
  await f.reaches(first.job_id, (status) => status.state === "running" && status.agent_session_id);
  const second = await f.send("and the footer");
  await f.reaches(second.job_id, (status) => status.joined_job_id === first.job_id);
  f.finishTurns();
  await f.finished(first.job_id); await f.finished(second.job_id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const page = f.codex.liveSteps({ jobId: first.job_id });
  assert.deepEqual([page.agent, page.state], ["codex", "idle"]);
  assert.deepEqual(page.steps.map(({ kind, job, text, state }) => [kind, job, text, state]), [
    ["message", first.job_id, "build", "done"], ["message", second.job_id, "and the footer", "done"],
    ["text", second.job_id, "answer to build + and the footer", "done"], ["end", first.job_id, undefined, "done"], ["end", second.job_id, undefined, "done"]]);
  assert.deepEqual(f.codex.jobStory(second.job_id), { said: [], steps: [], step_count: 0 });
});

test("Stop ends a Codex turn with the messages it took on", async (t) => {
  const f = fixture(t, true);
  const first = await f.start();
  await f.reaches(first.job_id, (status) => status.agent_session_id);
  const second = await f.send("one");
  f.codex.stopSession({ agentSessionId: THREAD, sessionScope: SCOPE });
  assert.deepEqual([(await f.finished(first.job_id)).state, (await f.finished(second.job_id)).state], ["cancelled", "cancelled"]);
});
