// Order submission boundary. Never accept HTTP input here directly. A trusted
// server route must authenticate the owner and resolve a short-lived confirmation
// before calling prepare; then post the final user action to submit. No timer,
// watchlist, GPT callback or other job is permitted to call submit.
import {prepareMeritzOrder,decodeMeritzOrderReply} from './meritz-order-adapter.mjs';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sliceRx=/^[0-9a-f-]{36}:[0-9]{1,3}$/i;

export function createOrderSubmitService({db,receive,verifyOwnerClick,preflight,enabled=false,now=Date.now,random=()=>crypto.randomUUID()}){
  // The flag is an exact deployment config result, never a browser parameter.
  if(!enabled)return {prepare:async()=>({state:'disabled'}),submit:async()=>({state:'disabled'})};
  if(!db?.prepare||typeof receive!=='function'||typeof verifyOwnerClick!=='function'||typeof preflight!=='function')
    throw new TypeError('missing order gates');
  async function prepare({owner,executionKey,intent}){
    if(typeof owner!=='string'||!owner||!sliceRx.test(executionKey))return {state:'invalid'};
    let request;
    try{request=prepareMeritzOrder(intent);}catch{return {state:'invalid'};}
    const id=random(), expires=now()+45_000;
    // One row per logical slice. No second preview can reauthorize a sent or ambiguous slice.
    const inserted=await db.prepare(
      "INSERT INTO meritz_order_intents(id, owner, execution_key, expires, request_json, state) VALUES(?,?,?,?,?,'prepared') ON CONFLICT(owner, execution_key) DO NOTHING"
    ).bind(id,owner,executionKey,expires,JSON.stringify(request)).run();
    return inserted.meta?.changes===1?{state:'prepared',id,expires,preview:request.body}:{state:'existing'};
  }
  async function submit({owner,id,event}){
    if(typeof owner!=='string'||!owner||typeof id!=='string'||!uuid.test(id))return {state:'invalid'};
    if(!await verifyOwnerClick({owner,id,event}))return {state:'denied'};
    const at=now();
    // A SQL conditional update is the authorization to make one attempt.
    const claimed=await db.prepare(
      "UPDATE meritz_order_intents SET state='pending', attempted_at=? WHERE id=? AND owner=? AND state='prepared' AND expires>? AND NOT EXISTS (SELECT 1 FROM meritz_order_intents AS in_flight WHERE in_flight.owner=meritz_order_intents.owner AND in_flight.state IN ('pending','unknown','confirmation_required')) RETURNING request_json"
    ).bind(at,id,owner,at).first();
    if(!claimed)return {state:'already_used_or_expired'};
    let result={state:'unknown',orderId:null};
    try{
      const request=JSON.parse(claimed.request_json);
      if(!await preflight({owner,id,request}))result={state:'blocked',orderId:null};
      else result=decodeMeritzOrderReply(await receive(request));
    }catch{
      // An interrupted transport is never assumed not sent.
    }
    try{
      await db.prepare("UPDATE meritz_order_intents SET state=?, broker_order_id=? WHERE id=? AND owner=? AND state='pending'")
        .bind(result.state,result.orderId,id,owner).run();
    }catch{return {state:'unknown',orderId:null};}
    return result;
  }
  return {prepare,submit};
}
