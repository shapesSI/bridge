"use strict";

// A session of a fake Claude Code for tests about messages to it.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TERMINAL = new Set(["completed", "failed", "cancelled", "timed_out"]);
const SCOPE = "a".repeat(64);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fake Claude Code in stream-json mode, with the parts of the real CLI that
// matter here: it queues messages itself, takes them at its next step or as the
// next turn and says so by their id, reports background work, and goes on by
// itself when that ends. What a message makes it do is written in the message:
// `work:MS` (a turn that long), `command:MS` / `helper:MS` (background work that
// long), `shell:MS` (such a command that runs in a real shell), `quiet` (it has nothing to say when that ends), `ask` (an approval),
// `limit` (the account's usage limit), `forever` (a server that stays on).
// FAKE_LIMITED: while this file exists, the account is at its limit whatever the message says.
// FAKE_SLOW_EXIT: it doesn't react when it is asked to end.
// FAKE_NOTES_INSIDE: it takes note of ended work in the turn that runs.
const FAKE = `
const fs=require('node:fs');const a=process.argv.slice(2);const env=process.env;
if(a.includes('--version')){console.log('2.1.331 (Claude Code)');process.exit(0);}
if(a[0]==='auth'){console.log(JSON.stringify({loggedIn:true}));process.exit(0);}
if(a[0]==='agents'){console.log(fs.existsSync(env.FAKE_ACTIVE)?fs.readFileSync(env.FAKE_ACTIVE,'utf8'):'[]');process.exit(0);}
if(a.includes('--help')){console.log(['Options:','  -p, --print                           Print','  --output-format <format>              Output','  --verbose                             Verbose',
  '  --permission-mode <mode>              Mode','                                        (choices: "acceptEdits", "auto", "manual", "plan")',
  '  --permission-prompts <target>         Who answers: "host" (the SDK host or','                                        --permission-prompt-tool) or "none"',
  '  --teammate-mode <mode>                (choices: "auto", "tmux")','  --tools <tools...>                    Tools','  --strict-mcp-config                   Strict',
  '  --mcp-config <configs...>             MCP','  --disallowedTools <tools...>          Deny','  --session-id <uuid>                   Session',
  '  -r, --resume [value]                  Resume','  -n, --name <name>                     Name','  --append-system-prompt <prompt>       Add'].join('\\n'));process.exit(0);}
const log=x=>fs.appendFileSync(env.FAKE_LOG,JSON.stringify(x)+'\\n');
const id=a.includes('--resume')&&!a.includes('--fork-session')?a[a.indexOf('--resume')+1]:a[a.indexOf('--session-id')+1];
log({start:process.pid,args:a,id});
const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const say=text=>out({type:'assistant',message:{content:[{type:'text',text}]}});
const old=Boolean(env.FAKE_OLD);
const state=(m,value)=>{if(!old&&m.uuid)out({type:'command_lifecycle',command_uuid:m.uuid,state:value});};
const queue=[],notes=[],tasks=new Map();let busy=false,ended=false,interrupted=false,answered,n=0;
const list=()=>out({type:'system',subtype:'background_tasks_changed',tasks:[...tasks].map(([task_id,task_type])=>({task_id,task_type,description:'x'}))});
const result=(text,more)=>out({type:'result',subtype:'success',is_error:false,result:text,session_id:id,...more});
function background(kind,ms,quiet){const task='t'+(++n);tasks.set(task,kind);list();
  if(ms!==null)setTimeout(async()=>{tasks.delete(task);list();await sleep(Number(process.env.FAKE_NEWS_MS)||0);notes.push(quiet?'':(kind==='local_agent'?'helper report':'command ended'));next();},ms);}
function take(m,texts){state(m,'started');log({took:m.text,pid:process.pid});texts.push(m.text);}
async function turn(first){
  const texts=[];if(typeof first!=='string')take(first,texts);
  out({type:'system',subtype:'init',session_id:id,permissionMode:'auto'});
  if(typeof first==='string'){if(first){say(first);await sleep(30);}result(first);return;}
  const text=first.text;
  const c=/command:(\\d+)/.exec(text),h=/helper:(\\d+)/.exec(text),w=/work:(\\d+)/.exec(text);
  if(c)background('local_bash',Number(c[1]),text.includes('quiet'));
  const s=/shell:(\\d+)/.exec(text);
  if(s){const shell=require('node:child_process').spawn('/bin/sh',['-c','sleep '+Number(s[1])/1000+'; true'],{detached:true,stdio:'ignore'});log({server:shell.pid});background('local_bash',Number(s[1]));}
  if(h)background('local_agent',Number(h[1]),false);
  if(text.includes('forever')){const server=require('node:child_process').spawn('/bin/sh',['-c',JSON.stringify(process.execPath)+' -e "require(\\'net\\').createServer().listen(0,\\'127.0.0.1\\')"; true'],{detached:true,stdio:'ignore'});
    log({server:server.pid});process.on('exit',()=>{try{process.kill(-server.pid,'SIGKILL');}catch{}});background('local_bash',null);await sleep(300);}
  if(text.includes('ask')){const request_id='req-'+(++n);
    out({type:'control_request',request_id,request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'git push',description:'Push '+text},description:'git push'}});
    await new Promise(r=>{answered=r;});}
  if(text.includes('limit')||fs.existsSync(env.FAKE_LIMITED||'')){out({type:'rate_limit_event',rate_limit_info:{status:'rejected',...(env.FAKE_RESET?{resetsAt:Number(env.FAKE_RESET)}:{})}});
    result("You've hit your weekly limit · resets 5am",{is_error:true});return;}
  for(let left=w?Number(w[1]):0;left>0&&!interrupted;left-=100){await sleep(100);
    out({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',input:{command:'x',description:'Step of '+text}}]}});
    if(env.FAKE_NOTES_INSIDE)notes.length=0;
    if(!old)while(queue.length)take(queue.shift(),texts);}
  if(interrupted){interrupted=false;out({type:'result',subtype:'error_during_execution',is_error:true,errors:['aborted'],session_id:id});return;}
  const answer='answer to '+texts.join(' + ');say(answer);await sleep(20);result(answer);
}
async function next(){if(busy)return;busy=true;
  while(queue.length||notes.length)await turn(queue.length?queue.shift():notes.shift());
  busy=false;if(ended&&!tasks.size)process.exit(0);}
const host=a.includes('--permission-prompt-tool');let plain='';
process.on('SIGTERM',()=>{if(!env.FAKE_SLOW_EXIT)process.exit(143);});
if(host)require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
  if(m.type==='user'){const message={uuid:m.uuid,text:[].concat(m.message.content).map(p=>p.text??p).join('')};queue.push(message);state(message,'queued');next();}
  if(m.type==='control_response'){answered?.();}
  if(m.type==='control_request'&&m.request.subtype==='stop_task'){tasks.delete(m.request.task_id);list();notes.push('');next();}
  if(m.type==='control_request'&&m.request.subtype==='interrupt'&&!env.FAKE_OLD){interrupted=busy;log({interrupted:busy});answered?.();
    out({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{still_queued:queue.map(q=>q.uuid)}}});}
  if(m.type==='control_request'&&m.request.subtype==='cancel_async_message'){const i=queue.findIndex(q=>q.uuid===m.request.message_uuid);
    if(i>=0)state(queue.splice(i,1)[0],'cancelled');out({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{cancelled:i>=0}}});}
}).on('close',()=>{ended=true;if(!busy&&!tasks.size)process.exit(0);});
else process.stdin.on('data',b=>plain+=b).on('end',()=>{ended=true;queue.push({text:plain});next();});
`;

