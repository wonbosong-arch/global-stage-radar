import {test} from 'node:test';
import assert from 'node:assert/strict';
import {equalSlicePlan, interpretAcknowledgement, reconcileSlice, reviewSlice} from './order-execution-plan.mjs';
const startAt='2026-12-24T14:30:00Z', sessionClose='2026-12-24T18:00:00Z';
const fixture={qty:103,count:4,startAt,intervalSeconds:300,sessionOpen:startAt,sessionClose};
test('fixed split preserves totals and allocates remainders deterministically', () => {
  const plan=equalSlicePlan(fixture);
  assert.deepEqual(plan.map(s=>s.qty),[26,26,26,25]);
  assert.deepEqual(plan.map(s=>s.at.slice(11,16)),['14:30','14:35','14:40','14:45']);
  assert.deepEqual(equalSlicePlan({...fixture,qty:1100,lot:100}).map(s=>s.qty),[300,300,300,200]);
});
test('single order, rounding constraints and shortened session boundary',()=>{
  assert.equal(equalSlicePlan({...fixture,count:1,intervalSeconds:0})[0].qty,103);
  for(const change of [{qty:3},{intervalSeconds:0},{startAt:'2026-12-24T17:45:00Z'}])
    assert.throws(()=>equalSlicePlan({...fixture,...change}),RangeError);
});
test('success code alone is not acceptance; unknown is not a resend',()=>{
  assert.equal(interpretAcknowledgement({quantity:26,response:null}).state,'unknown');
  assert.equal(interpretAcknowledgement({quantity:26,response:{outcome:'accepted',warning:'3',orderId:'1'}}).state,'confirmation_required');
  assert.equal(interpretAcknowledgement({quantity:26,response:{outcome:'accepted',warning:'2',orderId:'1'}}).state,'unknown');
  assert.equal(interpretAcknowledgement({quantity:26,response:{outcome:'accepted',warning:'0'}}).state,'unknown');
  assert.equal(interpretAcknowledgement({quantity:26,response:{outcome:'accepted',warning:'0',orderId:'1'}}).state,'accepted');
});
test('reconcile only same order, no decreasing fills or past-target fills',()=>{
  const s={qty:26,filled:4,orderId:'1',state:'partial'};
  assert.equal(reconcileSlice(s,{orderId:'1',state:'filled',filled:26}).state,'filled');
  for(const r of [{orderId:'2',state:'partial',filled:5},{orderId:'1',state:'partial',filled:2},{orderId:'1',state:'filled',filled:27}])
    assert.equal(reconcileSlice(s,r).state,'unknown');
});
test('review rejects too early, stale quote, time beyond slice, and pending duplicate',()=>{
  const slices=equalSlicePlan(fixture);
  const input={slices,index:1,nowAt:'2026-12-24T14:30:05Z',quoteAt:startAt,maxQuoteAgeSeconds:10,sessionClose};
  assert.deepEqual(reviewSlice(input),{eligibleForOwnerReview:true,qty:26});
  assert.equal(reviewSlice({...input,paused:true}).reason,'paused');
  assert.equal(reviewSlice({...input,nowAt:'2026-12-24T14:29:59Z'}).reason,'outside_window');
  assert.equal(reviewSlice({...input,nowAt:'2026-12-24T14:30:20Z'}).reason,'stale_quote');
  assert.equal(reviewSlice({...input,nowAt:'2026-12-24T14:35:00Z'}).reason,'missed_slice');
  assert.equal(reviewSlice({...input,index:2,slices:[{...slices[0],state:'unknown'},...slices.slice(1)]}).reason,'reconcile_first');
});
