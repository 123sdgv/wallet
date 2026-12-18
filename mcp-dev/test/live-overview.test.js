import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { readFinancial } from '../financial-read.js';
import { initializeOpeningLedger,prepareOpening } from '../opening-ledger.js';
import { addLedgerPosting } from '../financial-write.js';
import { readFullState } from '../full-sync.js';
import vm from 'node:vm';

// Local SQLite with the same statements as D1. Each test uses its own empty ledger.
export async function database() {
  const sql=new DatabaseSync(':memory:');
  sql.exec(await readFile(new URL('../business-schema.sql',import.meta.url),'utf8'));
  return {
    withSession(){return this;}, close(){sql.close();},
    prepare(query) {
      const stmt=sql.prepare(query);
      let values=[];
      return {
        bind(...args){values=args;return this;},
        all(){return {results:stmt.all(...values).map(row=>({...row}))};},
        first(){return this.all().results[0]??null;}, run(){return stmt.run(...values);}
      };
    },
    batch(queries){
      sql.exec('BEGIN');
      try {const rows=queries.map(q=>q.all());sql.exec('COMMIT');return rows;}
      catch(error){sql.exec('ROLLBACK');throw error;}
    }
  };
}

for(const cap of [0,20,200]) test('live amounts match phone, including historical queries, budget '+cap,async t=>{
  const db=await database();
  t.after(()=>db.close());
  const current=new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  const day=current+'-01', old='2020-04';
  const book={accounts:[{id:'a',balance:500}],safeAlloc:{a:10},settings:{safe:10},goals:[],memos:[],plans:[],tags:[],
    txs:[{id:'e',date:day,accountId:'a',type:'expense',amount:5}],
    budgets:{[current]:{set:cap>0,total:cap,tagLimits:{food:cap}},[old]:{set:true,total:100,tagLimits:{food:100}}}};
  await initializeOpeningLedger(db,book,(await prepareOpening(book)).digest);
  const js=await readFile(new URL('../../js/calc.js',import.meta.url),'utf8');
  const check=async()=>{
    const {ledger:S,revision}=await readFullState(db);
    const ctx=vm.createContext({S,periodKey:(d=day)=>d.slice(0,7),r2:n=>Math.round(Number(n||0)*100)/100});
    vm.runInContext(js,ctx);
    for(const month of [current,old]){
      const got=await readFinancial(db,'get_financial_overview',{month});
      assert.equal(got.revision,revision);
      assert.equal(got.latest_tx_date,revision?current+'-02':day);
      assert.equal(got.free_fen,Math.round(ctx.free()*100));
      assert.equal(got.budget_reserve_fen,Math.round(ctx.budgetReserve()*100));
      assert.equal(got.free_before_budget_fen,got.free_fen+got.budget_reserve_fen);
      assert.equal(got.remaining_fen,ctx.remain(month)===null?null:Math.round(ctx.remain(month)*100));
    }
  };
  await check();
  let revision=0;
  for(const [kind,amount_fen,off_budget,local_date=current+'-02'] of [
    ['expense',3001,false],['refund',99,false],['expense',201,true],['expense',333,false,old+'-03']
  ]) {
    const r=await addLedgerPosting(db,{operation_id:crypto.randomUUID(),expected_revision:revision,account_id:'a',kind,amount_fen,off_budget,local_date});
    assert.equal(r.revision,++revision);
    await check();
  }
});
