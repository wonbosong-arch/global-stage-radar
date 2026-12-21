// Contracts from meritz-securities/open-api meritz/data/catalog.json, generated 2026-12-07.
// This adapter is not a route. Inject server-side transport only after authorization;
// mocked tests never contact the broker.
const marketCodes=Object.freeze({NYSE:'0321',NASDAQ:'0537',AMEX:'0066'});
const PREFIX='/trading/v1/overseas/orders/';
const symbolRx=/^[A-Z][A-Z0-9.-]{0,11}$/;
const qtyOk=n=>Number.isSafeInteger(n)&&n>0;
const dateOk=s=>typeof s==='string'&&/^\d{8}$/.test(s);
const asOrderNo=v=>{
  if(typeof v!=='string'&&typeof v!=='number')return null;
  const s=String(v);
  return /^\d{1,11}$/.test(s)&&Number(s)>0?String(Number(s)):null;
};
const count=v=>{
  if(!['number','string'].includes(typeof v)||!/^\d+(?:\.0+)?$/.test(String(v)))return null;
  const n=Number(v);
  return Number.isSafeInteger(n)?n:null;
};
const price=v=>{
  if(typeof v!=='string'||!/^\d{1,9}(?:\.\d{1,4})?$/.test(v)||!(Number(v)>0))throw new RangeError('invalid USD limit');
  return Number(v);
};
function order(input){
  const {side,market,symbol,qty,limit,kind='limit'}=input??{};
  if(!['buy','sell'].includes(side)||!Object.hasOwn(marketCodes,market)||typeof symbol!=='string'||
     !symbolRx.test(symbol)||!qtyOk(qty)||!['limit','broker-twap'].includes(kind))throw new RangeError('invalid US order');
  return {path:PREFIX+side,body:{
    ovrs_stck_symb_iscd:symbol, ovrs_exch_vndr_idno:marketCodes[market],
    oder_cls_code:kind==='broker-twap'?'36':'01', oder_cond_cls_code:'0',
    odqt:qty, ovrs_stck_oder_prc:price(limit),warn_cnfr_yn:'N'
  }};
}
export function prepareMeritzOrder(input) {return order(input);}

export function prepareMeritzChange({action,date,orderNo,remaining,qty,limit,kind='limit'}={}){
  const id=asOrderNo(orderNo);
  if(!['modify','cancel'].includes(action)||!dateOk(date)||!id||
     !qtyOk(qty)||!qtyOk(remaining)||qty>remaining||kind!=='limit')throw new RangeError('invalid order change');
  const body={oder_date:date,orgl_oder_no:Number(id),oder_cls_code:'01',odqt:qty,warn_cnfr_yn:'N'};
  if(action==='modify')Object.assign(body,{ovrs_stck_oder_prc:price(limit),oder_cond_cls_code:'0'});
  return {path:PREFIX+action,body};
}
const unknown=()=>({state:'unknown',orderId:null});
export function decodeMeritzOrderReply(body){
  const w=body?.data?.warn_cls_code;
  if(w==='1'||w==='3')return {state:'confirmation_required',orderId:null,warning:w,
     message:typeof body.data.warn_msg==='string'?body.data.warn_msg.slice(0,200):''};
  if(w==='2')return {...unknown(),reason:'broker_hold'};
  if(body?.rsp_cd==='0760')return {state:'rejected',orderId:null,reason:'permission'};
  const orderId=asOrderNo(body?.data?.oder_no);
  if(body?.rsp_cd!=='0001'||w!=='0'||!orderId)return unknown();
  return {state:'accepted',orderId};
}

// A list response reports cumulative fill on the matching root order.
// Do not infer fills from other orders or from previous requests. Unknown
// responses cannot be used to authorize another write.
export function decodeMeritzToday(reply,{orderNo,date,symbol,market,side,qty}={}){
  const id=asOrderNo(orderNo);
  if(!id||!dateOk(date)||!qtyOk(qty)||!Object.hasOwn(marketCodes,market)||
     !['buy','sell'].includes(side)||typeof symbol!=='string'||!symbolRx.test(symbol)||
     !['0000','5766'].includes(reply?.rsp_cd)||String(reply?.tr_cont??'0')!=='0'||!Array.isArray(reply.data))return unknown();
  const matches=reply.data.filter(r=>asOrderNo(r.oder_no)===id&&r.oder_date===date&&r.oder_rctf_cncl_cls_code==='0');
  if(matches.length!==1)return unknown();
  const r=matches[0];
  const suffix={NYSE:'.NY',NASDAQ:'.OQ',AMEX:'.AX'}[market];
  if(![symbol,symbol+suffix].includes(r.iscd)||r.ovrs_exch_vndr_idno!==marketCodes[market]||
     r.seln_byov_clcd!==(side==='buy'?'2':'1')||count(r.odqt)!==qty)return unknown();
  const filled=count(r.cntg_qty), remaining=count(r.ncnt_qty), canChange=count(r.oder_able_qty);
  if([filled,remaining,canChange].some(v=>v===null)||filled>qty||remaining+filled>qty||canChange>remaining)return unknown();
  const stat=r.ovrs_stck_oder_stat_cls_code;
  if(['1','2'].includes(stat)&&filled===0&&remaining===0)return {state:'rejected',orderId:id,filled,remaining,canChange};
  if((stat==='3'||r.rctf_cncl_cls_code==='3')&&remaining===0&&filled<qty)return {state:'cancelled',orderId:id,filled,remaining,canChange};
  if(stat!=='0'||filled+remaining!==qty)return unknown();
  return {state:filled===qty?'filled':filled>0?'partial':'accepted',orderId:id,filled,remaining,canChange};
}
