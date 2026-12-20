import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { initializeOpeningLedger, prepareOpening } from '../opening-ledger.js';

const issuer='https://wallet-mcp.shun83258.workers.dev', pagesOrigin='https://123sdgv.github.io';

async function production(t) {
  const ownerKey = randomBytes(32).toString('hex');
  const mf = new Miniflare({ modules:true, cf:false, script:await readFile(new URL('../dist/worker.mjs',import.meta.url),'utf8'),
    compatibilityDate:'2026-07-01', compatibilityFlags:['global_fetch_strictly_public'],
    bindings:{ ISSUER:issuer, OWNER_KEY:ownerKey }, kvNamespaces:['OAUTH_KV'], d1Databases:['DB','BUSINESS_DB'],
    outboundService:()=>new Response(null,{status:403}), ratelimits:{ LIMITER:{namespace_id:'1001',simple:{limit:600,period:60}} } });
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'), kv=await mf.getKVNamespace('OAUTH_KV');
  await db.prepare('CREATE TABLE wallet_devices(id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)').run();
  const migration=await readFile(new URL('../migrations/001-chat-refresh.sql',import.meta.url),'utf8');
  await db.prepare(migration).run();
  // Advance the isolated guard without waiting for real time between test rotations.
  const advance=()=>db.prepare('UPDATE wallet_chat_refresh SET retry_at=unixepoch()-1').run();
  const req=async(path,init)=>{const r=await mf.dispatchFetch(issuer+path,{redirect:'manual',...init}); assert.ok(r.status<500,path.split('?')[0]+' '+r.status); return r;};
  const post=(path,fields,headers={})=>req(path,{method:'POST',body:new URLSearchParams(fields).toString(),headers:{'Content-Type':'application/x-www-form-urlencoded',...headers}});
  async function register(phone) {
    const callback=phone?pagesOrigin+'/wallet/connect.html':'https://chatgpt.com/connector_platform_oauth_redirect';
    const reg=await req('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({redirect_uris:[callback],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'})});
    assert.equal(reg.status,201);
    const {client_id}=await reg.json();
    const exchange=fields=>post('/oauth/token',{client_id,resource:issuer+'/mcp',...fields});
    const refresh=refresh_token=>exchange({grant_type:'refresh_token',refresh_token});
    async function authorize(scope) {
      const verifier=randomBytes(32).toString('base64url');
      const form=await req('/authorize?'+new URLSearchParams({client_id, scope, redirect_uri:callback,state:randomUUID(),
        response_type:'code',resource:issuer+'/mcp',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}));
      assert.equal(form.status,200);
      const html=await form.text();
      assert.match(html,/长期有效/);
      assert.equal(html.includes('保留其他 ChatGPT 连接'),!phone);
      const approval=await post('/authorize',{owner_key:ownerKey,remember:'long',decision:'approve',handle:html.match(/name="handle" value="([^"]+)"/)[1]},
        {Origin:issuer,Cookie:form.headers.get('set-cookie').split(';')[0]});
      assert.equal(approval.status,303);
      const token=await (await exchange({grant_type:'authorization_code',code_verifier:verifier,redirect_uri:callback,
        code:new URL(approval.headers.get('location')).searchParams.get('code')})).json();
      assert.ok(token.refresh_token);
      return token;
    }
    return {authorize,refresh,exchange};
  }
  return {mf,kv,req,post,register,ownerKey,advance,db};
}

