// Run with: node --test test/budget-reserve.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const calc = fs.readFileSync(path.join(__dirname,'../js/calc.js'),'utf8');
function setup() {
  const S = {accounts:[{id:'a',balance:1000},{id:'b',balance:500}],settings:{safe:100},safeAlloc:{a:100},goals:[{saved:200,log:[{acc:'a',amt:200}]}],budgets:{'2026-01':{tagLimits:{meal:600}}},txs:[{type:'expense',amount:200,accountId:'a',date:'2026-01-05'}]};
  const ctx=vm.createContext({S,periodKey:(d='2026-01-01')=>d.slice(0,7),r2:n=>Math.round(Number(n||0)*100)/100});
  vm.runInContext(calc,ctx);
  return {S,ctx};
}
test('reserve remaining budget only; preserve cap and balances',()=>{
  const {S,ctx}=setup();
  S.budgets['2026-01'].accAlloc={a:600};
  assert.equal(ctx.free(),800);
  assert.equal(ctx.budgetCap(),1400);
  assert.equal(ctx.accFree(S.accounts[0]),300);
  assert.equal(ctx.accFree(S.accounts[1]),500);
  assert.equal(S.accounts[0].balance,1000);
  ctx.applyTx({type:'expense',amount:50,accountId:'a'});
  S.txs.push({type:'expense',amount:50,accountId:'a',date:'2026-01-06'});
  assert.equal(ctx.free(),800);
  assert.equal(ctx.accFree(S.accounts[0]),300);
});
test('multi-source allocation balances to the cent; unassigned remains reserved',()=>{
  const {S,ctx}=setup();
  assert.equal(ctx.budgetUnassigned(),400);
  assert.equal(ctx.free(),800);
  S.budgets['2026-01'].accAlloc={a:200,b:400};
  assert.equal(ctx.budgetReserveOn('a'),133.33);
  assert.equal(ctx.budgetReserveOn('b'),266.67);
  assert.equal(ctx.budgetUnassigned(),0);
  assert.equal(ctx.accFree(S.accounts[0])+ctx.accFree(S.accounts[1]),800);
});
test('overbudget, no-budget, refund, deleted source and changed cap',()=>{
  const {S,ctx}=setup();
  S.budgets['2026-01'].accAlloc={a:600,b:0};
  S.txs.push({type:'expense',amount:1000,noBudget:true,date:'2026-01-06'});
  assert.equal(ctx.budgetReserve(),400);
  S.txs.push({type:'expense',amount:-50,date:'2026-01-06'});
  assert.equal(ctx.budgetReserve(),450);
  S.budgets['2026-01'].tagLimits.meal=100;
  assert.equal(ctx.budgetReserve(),0);
  assert.equal(ctx.free(),1200);
  S.budgets['2026-01'].tagLimits.meal=600;
  S.accounts.shift();
  assert.equal(ctx.budgetUnassigned(),450);
});
