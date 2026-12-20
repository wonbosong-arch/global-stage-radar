import assert from "node:assert/strict";
import worker from "./dist/server/index.js";
const owner = "self@example.invalid";
const base = {RADAR_OWNER_EMAIL:owner};
const env = {...base,MERITZ_READ_ENABLED:"true",MERITZ_APP_KEY:"fake-key",MERITZ_APP_SECRET:"fake-secret",MERITZ_DEVICE_MAC:"02AABBCCDD01"};
const req=(path,email=owner,method="GET",cross=false)=>new Request("https://portfolio.example.invalid"+path,{method,headers:{
  ...(email?{"oai-authenticated-user-email":email}:{}), ...(cross?{"Sec-Fetch-Site":"cross-site"}:{})}});
const real = globalThis.fetch;
const hold = i=>({iscd:"X"+i+".OQ", crcd:"USD",rmnd_dqty:"1.1234567891",avrg_unpr:"41.05",psnt_prc:"52",frcr_vltn_amt:"60.25"});
const visited=[]; let mode="ok"; let tokenCount=0;
globalThis.fetch=async (url,o)=>{
  const u=new URL(url); assert.equal(u.origin,"https://openapi.imeritz.com:9443"); assert.equal(o.redirect,"manual");
  visited.push(u.pathname);
  if (u.pathname==="/oauth2/token") {
    assert.equal(o.method,"POST"); assert.equal(o.body.get("scope"),"login");
    assert.equal(o.body.get("client_secret"),"fake-secret");
    tokenCount++;
    return Response.json({access_token:"fake-token",expires_in:"300"});
  }
  assert.equal(o.method,"GET"); assert.equal(o.headers.mac_address,"02AABBCCDD01");
  assert.equal(o.headers.authorization,"Bearer fake-token");
  if (mode==="redirect") return new Response("",{status:302,headers:{Location:"https://example.invalid/leak"}});
  if (u.pathname.endsWith("/holdings")) {
    if (!u.search) return Response.json({rsp_cd:"5762",tr_cont:"1",tr_cont_key:" key  x ",data:Array.from({length:30},(_,i)=>hold(i))});
    assert.equal(u.searchParams.get("tr_cont"),"1"); assert.equal(u.searchParams.get("tr_cont_key")," key  x ");
    if(mode==="partial") return Response.json({rsp_cd:"BUSINESS_ERROR"},{status:500});
    return Response.json({rsp_cd:"5766",tr_cont:"0",data:[{...hold(30),psnt_prc:"0"}]});
  }
  if (u.pathname.endsWith("/currencies")) return Response.json({rsp_cd:"5766",tr_cont:"0",data:[
    {crcd:"USD",frcr_amt:"10000",estm_frcr_amt:"11000",ovrs_stck_vltn_amt:40000000},{crcd:"JPY",frcr_amt:"250000",estm_frcr_amt:"260000"}]});
  assert.equal(u.pathname,"/trading/v1/overseas/orders/estimate");
  assert.equal(u.searchParams.get("intg_marg_iqry_yn"),"N");
  return Response.json({rsp_cd:"5766",tr_cont:"0",data:[{crcd:"USD",oder_crnc_oder_able_camt:"12000"}]});
};
try {
  for (const [email,code] of [[null,401],["other@example.invalid",404]]) assert.equal((await worker.fetch(req("/api/meritz",email),env)).status,code);
  for(const m of ["POST","PUT","DELETE","PATCH"]) assert.equal((await worker.fetch(req("/api/meritz",owner,m),env)).status,405);
  assert.equal((await worker.fetch(req("/api/meritz",owner,"GET",true),env)).status,403);
  assert.equal((await worker.fetch(req("/api/meritz/status"),env)).status,200);
  assert.equal((await (await worker.fetch(req("/api/meritz"),base)).json()).status,"unconfigured");
  assert.equal(visited.length,0);
  const result=await worker.fetch(req("/api/meritz"),env);
  assert.match(result.headers.get("Cache-Control"),/no-store/);
  const text=await result.text(); const b=JSON.parse(text);
  assert.doesNotMatch(text,/fake-|02AABBCCDD01|40000000/);
  assert.equal(b.status,"ok"); assert.equal(b.holdings.length,31);
  assert.equal(b.holdings[0].qty,1.1234567891); assert.equal(b.holdings[30].last,null);
  assert.equal(b.currencies[0].cash,10000); assert.equal(b.currencies[0].estimated,11000);
  assert.equal(b.currencies[1].cash,250000); assert.equal(b.buying_power[0].amount,12000);
  assert.equal(tokenCount,1);
  mode="partial";
  let bad=await (await worker.fetch(req("/api/meritz"),env)).json();
  assert.equal(bad.status,"error"); assert.equal(bad.holdings,undefined);
  mode="redirect";const n=visited.length;
  bad=await (await worker.fetch(req("/api/meritz"),env)).json();
  assert.equal(bad.kind,"redirect"); assert.equal(visited.length,n+1);
  const js=await (await worker.fetch(req("/app.js"),base)).text();
  assert.match(js,/메리츠 잔고 불러오기/); assert.doesNotMatch(js,/MERITZ_APP_(KEY|SECRET)|MERITZ_DEVICE_MAC|oauth2\/token/);
  console.log("Meritz read-only routes, authorization, no-secret frontend, field separation, continuation, partial rejection, and redirect denial passed.");
} finally {globalThis.fetch=real;}