test('production grants survive refresh, retain scopes and stop on revocation', async t => {
  const {kv,req,post,register,ownerKey}=await production(t);
  const metadata=await (await req('/.well-known/oauth-authorization-server')).json();
  assert.ok(metadata.scopes_supported.includes('offline_access'));
  assert.ok(metadata.grant_types_supported.includes('refresh_token'));
  const resource=await (await req('/.well-known/oauth-protected-resource/mcp')).json();
  assert.ok(resource.scopes_supported.includes('wallet:ledger:write'));
  for (const suffix of ['', '/mcp']) {
    const r=await (await req('/.well-known/oauth-protected-resource'+suffix)).json();
    assert.ok(r.scopes_supported.includes('offline_access'));
    assert.ok(!r.scopes_supported.includes('wallet:device:sync'));
  }
  for (const mode of ['phone','chatgpt','legacy']) {
    const phone=mode==='phone';
    const scope=phone?'wallet:read wallet:ledger:read wallet:device:sync':
      'wallet:read wallet:ledger:read'+(mode==='chatgpt'?' offline_access':'');
    const {authorize,refresh}=await register(phone);
    const token=await authorize(scope);
    const [user,grant]=token.refresh_token.split(':');
    const stored=await kv.get('grant:'+user+':'+grant,{type:'json'});
    assert.equal(stored.expiresAt,undefined);
    const renewed=await (await refresh(token.refresh_token)).json();
    assert.equal(renewed.expires_in,900);
    assert.deepEqual(renewed.scope.split(' ').sort(),scope.split(' ').sort());
    assert.ok(renewed.refresh_token && renewed.refresh_token!==token.refresh_token);
    const revoke=()=>req('/mcp/phone/revoke',{method:'POST',headers:{Origin:pagesOrigin,Authorization:'Bearer '+renewed.access_token}});
    if(phone) {
      assert.equal((await revoke()).status,200);
      assert.equal((await revoke()).status,401);
    } else {
      assert.equal((await post('/devices',{action:'revoke',owner_key:ownerKey},{Origin:issuer})).status,200);
      assert.equal((await req('/mcp',{headers:{Authorization:'Bearer '+renewed.access_token}})).status,401);
    }
    assert.equal((await (await refresh(renewed.refresh_token)).json()).error,'invalid_grant');
  }
});

async function seed(mf) {
  const db=await mf.getD1Database('BUSINESS_DB');
  const sql=await readFile(new URL('../business-schema.sql',import.meta.url),'utf8');
  for(const statement of sql.replace(/^--.*$/gm,'').trim().split(/\n\s*\n/)) await db.prepare(statement).run();
  const ledger={accounts:[{id:'a',name:'fixture',balance:50}],settings:{safe:0},safeAlloc:{},
    tags:[],memos:[],plans:[],goals:[],txs:[],budgets:{},ui:{}};
  await initializeOpeningLedger(db,ledger,(await prepareOpening(ledger)).digest);
}

