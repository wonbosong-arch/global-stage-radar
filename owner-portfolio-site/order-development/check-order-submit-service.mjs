import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createOrderSubmitService} from './order-submit-service.mjs';
function fixture(opts={}){
  const inner=new DatabaseSync(':memory:');
  inner.exec(readFileSync(new URL('./order-intents.sql',import.meta.url),'utf8'));
  const db={prepare(sql){const q=inner.prepare(sql);return {bind(...args){return {
    first:async()=>q.get(...args),run:async()=>({meta:q.run(...args)})
  };}};}};
  let calls=0,at=1000;
  const args={owner:'owner',executionKey:'ea26d6ea-0df0-4e6d-8b39-91b929d71a22:1',intent:{side:'buy',market:'NASDAQ',symbol:'TEST',qty:11,limit:'10.40'}};
  const service=createOrderSubmitService({db,enabled:true,
    random:()=>crypto.randomUUID(),now:()=>at,
    verifyOwnerClick:async({owner,event})=>owner==='owner'&&event==='explicit',preflight:async()=>true,
    receive:async()=>{calls++;if(opts.fail)throw new Error('timeout');return {rsp_cd:'0001',data:{warn_cls_code:'0',oder_no:431}};},
    ...opts
  });
  return {inner,service,args,calls:()=>calls,expire:()=>at+=46000};
}
test('double click is one attempt; opening preview never calls the broker',async()=>{
  const ctx=fixture();
  const p=await ctx.service.prepare(ctx.args);
  assert.equal(p.state,'prepared');
  assert.equal(ctx.calls(),0);
  assert.equal((await ctx.service.prepare(ctx.args)).state,'existing');
  const submit={owner:'owner',id:p.id,event:'explicit'};
  const outcomes=await Promise.all([ctx.service.submit(submit),ctx.service.submit(submit)]);
  assert.deepEqual(outcomes.map(o=>o.state).sort(),['accepted','already_used_or_expired']);
  assert.equal(ctx.calls(),1);
});
test('disabled, missing click and expired previews never send',async()=>{
  const ctx=fixture();
  const p=await ctx.service.prepare(ctx.args);
  assert.equal((await ctx.service.submit({owner:'owner',id:p.id})).state,'denied');
  ctx.expire();
  assert.equal((await ctx.service.submit({owner:'owner',id:p.id,event:'explicit'})).state,'already_used_or_expired');
  assert.equal(ctx.calls(),0);
  assert.equal((await createOrderSubmitService({}).submit({})).state,'disabled');
});
test('timeout persists unknown and cannot be submitted again',async()=>{
  const ctx=fixture({fail:true});
  const p=await ctx.service.prepare(ctx.args);
  const input={owner:'owner',id:p.id,event:'explicit'};
  assert.equal((await ctx.service.submit(input)).state,'unknown');
  assert.equal(ctx.inner.prepare('SELECT state FROM meritz_order_intents').get().state,'unknown');
  assert.equal((await ctx.service.submit(input)).state,'already_used_or_expired');
  assert.equal(ctx.calls(),1);
});
test('server-side buying power/quote gate blocks request on false',async()=>{
  const ctx=fixture({preflight:async()=>false});
  const p=await ctx.service.prepare(ctx.args);
  assert.equal((await ctx.service.submit({owner:'owner',id:p.id,event:'explicit'})).state,'blocked');
  assert.equal(ctx.calls(),0);
});

test('unknown response blocks a later slice at the database boundary',async()=>{
  const ctx=fixture({fail:true});
  const a=await ctx.service.prepare(ctx.args);
  const b=await ctx.service.prepare({...ctx.args,executionKey:ctx.args.executionKey.replace(/:1$/,':2')});
  assert.equal((await ctx.service.submit({owner:'owner',id:a.id,event:'explicit'})).state,'unknown');
  assert.equal((await ctx.service.submit({owner:'owner',id:b.id,event:'explicit'})).state,'already_used_or_expired');
  assert.equal(ctx.calls(),1);
});
