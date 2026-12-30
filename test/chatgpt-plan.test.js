"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const os=require("node:os"),fs=require("node:fs"),path=require("node:path");
const {fixture}=require("./chatgpt-fixture.cjs");
function setup(t,options) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"bridge-plan-"));
  const f=fixture(dir,"local",options);
  t.after(()=>{ f.client.close();fs.rmSync(dir,{force:true,recursive:true}); });
  return {...f,dir};
}
async function login(f,key,mode) {
  await f.client.begin(key);
  const result=await fetch(f.callback(mode));await result.text();return result.status;
}
test("loopback bind, host reuse, saved account, profile isolation, revoke",async t=>{
  const f=setup(t);
  assert.equal(await login(f),200);
  assert.equal(f.login().get("client_id"),"dynamic_agent_client");
  const host=f.login().get("ext_agent_host_id");
  const account=f.client.status().accounts[0];
  assert.ok(f.client.status().enabled);
  assert.equal(await login(f,account.id),200);
  assert.equal(f.login().get("ext_agent_host_id"),host);
  assert.ok(!f.login().has("id_token_hint"));assert.ok(!f.login().has("agent_name_hint"));
  assert.equal(await login(f,account.id,"mismatch"),400);
  f.state.sub="another";assert.equal(await login(f,account.id),400);
  assert.equal(f.client.status().accounts.length,1);
  assert.equal(await login(f),200);assert.equal(f.client.status().accounts.length,2);
  for(const name of fs.readdirSync(f.dir)) if(process.platform!=="win32")assert.equal(fs.statSync(path.join(f.dir,name)).mode & 0o077,0);
  assert.equal((await f.client.disconnect(f.client.status().accounts[1].id)).revoked,true);
  assert.equal(f.client.status().enabled,false);
  f.client.close();
  const other=fixture(f.dir,"different");
  assert.equal(other.client.status().accounts.length,0);other.client.close();
});
test("invalid state, denial, invalid identity and identity-only permission",async t=>{
  const f=setup(t);await f.client.begin();
  assert.equal((await fetch(f.callback("invalid"))).status,400);
  assert.equal(f.client.status().state,"waiting");
  assert.equal((await fetch(f.callback("deny"))).status,400);
  assert.equal(f.client.status().state,"cancelled");
  f.state.badNonce=true;assert.equal(await login(f),400);
  f.state.badNonce=false;f.state.scope="openid profile email";assert.equal(await login(f),200);
  assert.equal(f.client.status().state,"identity_only");
  assert.equal(await f.client.reply(f.turn(),()=>true,()=>{}),"reconnect");
  assert.equal(f.state.count,0);
});
test("stream completion, single-flight refresh, durable duplicate suppression",async t=>{
 const f=setup(t,{expired:true});await login(f);
 await Promise.all([f.client.models(),f.client.models()]);assert.equal(f.state.refreshes,1);
 const turn=f.turn();let text="";
 assert.equal(await f.client.reply(turn,()=>true,d=>{text+=d;}),"completed");
 assert.ok(text.includes("lasagna"));await assert.rejects(f.client.reply(turn,()=>true,()=>{}),/duplicate/);
 assert.equal(f.state.count,1);
});
test("owner and private scope only, stop on lost permission",async t=>{
 const f=setup(t);await login(f);
 for(const change of [{visibility:"group"},{actor:"other"},{device:"other"},{foreground:false},{trigger:"schedule"}])
   await assert.rejects(f.client.reply({...f.turn(),...change},()=>true,()=>{}),/forbidden/);
 let tick=0;assert.equal(await f.client.reply(f.turn(),()=>++tick===1,()=>{}),"cancelled");assert.equal(f.state.count,0);
 f.state.active=false;assert.throws(()=>f.client.status(),/account/);
});
test("missing completion, provider limits and outages never retry",async t=>{
 const f=setup(t);await login(f);
 for(const [mode,result] of [["limit","limit"],["partial","interrupted"],["failure","interrupted"]]){
   f.state[mode]=true;assert.equal(await f.client.reply(f.turn(),()=>true,()=>{}),result);f.state[mode]=false;
 }
 assert.equal(f.state.count,3);
});
test("cancel a pending login and generation, clear locally on failed revoke",async t=>{
 const f=setup(t,{slow:true,revokeFail:true});await f.client.begin();f.client.cancelLogin();assert.equal(f.client.status().state,"cancelled");
 await login(f);
 const turn=f.turn();const reply=f.client.reply(turn,()=>true,()=>assert.fail("late text"));
 setTimeout(()=>f.client.cancel(turn.id),20);
 assert.equal(await reply,"cancelled");
 assert.equal((await f.client.disconnect(f.client.status().accounts[0].id)).revoked,false);assert.equal(f.client.status().enabled,false);
});
