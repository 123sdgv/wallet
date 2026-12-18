import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {initialFull,editFull,exchangeFull} from '../phone/full-state.js';

const fixture=()=>({accounts:[{id:'a',balance:25}],settings:{safe:0},safeAlloc:{},tags:[],memos:[],plans:[],goals:[],txs:[],budgets:{},ui:{}});
function pending() {
  let book={...initialFull(fixture),revision:12};
  const change=data=>{book=editFull(book,{...book.ledger,...data})};
  change({memos:[{id:'memo',text:'test'}]});
  const sync=post=>exchangeFull({read:()=>book,persist:b=>book=b,pull:async revision=>({revision}),post});
  return {read:()=>book,change,sync};
}

test('definite rejection allows a corrected snapshot to replace a blocked upload',async()=>{
  const {read,change,sync}=pending();
  let rejected;
  await assert.rejects(sync(async op=>{rejected=op;return {error:'ledger_needs_review'}}),/核对/);
  assert.equal(read().flight,null);
  assert.equal(read().dirty,true);
  change({memos:[{id:'memo',text:'corrected'}]});
  await sync(async op=>{
    assert.notEqual(op.operation_id,rejected.operation_id);
    assert.equal(op.ledger.memos[0].text,'corrected');
    return {receipt_revision:13};
  });
  assert.equal(read().revision,13);
  assert.equal(read().dirty,false);
});
test('uncertain result preserves operation id for exact retry',async()=>{
  const {read,sync}=pending();
  await assert.rejects(sync(async()=>{throw Error('lost reply')}),/lost reply/);
  const queued=structuredClone(read().flight);
  await sync(async op=>{assert.deepEqual(op,queued);return {receipt_revision:13}});
  assert.equal(read().revision,13);
});
test('invalid data stays local with a specific explanation',async()=>{
  const {change,read,sync}=pending();
  change({settings:{safe:10}});
  await assert.rejects(sync(()=>assert.fail('must not post')),/安全余额/);
  assert.equal(read().ledger.settings.safe,10);
});

async function client(status) {
  const source=await readFile(new URL('../../js/device-auth.mjs',import.meta.url),'utf8');
  const calls=[];
  let saved={access:'stale',refresh:'r',client:'app',until:Date.now()+60000};
  const ctx=vm.createContext({
    URLSearchParams,navigator:{locks:{request:(_,f)=>f()}},
    fetch:async(url,options)=>{
      calls.push({url,options});
      if(url.endsWith('/oauth/token'))return Response.json({access_token:'fresh',refresh_token:'next',expires_in:900});
      if(calls.length===1||status!==401)return new Response(null,{status});
      return Response.json({receipt_revision:5});
    },
    stub:async(action,value)=>action==='put'?(saved=value):saved
  });
  vm.runInContext(source.replace(/^export /gm,'')+'\nsession=stub;',ctx);
  return {calls,send:()=>ctx.phone('ledger',{operation_id:'fixed',expected_revision:4})};
}
test('one 401 retries the unchanged operation after renewal',async()=>{
  const {send,calls}=await client(401);
  assert.equal((await send()).receipt_revision,5);
  assert.equal(calls.length,3);
  assert.equal(calls[0].options.body,calls[2].options.body);
  assert.equal(calls[2].options.headers.Authorization,'Bearer fresh');
});
test('transient errors never trigger a new grant or an immediate repost',async()=>{
  for(const code of [403,429,503]){
    const {send,calls}=await client(code);
    await assert.rejects(send());
    assert.equal(calls.length,1);
  }
});

test('sync status distinguishes confirmed dates, pending edits, offline and export',async()=>{
  const raw=await readFile(new URL('../../js/pages-sync.mjs',import.meta.url),'utf8');
  const source=raw.slice(raw.indexOf('function install()'));
  const KEY='wallet',meta='wallet.pages.sync.v1',store=new Map();
  let exported;
  const ledger=fixture();
  ledger.txs.push({id:'example',type:'expense',amount:1,accountId:'a',date:'2026-05-07'});
  const {ledger:ignored,...state}=initialFull(()=>ledger);
  store.set(KEY,JSON.stringify(ledger));
  store.set(meta,JSON.stringify({...state,revision:4}));
  store.set('wallet.pages.until','long');
  const buttons={resync:{},'export-current':{}};
  const ctx=vm.createContext({
    KEY,editFull,exchangeFull,structuredClone,Blob,esc:String,today:()=>'2026-05-08',
    navigator:{onLine:true,locks:{request:(_,fn)=>fn()}},
    localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)},
    document:{getElementById:()=>null,addEventListener(){}},addEventListener(){},
    setTimeout(){},setInterval(){},clearTimeout(){},$:k=>buttons[k],
    phone:async()=>({revision:4}),saveFile:(_,data)=>{exported=data}
  });
  vm.runInContext(source+'\ninstall();',ctx);
  const app=ctx.walletPages;
  app.bind();
  assert.match(app.panel(''),/等待首次同步/);
  await buttons.resync.onclick();
  assert.match(app.panel(''),/已同步流水的最新日期 2026-05-07/);
  assert.match(app.panel(''),/版本 4/);
  ledger.txs.push({...ledger.txs[0],id:'pending',date:'2026-05-08'});
  store.set(KEY,JSON.stringify(ledger));
  app.saved();
  assert.match(app.panel(''),/本机修改待同步/);
  assert.doesNotMatch(app.panel(''),/最新日期 2026-05-08/);
  ctx.navigator.onLine=false;
  await buttons.resync.onclick();
  assert.match(app.panel(''),/当前离线/);
  await buttons['export-current'].onclick();
  assert.deepEqual(JSON.parse(await exported.text()),ledger);
});
