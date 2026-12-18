import { openingLedger } from '../opening-ledger.js';
import { reconcileWallet } from '../../js/reconcile.mjs';

const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const finance = state => openingLedger(state).ledger;
function reviewReason(ledger,error) {
  const details = {
    invalid_identifier:'记录编号格式异常',
    unrecognized_financial_field:'存在暂不支持的字段',
    invalid_color:'标签颜色格式异常',
    invalid_allocations:'预算或安全余额分配格式异常',
    invalid_allocation:'预算或安全余额分配格式异常',
  };
  let reason=details[error.message];
  try {
    reason ||= reconcileWallet(ledger).issues[0];
  } catch(e) {
    if (/^[\u4e00-\u9fff]/.test(e.message)) reason=e.message;
  }
  return (reason||'本机数据需要核对')+'。待同步内容仍保存在本机，请先导出备份。';
}
export function initialFull(defaults) {
  const ledger=defaults();
  return {format:1,ledger,base:finance(ledger),revision:null,dirty:false,flight:null,conflict:null,lastSync:null};
}
export function editFull(book,next) {
  const ledger=structuredClone(next);
  // Even a legacy field that needs review must remain usable and exportable offline.
  let dirty=true;
  try { dirty=!equal(finance(ledger),book.base); } catch {}
  return {...book,ledger,dirty};
}
const adopt = (book,ledger) => ({...ledger,ui:book.ledger.ui});
// Compare snapshots on the device. A matching row count alone cannot prove equality.
export function compareFull(book) {
  const local=finance(book.ledger), remote=finance(book.conflict.ledger);
  const map=rows=>new Map(rows.map(row=>[row.id,row]));
  const l=map(local.txs),r=map(remote.txs);
  const date=rows=>rows.reduce((max,t)=>t.date>max?t.date:max,'')||'无';
  const changed=[...l].filter(([id,t])=>r.has(id)&&!equal(t,r.get(id))).length;
  const only=(a,b)=>[...a.keys()].filter(id=>!b.has(id)).length;
  const fields={accounts:'账户或余额',budgets:'预算',settings:'设置',safeAlloc:'安全余额分配',
    tags:'标签',goals:'专项储蓄',plans:'消费计划',memos:'备忘'};
  const differences=Object.entries(fields).filter(([k])=>!equal(local[k],remote[k])).map(([,name])=>name);
  return {localCount:l.size,remoteCount:r.size,localDate:date(local.txs),remoteDate:date(remote.txs),
    localOnly:only(l,r),remoteOnly:only(r,l),changed,differences};
}
// Offer a merge only when the entire cloud change can be reproduced by
// applying one new expense to the last common snapshot. Never infer a match
// from a date and amount, or silently repeat a manual balance adjustment.
export function previewExpenseMerge(book) {
  if(!book.conflict || book.flight || book.bulkReview || book.opening ||
     !Number.isSafeInteger(book.revision) || book.conflict.revision!==book.revision+1)return null;
  const base=finance(book.base), remote=finance(book.conflict.ledger), local=finance(book.ledger);
  const [tx]=remote.txs;
  if(!tx || tx.type!=='expense' || tx.refunded || !(tx.amount>0) ||
      remote.txs.length!==base.txs.length+1 || remote.txs.slice(1).some(t=>t.id===tx.id) ||
      local.txs.some(t=>t.id===tx.id || (t.date===tx.date && t.type==='expense' && Number(t.amount)===Number(tx.amount))))return null;
  const cents=n=>Math.round(Number(n)*100);
  function apply(ledger) {
    const a=ledger.accounts.find(row=>row.id===tx.accountId);
    if(!a || (tx.tagId && !ledger.tags.some(row=>row.id===tx.tagId)))return null;
    const next=cents(a.balance)-cents(tx.amount);
    if(!Number.isSafeInteger(next))return null;
    const change={name:a.name,before:a.balance,after:next/100};
    a.balance=next/100;
    ledger.txs.unshift(structuredClone(tx));
    return change;
  }
  if(!apply(base)||!equal(base,remote))return null;
  const merged=structuredClone(book.ledger);
  const change=apply(merged);
  if(!change)return null;
  finance(merged);
  return {tx,change,merged};
}
export async function exchangeFull({read,persist,pull,post}) {
  for (let pass=0; pass<5; pass++) {
    let book=read();
    if (book.conflict || book.bulkReview) return;
    if (book.flight) {
      const flight=book.flight;
      const res=await post(flight);
      book=read();
      if (res.error==='revision_conflict') {
        const remote=await pull(null);
        if (!remote.ledger) throw Error('无法取得云端版本。');
        persist({...read(),flight:null,conflict:remote}); return;
      }
      if (res.error==='ledger_too_large' || res.error==='ledger_needs_review') {
        // A definite rejection has no receipt. Rebuild only if the user fixes the snapshot.
        if (book.flight?.operation_id===flight.operation_id) persist({...book,flight:null});
        throw Error(res.error==='ledger_too_large'?'账本超过同步容量，请先导出本机备份。':'云端要求核对本机数据，请先导出备份。');
      }
      if (res.error || res.receipt_revision!==flight.expected_revision+1) throw Error('云端未接收本次修改，已保留本机版本。');
      const next={...book,base:flight.ledger,revision:res.receipt_revision,flight:null,lastSync:Date.now()};
      persist(editFull(next,book.ledger));
      continue;
    }
    const remote=await pull(book.revision);
    if (remote.error || !Number.isSafeInteger(remote.revision)) throw Error('云端账本尚未就绪，本机数据已保留。');
    book=read();
    if (book.bulkReview) return;
    if (remote.ledger) {
      const different=!equal(book.base,remote.ledger);
      if (book.dirty && different) {
        let same=false;
        try { same=equal(finance(book.ledger),finance(remote.ledger)); } catch {}
        if(!same){persist({...book,conflict:remote});return;}
        persist({...book,dirty:false,base:finance(book.ledger),revision:remote.revision,lastSync:Date.now()});
        return;
      }
      book={...book,base:remote.ledger,ledger:book.dirty?book.ledger:adopt(book,remote.ledger),revision:remote.revision};
    }
    if (!book.dirty) { persist({...book,lastSync:Date.now()}); return; }
    let draft;
    try {draft=finance(book.ledger);} catch (e) {throw Error(reviewReason(book.ledger,e));}
    persist({...book,flight:{operation_id:crypto.randomUUID(),expected_revision:book.revision,ledger:draft}});
  }
}
export function resolveFull(book,useLocal) {
  const remote=book.conflict;
  if (!remote) return book;
  const prior=useLocal?remote.ledger:finance(book.ledger);
  const next={...book,revision:remote.revision,base:remote.ledger,flight:null,conflict:null,
    recovery:{at:Date.now(),ledger:prior}};
  return editFull(next,useLocal?book.ledger:adopt(book,remote.ledger));
}
