"use strict";
// Signed test issuer. All provider I/O is handled in memory, including streaming.
const crypto = require("node:crypto");
const { createPlanClient } = require("../src/chatgpt-plan");
const {publicKey, privateKey} = crypto.generateKeyPairSync("rsa", {modulusLength: 2048});
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const direct = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const nonce = () => crypto.randomBytes(20).toString("base64url");
function fixture(directory, owner, overrides = {}) {
  const device = overrides.device || "fixture-computer", state = {active:true, scope:direct, sub:"tester", count:0, refreshes:0,
    expired:false, limit:false, badNonce:false, badSubject:false, ...overrides};
  let login, code;
  const request = async (url, init) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === "/.well-known/jwks.json") return Response.json({keys:[{...publicKey.export({format:"jwk"}), kid:"one"}]});
    if (endpoint.pathname === "/.well-known/openid-configuration") return Response.json({revocation_endpoint:"https://auth.openai.com/revoke"});
    if (endpoint.pathname === "/revoke") return new Response(null, {status:state.revokeFail ? 502 : 200});
    if (endpoint.pathname === "/api/accounts/oauth/token") {
      const form = init.body;
      const renewal = form.get("grant_type") === "refresh_token";
      if (renewal) state.refreshes++;
      if (form.get("client_id") === "dynamic_agent_client" || (!renewal && (!code || form.get("code") !== code ||
        form.get("redirect_uri") !== login.get("redirect_uri") ||
        crypto.createHash("sha256").update(form.get("code_verifier")).digest("base64url") !== login.get("code_challenge"))))
        return Response.json({error:"invalid_grant"},{status:400});
      code = null;
      const now = Math.floor(Date.now()/1000);
      const claims = { nonce: state.badNonce ? nonce() : login.get("nonce"), email:"alex@example.invalid", email_verified:true,
        sub:state.sub, iat:now, exp:now+1000, iss:"https://auth.openai.com", aud:form.get("client_id") };
      const parts = encode({alg:"RS256",kid:"one"})+"."+encode(claims);
      const signature = crypto.sign("RSA-SHA256",Buffer.from(parts),privateKey).toString("base64url");
      return Response.json({scope:state.scope, id_token:parts+"."+signature, access_token:nonce(),refresh_token:nonce(),
        expires_in:state.expired && !renewal ? 2 : 3600});
    }
    if (!init.headers?.Authorization) throw Error("missing_authorization");
    if (url === "https://api.openai.com/v1/models") return Response.json({models:[{visibility:"list",slug:"sample-text",display_name:"Sample GPT"},{visibility:"hidden",slug:"hidden"}]});
    if (url !== "https://api.openai.com/v1/responses") throw Error("unexpected_provider_request");
    state.count++;
    const input = JSON.parse(init.body);
    if (input.stream !== true || input.store !== false || input.model !== "sample-text" || !input.input.length || input.input.at(-1)?.role !== "user") throw Error("unexpected_input");
    if (state.limit) return Response.json({error:{code:"usage_limit_reached"}},{status:429});
    if (state.failure) return new Response("unavailable",{status:503});
    if (state.slow) await new Promise(resolve => {
      const timer=setTimeout(resolve,900);init.signal.addEventListener("abort",()=>{clearTimeout(timer);resolve()},{once:true});
    });
    const events = [{type:"response.output_text.delta",delta:"Make a spinach and ricotta lasagna tonight. "},
      {type:"response.output_text.delta",delta:"Bake it tomorrow and toss a lemony salad just before everyone arrives. One dish works for all six."}];
    if (!state.partial) events.push({type:"response.completed", response:{status:"completed"}});
    const sse = events.map(e => "data: "+JSON.stringify(e)+"\r\n\r\n").join("");
    return new Response(new ReadableStream({start(c){
      for(let i=0;i<sse.length;i+=19)c.enqueue(Buffer.from(sse.slice(i,i+19)));
      c.close();
    }}));
  };
  const client = createPlanClient({directory, owner, device,
    current:(who,where) => state.active && owner===who && device===where,
    open:async url=>{ login = new URL(url).searchParams; }, request });
  function callback(mode="accept"){
    const target = new URL(login.get("redirect_uri"));
    target.searchParams.set("state",mode==="invalid" ? nonce() : login.get("state"));
    if (mode==="deny") target.searchParams.set("error","access_denied");
    else {
      code=nonce();target.searchParams.set("code",code);
      if (login.get("client_id")==="dynamic_agent_client" || mode==="mismatch") target.searchParams.set("client_id","fixture_"+nonce());
    }
    return target.href;
  }
  const turn = () => ({id:nonce(),room:"private",actor:owner,device,foreground:true,trigger:"owner",visibility:"private",engine:"sample-text",text:"Dinner for six"});
  return {client,state,turn,callback,login:()=>login};
}
module.exports={fixture};