function fixture(t, more = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shapes-session-messages-")));
  const work = path.join(dir, "work");
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(dir, "claude"));
  const executable = path.join(dir, "fake-claude");
  fs.writeFileSync(executable, `#!${process.execPath}\n${FAKE}`, { mode: 0o700 });
  const env = { SHAPES_CLAUDE_BINARY: executable, SHAPES_CODEX_JOB_DIR: path.join(dir, "jobs"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
    FAKE_LOG: path.join(dir, "log.jsonl"), FAKE_ACTIVE: path.join(dir, "active.json"), SHAPES_SESSION_LEAVE_MS: "300", ...more };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const codex = require("../../src/codex");
  const log = () => (fs.existsSync(env.FAKE_LOG) ? fs.readFileSync(env.FAKE_LOG, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  t.after(async () => {
    for (const { start, server } of log()) for (const pid of [start, server]) if (pid) try { process.kill(-pid, "SIGKILL"); } catch {}
    await sleep(100);
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const start = (prompt, options = {}) => codex.startJob({ prompt, cwd: work, agent: "claude", sandbox: "workspace-write", sessionScope: SCOPE, ...options });
  const send = (id, prompt, options = {}) => codex.sendTurn({ agentSessionId: id, sessionScope: SCOPE, prompt, ...options });
  return { dir, env, codex, start, send, log, processes: () => log().filter((line) => line.start), taken: () => log().filter((line) => line.took).map((line) => line.took) };
}

async function until(read, done, what = "Condition not reached") {
  let value;
  for (let i = 0; i < 320; i++) { value = read(); if (done(value)) return value; await sleep(25); }
  throw new Error(`${what}: ${JSON.stringify(value)}`);
}
const reaches = (f, id, done) => until(() => f.codex.publicStatus(id), done, "The job did not get there");
const finished = (f, id) => reaches(f, id, (status) => TERMINAL.has(status.state));
const working = (f, id) => reaches(f, id, (status) => status.activity);

module.exports = { fixture, reaches, finished, working, until, sleep, SCOPE };
