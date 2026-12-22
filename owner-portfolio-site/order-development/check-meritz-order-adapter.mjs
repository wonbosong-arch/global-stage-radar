import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareMeritzOrder,prepareMeritzChange,decodeMeritzOrderReply,decodeMeritzToday} from './meritz-order-adapter.mjs';
const intent={side:'buy',market:'NASDAQ',symbol:'TEST',qty:103,limit:'20.1234'};
test('documented US limit and broker-native Limit TWAP are distinct',()=>{
  const p=prepareMeritzOrder(intent);
  assert.equal(p.path,'/trading/v1/overseas/orders/buy');
  assert.deepEqual(p.body,{ovrs_stck_symb_iscd:'TEST',ovrs_exch_vndr_idno:'0537',oder_cls_code:'01',oder_cond_cls_code:'0',odqt:103,ovrs_stck_oder_prc:20.1234,warn_cnfr_yn:'N'});
  assert.equal(prepareMeritzOrder({...intent,side:'sell',kind:'broker-twap'}).body.oder_cls_code,'36');
  for(const invalid of [{qty:0},{qty:1.5},{limit:'1.00001'},{limit:'0'},{market:'OTC'},{kind:'market'}])
    assert.throws(()=>prepareMeritzOrder({...intent,...invalid}),RangeError);
});
test('confirm, hold, lost or permission responses never count as acceptance',()=>{
  for(const [warning,state] of [['1','confirmation_required'],['3','confirmation_required'],['2','unknown']])
    assert.equal(decodeMeritzOrderReply({rsp_cd:'0001',data:{warn_cls_code:warning,oder_no:1}}).state,state);
  assert.equal(decodeMeritzOrderReply({rsp_cd:'0760'}).state,'rejected');
  assert.equal(decodeMeritzOrderReply({rsp_cd:'0001',data:{warn_cls_code:'0',oder_no:0}}).state,'unknown');
  assert.deepEqual(decodeMeritzOrderReply({rsp_cd:'0001',data:{warn_cls_code:'0',oder_no:233}}),{state:'accepted',orderId:'233'});
});
test('query reconciles exact order and distinguishes partial, full and cancelled',()=>{
  const q={...intent,orderNo:'233',date:'20261221'};
  const row={oder_no:233,oder_date:q.date,oder_rctf_cncl_cls_code:'0',iscd:'TEST.OQ',ovrs_exch_vndr_idno:'0537',seln_byov_clcd:'2',odqt:'103',
    cntg_qty:'25',ncnt_qty:'78',oder_able_qty:'75',ovrs_stck_oder_stat_cls_code:'0'};
  const s=(over={})=>decodeMeritzToday({rsp_cd:'5766',data:[{...row,...over}]},q).state;
  assert.equal(s(),'partial');
  assert.equal(s({cntg_qty:'103',ncnt_qty:'0',oder_able_qty:'0'}),'filled');
  assert.equal(s({ncnt_qty:'0',oder_able_qty:'0',rctf_cncl_cls_code:'3'}),'cancelled');
  for(const over of [{oder_no:234},{seln_byov_clcd:'1'},{ncnt_qty:'79'},{iscd:'OTHER.OQ'}])assert.equal(s(over),'unknown');
});
test('only known remaining quantity can be amended or cancelled',()=>{
  const c={action:'cancel',date:'20261221',orderNo:'233',remaining:5,qty:5};
  assert.deepEqual(prepareMeritzChange(c).body,{oder_date:'20261221',orgl_oder_no:233,oder_cls_code:'01',odqt:5,warn_cnfr_yn:'N'});
  assert.equal(prepareMeritzChange({...c,action:'modify',limit:'20.25'}).body.ovrs_stck_oder_prc,20.25);
  assert.throws(()=>prepareMeritzChange({...c,qty:6}),RangeError);
});