test('ChatGPT links sharing a client keep independent grants, scopes and revocation', async t => {
  const {mf,kv,req,register,advance}=await production(t);
  await seed(mf);
  const {authorize,refresh,exchange}=await register(false);
  const read='wallet:read wallet:ledger:read', write=read+' wallet:ledger:write';
  const call=(token,name='get_financial_overview',args={})=>req('/mcp',{
    method:'POST', headers:{Authorization:'Bearer '+token.access_token,
      'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  async function overview(token) {
    const response=await call(token);
    assert.equal(response.status,200);
    const {result}=await response.json();
    assert.equal(result.isError,false);
    return result.structuredContent;
  }
  const phone=await register(true);
  const mobile=await phone.authorize(read+' wallet:device:sync');
  const first=await authorize(write);
  assert.equal((await overview(first)).revision,0);
  const second=await authorize('wallet:ledger:write wallet:read wallet:ledger:read');
  assert.equal((await overview(second)).revision,0);
  assert.equal((await overview(first)).revision,0);

  // Expire only the first link's access token. Both refresh families must survive.
  const prefix='token:'+first.access_token.split(':').slice(0,2).join(':')+':';
  const {keys}=await kv.list({prefix});
  assert.equal(keys.length,1);
  const record=await kv.get(keys[0].name,'json');
  await kv.put(keys[0].name,JSON.stringify({...record,expiresAt:Math.floor(Date.now()/1000)-1}));
  assert.equal((await call(first)).status,401);
  const renew=async token=>{
    const res=await refresh(token.refresh_token);
    assert.equal(res.status,200);
    const next=await res.json();
    assert.ok(next.refresh_token && token.refresh_token!==next.refresh_token);
    assert.equal(next.expires_in,900);
    return next;
  };
  const [a,b]=await Promise.all([renew(first),renew(second)]);
  const limited=await authorize(read);
  const args={operation_id:randomUUID(),expected_revision:0,kind:'expense',
    amount_fen:100,account_id:'a',local_date:'2026-11-26'};
  const postEntry=token=>call(token,'add_ledger_transaction',args);
  assert.equal((await postEntry(limited)).status,403);
  assert.equal((await (await postEntry(a)).json()).result.structuredContent.revision,1);
  assert.equal((await overview(b)).assets_fen,4900);
  assert.equal((await overview(limited)).revision,1);
  assert.equal((await exchange({token:b.refresh_token,token_type_hint:'refresh_token'})).status,200);
  assert.equal((await call(b)).status,401);
  assert.equal((await (await refresh(b.refresh_token)).json()).error,'invalid_grant');
  await advance();
  assert.equal((await overview(await renew(a))).revision,1);
  assert.equal((await postEntry(await renew(limited))).status,403);

  // A phone already connected before both consents can refresh, pull and push.
  const device=await (await phone.refresh(mobile.refresh_token)).json();
  const sync=(token,body)=>req('/mcp/phone/ledger',{
    method:body?'POST':'GET',headers:{Origin:pagesOrigin,'Content-Type':'application/json',
      Authorization:'Bearer '+token.access_token},body:JSON.stringify(body)});
  assert.equal((await sync(limited)).status,401);
  assert.equal((await call(device)).status,401);
  const pulled=await (await sync(device)).json();
  assert.equal(pulled.revision,1);
  assert.equal(pulled.ledger.accounts[0].balance,49);
  pulled.ledger.memos.push({id:'m',text:'fixture',ts:1});
  const push={operation_id:randomUUID(),expected_revision:1,ledger:pulled.ledger};
  assert.equal((await (await sync(device,push)).json()).revision,2);
  assert.equal((await overview(a)).revision,2);
  assert.equal((await (await sync(device)).json()).ledger.memos[0].text,'fixture');

  // Reauthorizing the same phone client still replaces its old grant.
  await phone.authorize(read+' wallet:device:sync');
  assert.equal((await sync(device)).status,401);
  assert.equal((await (await phone.refresh(device.refresh_token)).json()).error,'invalid_grant');
  assert.equal((await overview(a)).revision,2);
});

test('duplicate ChatGPT refresh returns one rotation and one retryable error', async t => {
  const {register,post,ownerKey,db,advance}=await production(t);
  const {authorize,refresh}=await register(false);
  const original=await authorize('wallet:read wallet:ledger:read');
  const responses=await Promise.all([refresh(original.refresh_token),refresh(original.refresh_token)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,429]);
  const busy=responses.find(r=>r.status===429);
  assert.equal((await busy.json()).error,'temporarily_unavailable');
  assert.equal(busy.headers.get('Retry-After'),'5');
  const winner=await responses.find(r=>r.ok).json();
  assert.ok(winner.refresh_token && winner.refresh_token!==original.refresh_token);
  await advance();
  const next=await refresh(winner.refresh_token);
  assert.equal(next.status,200);
  const latest=await next.json();
  assert.equal(latest.expires_in,900);
  assert.equal(latest.resource,issuer+'/mcp');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM wallet_chat_refresh').first()).n,1);
  assert.equal((await post('/devices',{action:'revoke',owner_key:ownerKey},{Origin:issuer})).status,200);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM wallet_chat_refresh').first()).n,0);
  assert.equal((await (await refresh(latest.refresh_token)).json()).error,'invalid_grant');
});
