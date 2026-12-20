import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Client } from 'pg';
import { TOTP } from 'otpauth';
import { adminCommand } from '../scripts/admin.mjs';
import { check,enableStripeSandbox,migrate,seed } from '../scripts/database.mjs';
import { redeemCommand } from '../scripts/redeem.mjs';
import { resolveLiveUpstreams } from '../lib/upstream-config.mjs';

const primary = '30000000-0000-4000-8000-000000000001';
const secondary = '30000000-0000-4000-8000-000000000002';
const trial = '30000000-0000-4000-8000-000000000003';
const owner = '30000000-0000-4000-8000-000000000004';
const staff = '30000000-0000-4000-8000-000000000005';
const member = '30000000-0000-4000-8000-000000000006';
const auditStaff = '30000000-0000-4000-8000-000000000007';
const creditUserA = '30000000-0000-4000-8000-000000000008';
const creditUserB = '30000000-0000-4000-8000-000000000009';
const channelUser = '30000000-0000-4000-8000-000000000011';
const modelUser = '30000000-0000-4000-8000-000000000012';
const deleteUser = '30000000-0000-4000-8000-000000000013';
const auditCreditUser = '30000000-0000-4000-8000-000000000014';
const identities = new Map([['pilot-a@example.test',primary],['pilot-b@example.test',secondary],['pilot-c@example.test',trial],
  ['owner@example.test',owner],['staff@example.test',staff],['member@example.test',member],['channel@example.test',channelUser],['model@example.test',modelUser],
  ['auditor@example.test',auditStaff],['credit-a@example.test',creditUserA],['credit-b@example.test',creditUserB],
  ['delete@example.test',deleteUser],['audit-credit@example.test',auditCreditUser],['settings-operator@example.test','30000000-0000-4000-8000-000000000015'],
  ['release-fixture@example.test','30000000-0000-4000-8000-000000000016'],
  ['key-manager@example.test','30000000-0000-4000-8000-000000000017'],
  ['quota-owner@example.test','30000000-0000-4000-8000-000000000132'],
  ['quota-other@example.test','30000000-0000-4000-8000-000000000133'],
  ['security@example.test','30000000-0000-4000-8000-000000000134'],
  ['usage-report@example.test','30000000-0000-4000-8000-000000000018'],
  ['cost-sources@example.test','30000000-0000-4000-8000-000000000019'],
  ['call-metrics@example.test','30000000-0000-4000-8000-000000000123'],
  ['key-access@example.test','30000000-0000-4000-8000-000000000020'],
  ['runtime@example.test','30000000-0000-4000-8000-000000000021'],
  ['monitoring@example.test','30000000-0000-4000-8000-000000000022']]);
const trialCodes = {contest:'',funding:'',expired:'otc_'+'C'.repeat(32),voided:''};
const upstreamEnv = {
  ENABLE_OPENAI:'1',UPSTREAM_MODE:'compatible',OPENAI_BASE_URL:'https://provider.example/v1',
  ENABLE_UPSTREAM_STREAMING:'1',
  COMPATIBLE_API_KEY:'fixture-key',OPENAI_MODEL:'vendor/text-model',OPENAI_RESPONSE_MODEL:'',
  UPSTREAM_INPUT_USD_PER_MTOK:'0.20',UPSTREAM_CACHED_USD_PER_MTOK:'0.04',UPSTREAM_OUTPUT_USD_PER_MTOK:'0.60',
  UPSTREAM_MAX_CONTEXT_TOKENS:'8192',UPSTREAM_MAX_TOKENS_FIELD:'max_tokens',
  UPSTREAM_ADDITIONAL_MODELS_JSON:JSON.stringify([{
    alias:'value-chat',model:'vendor/value-model',inputUsdPerMtok:'0.30',cachedUsdPerMtok:'0.06',outputUsdPerMtok:'0.90',
    groups:[{code:'value',name:'用量分组',multiplierBps:9000}],
  }]),
};
let base;
let browserIngress;
let cookie;
let server, serverExit, socket, database, auth, admin;
const inviteCalls = new Map();
const invitedAccounts = new Map();
const fixtureInviteHash = 'a'.repeat(56);
const registrationHashes=new Map([
  ['new-reg@example.test','c'.repeat(56)],['notify-reg@example.test','d'.repeat(56)],
  ['failed-reg@example.test','e'.repeat(56)]
]);
let deleteUserAuthChecks = 0;

function fakeAuth() {
  const activeTokens = new Map();
  return createServer(async (request,response) => {
    const json = (status,payload) => {
      response.writeHead(status,{'Content-Type':'application/json'});
      response.end(JSON.stringify(payload));
    };
    const makeUser = (id,email) => ({id,email,aud:'authenticated',role:'authenticated',
      app_metadata:{provider:'email'},user_metadata:id===member ? {role:'system_admin'} : {},created_at:new Date().toISOString()});
    const readJson = async () => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      return JSON.parse(raw);
    };
    const sessionFor = user => {
      const token = 'eyJhbGciOiJIUzI1NiJ9.'+Buffer.from(JSON.stringify({sub:user.id,exp:Date.now()/1000+3600})).toString('base64url')+'.fixture';
      activeTokens.set(token,user);
      return {access_token:token,refresh_token:'unused',expires_in:3600,token_type:'bearer',user};
    };
    const authRequest = new URL(request.url,'http://127.0.0.1');
    if (request.method==='POST' && authRequest.pathname==='/auth/v1/admin/generate_link') {
      const {type,email} = await readJson();
      if (type!=='invite' || request.headers.apikey!=='sb_secret_fixture' || authRequest.searchParams.get('redirect_to')!==base+'/invite' ||
          !['invite@example.test','unknown-invite@example.test','ops-invite@example.test'].includes(email) && !registrationHashes.has(email)) {
        return json(400,{code:'unexpected_invitation',msg:'Unexpected invitation'});
      }
      inviteCalls.set(email,(inviteCalls.get(email) ?? 0)+1);
      if (email==='unknown-invite@example.test') return json(503,{msg:'Fixture timeout'});
      await sleep(200);
      const user = {...makeUser(crypto.randomUUID(),email),invited_at:new Date().toISOString()};
      invitedAccounts.set(email,{user});
      await withDatabaseOwner(()=>database.query('INSERT INTO auth.users(id,email) VALUES ($1,$2)',[user.id,email]));
      return json(200,{...user,verification_type:'invite',hashed_token:registrationHashes.get(email)??(email==='ops-invite@example.test'?'b'.repeat(56):fixtureInviteHash)});
    }
    if (request.method==='POST' && request.url==='/auth/v1/verify') {
      const body = await readJson();
      const registrationEmail=[...registrationHashes].find(([,hash])=>hash===body.token_hash)?.[0];
      const inviteEmail=registrationEmail??(body.token_hash==='b'.repeat(56)?'ops-invite@example.test':body.token_hash===fixtureInviteHash?'invite@example.test':null);
      const account = invitedAccounts.get(inviteEmail);
      if (body.type!=='invite' || !account || account.verified) return json(401,{msg:'Invalid invite'});
      account.verified = true;
      await withDatabaseOwner(()=>database.query('UPDATE auth.users SET email_confirmed_at=now() WHERE id=$1',[account.user.id]));
      return json(200,sessionFor(account.user));
    }
    if (request.method==='POST' && request.url==='/auth/v1/token?grant_type=password') {
      const {email,password} = await readJson();
      if (email==='limited@example.test') return json(429,{code:'over_request_rate_limit',msg:'Rate limited'});
      const account = invitedAccounts.get(email);
      if (account?.password && account.password===password) return json(200,sessionFor(account.user));
      if (!identities.has(email) || password!=='fixture-test-password') {
        return json(400,{code:'invalid_credentials',msg:'Invalid credentials'});
      }
      return json(200,sessionFor(makeUser(identities.get(email),email)));
    }
    const token = request.headers.authorization?.slice('Bearer '.length);
    if (request.method==='PUT' && request.url==='/auth/v1/user') {
      const user = activeTokens.get(token), account = invitedAccounts.get(user?.email);
      if (!account?.verified) return json(401,{msg:'Invalid session'});
      account.password = (await readJson()).password;
      return json(200,user);
    }
    if (request.method==='GET' && request.url==='/auth/v1/user' && activeTokens.has(token)) {
      const user = activeTokens.get(token);
      if (user.id===deleteUser) deleteUserAuthChecks++;
      return json(200,user);
    }
    if (request.method==='GET' && request.url==='/auth/v1/settings' && request.headers.apikey==='fixture-key') return json(200,{});
    if (request.method==='POST' && request.url?.startsWith('/auth/v1/logout')) {
      return json(204,null);
    }
    return json(401,{code:'bad_jwt',msg:'Invalid session'});
  });
}

test.before(async () => {
  const nativeUrl = process.env.OPENTOKEN_INTEGRATION_TEST_DATABASE_URL;
  let appDatabaseUrl;
  if (nativeUrl) {
    const target = new URL(nativeUrl);
    if (target.protocol!=='postgresql:' || target.hostname!=='127.0.0.1' || target.username!=='postgres' ||
        target.password || !target.port || target.search || target.hash || !/^\/opentoken_test_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Native integration tests require a fresh loopback opentoken_test_* database');
    }
    const client = new Client({connectionString:nativeUrl});
    await client.connect();
    database = {exec:sql=>client.query(sql),query:(sql,params)=>client.query(sql,params),close:()=>client.end()};
    target.username = 'opentoken_app';
    appDatabaseUrl = target.toString();
  } else {
    database = await PGlite.create();
  }
  await database.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text NOT NULL,email_confirmed_at timestamptz,
      banned_until timestamptz,deleted_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp());
    CREATE ROLE opentoken_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;`);
  for (const [email,id] of identities) await database.query('INSERT INTO auth.users VALUES ($1,$2,now())',[id,email]);
  admin = {query:async (sql,params) => {
    if (!params && sql.trim().replace(/;$/,'').includes(';')) return database.exec(sql);
    const result = await database.query(sql,params);
    return {...result,rowCount:result.rows.length || result.affectedRows || 0};
  }};
  await migrate(admin);
  await migrate(admin);
  await seed(admin,'pilot-a@example.test',resolveLiveUpstreams(upstreamEnv));
  await seed(admin,'pilot-a@example.test',resolveLiveUpstreams(upstreamEnv));
  const expiry = new Date(Date.now()+3_600_000).toISOString();
  for (const type of ['contest','funding','voided']) {
    const issued = await redeemCommand(admin,['issue','3.00',expiry]);
    assert.match(issued.code,/^otc_[A-Za-z0-9_-]{32}$/);
    assert.equal(issued.amountMicros,'3000000');
    trialCodes[type] = issued.code;
    if (type==='voided') assert.equal((await redeemCommand(admin,['void',issued.id])).id,issued.id);
  }
  await database.query(`INSERT INTO gateway.redeem_codes (secret_digest,amount_micros,created_at,expires_at)
    VALUES ($1,3000000,now()-interval '2 days',now()-interval '1 day')`,
  [createHash('sha256').update(trialCodes.expired).digest()]);
  await database.exec('SET ROLE opentoken_app');
  await check(admin);
  await assert.rejects(database.query('UPDATE gateway.wallet_entries SET delta_micros=0'),{code:'42501'});
  await assert.rejects(database.query(`INSERT INTO gateway.wallet_entries (user_id,redeem_code_id,kind,delta_micros)
    VALUES ($1,gen_random_uuid(),'redemption',100)`,[primary]),{code:'42501'});
  await assert.rejects(database.query('SELECT * FROM gateway.redeem_codes'),{code:'42501'});
  await assert.rejects(database.query('SELECT * FROM auth.users'),{code:'42501'});
  if (!appDatabaseUrl) {
    socket = new PGLiteSocketServer({db:database,host:'127.0.0.1',port:0,maxConnections:5});
    await socket.start();
    appDatabaseUrl = 'postgresql://opentoken_app@'+socket.getServerConn()+'/postgres';
  }
  auth = fakeAuth();
  auth.listen(0,'127.0.0.1');
  await once(auth,'listening');
  if (process.env.OPENTOKEN_PLAYWRIGHT_MODULE) {
    browserIngress=createServer();
    browserIngress.listen(0,'127.0.0.1');
    await once(browserIngress,'listening');
  }
  server = spawn(process.execPath,['--import','./tests/openai-fixture.mjs','node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','0'],{
    windowsHide:true,stdio:['ignore','pipe','inherit'],env:{...process.env,NEXT_TELEMETRY_DISABLED:'1',
      DATABASE_URL:appDatabaseUrl,
      KEY_IP_INGRESS_BASE_URL:browserIngress?'http://127.0.0.1:'+browserIngress.address().port+'/v1':'',
      SUPABASE_URL:'http://127.0.0.1:'+auth.address().port,SUPABASE_PUBLISHABLE_KEY:'fixture-key',
      SUPABASE_SECRET_KEY:'sb_secret_fixture',
      REGISTRATION_RESEND_KEY:'re_fixture_test_only',REGISTRATION_FROM_EMAIL:'no-reply@demo.example',KEY_IP_INGRESS_SECRET:'aa'.repeat(32),KEY_IP_POLICY_ENABLED:'1',
      STRIPE_TEST_SECRET_KEY:'sk_test_fixture',STRIPE_TEST_WEBHOOK_SECRET:'whsec_fixture',
      STRIPE_TEST_CREDIT_PRICE_ID:'price_fixture_credit',STRIPE_TEST_SUBSCRIPTION_PRICE_ID:'price_fixture_monthly',
      STRIPE_TEST_CREDIT_20_PRICE_ID:'price_fixture_credit_20',
      STRIPE_TEST_PORTAL_CONFIGURATION_ID:'bpc_fixture',
      OPERATOR_REDEEM_SINGLE_USD:'2.00',OPERATOR_REDEEM_DAILY_USD:'3.00',
      CHANNEL_CREDENTIALS_JSON:JSON.stringify({blue:{type:'compatible',baseUrl:'https://managed-provider.example/v1',env:'CHANNEL_FIXTURE_BLUE'},
        green:{type:'compatible',baseUrl:'https://managed-provider.example/v1',env:'CHANNEL_FIXTURE_GREEN'},
        legacy:{type:'compatible',baseUrl:'https://provider.example/v1',env:'CHANNEL_FIXTURE_LEGACY'},
        rejected:{type:'compatible',baseUrl:'https://managed-provider.example/v1',env:'CHANNEL_FIXTURE_BAD'}}),
      CHANNEL_FIXTURE_BLUE:'test-provider-blue',CHANNEL_FIXTURE_GREEN:'test-provider-green',CHANNEL_FIXTURE_BAD:'test-provider-bad',
      CHANNEL_FIXTURE_LEGACY:'fixture-key',
      GATEWAY_SECRET:'01'.repeat(32),APP_ORIGIN:'',DEMO_DELAY_MS:'5000',...upstreamEnv},
  });
  serverExit = once(server,'exit');
  let logs = '';
  server.stdout.on('data',chunk => {
    logs += chunk;
    base ??= logs.match(/Local:\s+(http:\/\/127\.0\.0\.1:[1-9]\d*)/)?.[1];
  });
  const deadline = Date.now()+20_000;
  while (Date.now()<deadline) {
    if (server.exitCode !== null) break;
    try { if (base && (await fetch(base+'/login',{signal:AbortSignal.timeout(500)})).ok) return; }
    catch { /* Wait until the server accepts connections. */ }
    await sleep(200);
  }
  assert.fail('Local Next.js server did not start. Run pnpm build before testing.\n'+logs);
});
test.after(async () => {
  if (browserIngress) await new Promise(resolve=>browserIngress.close(resolve));
  if (server) { server.kill(); await serverExit; }
  if (auth) await new Promise(resolve=>auth.close(resolve));
  if (socket) await socket.stop();
  if (database) await database.close();
});
async function request(path, { method = 'GET', body, token, retry, session = true, sessionOverride, headers } = {}) {
  const r = await fetch(base + path, {
    method, headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(method!=='GET' ? {origin:base} : {}),
      ...(session && (sessionOverride || cookie) ? {cookie:sessionOverride || cookie} : {}),
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(retry ? { 'idempotency-key': retry } : {}),
      ...headers,
    }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, headers: r.headers, data: r.status === 204 ? null : await r.json() };
}

const loginPayload = (email,password='fixture-test-password') => ({method:'POST',body:{email,password}});

if (process.env.OPENTOKEN_PLAYWRIGHT_MODULE) {
  const emails=['rehearsal-desktop@example.test','rehearsal-mobile@example.test'];
  for (const email of emails) identities.set(email,crypto.randomUUID());
  test('stage 12 browser release rehearsal',async t=>{
    const {runRehearsal}=await import('./stage12-browser.mjs');
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    await withDatabaseOwner(async()=>{
      for (const email of emails) await seed(admin,email,resolveLiveUpstreams(upstreamEnv));
      await database.query(`INSERT INTO gateway.model_rates
        (group_id,model_id,input_micros_per_mtok,cached_input_micros_per_mtok,output_micros_per_mtok,multiplier_bps)
        SELECT g.id,m.id,r.input_micros_per_mtok,r.cached_input_micros_per_mtok,r.output_micros_per_mtok,5000
        FROM gateway.models m JOIN gateway.model_rates r ON r.model_id=m.id
        JOIN gateway.pricing_groups p ON p.id=r.group_id CROSS JOIN gateway.pricing_groups g
        WHERE m.code='mock-text' AND p.code='pilot' AND g.code='value' AND r.closed_at IS NULL`);
    });
    try {
      await runRehearsal(t,{base,browserIngress,chromium,emails,password:loginPayload(emails[0]).body.password});
    } finally {
      await withDatabaseOwner(()=>database.query(`UPDATE gateway.model_rates SET closed_at=now()
        WHERE model_id=(SELECT id FROM gateway.models WHERE code='mock-text')
        AND group_id=(SELECT id FROM gateway.pricing_groups WHERE code='value') AND closed_at IS NULL`));
    }
  });
}

test('key expiry and trusted IPv4/IPv6 ranges deny before reservation and preserve one-time display',async()=>{
  const email='key-access@example.test';
  await withDatabaseOwner(()=>seed(admin,email,resolveLiveUpstreams(upstreamEnv)));
  const sessionOverride=(await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const mine=(path,options={})=>request(path,{sessionOverride,...options});
  const groupId=(await mine('/api/catalog')).data.rates.find(r=>r.model==='mock-text').groupId;
  const allowedIps=['192.0.2.0/24','2001:db8:42::/64','198.51.100.4'];
  const expiresAt=new Date(Date.now()+3600000).toISOString();
  const create=policy=>mine('/api/keys',{method:'POST',body:{name:'Access policy',rpm:30,groupId,...policy}});
  assert.equal((await create({allowedIps:['192.0.2.1/33']})).status,400);
  const old=(await create({})).data;
  const result=await create({allowedIps,expiresAt});
  assert.equal(result.status,201);
  const key=result.data;
  const patch=body=>mine('/api/keys/'+key.id,{method:'PATCH',body});
  const headers=ip=>({'x-opentoken-ingress':'aa'.repeat(32),'x-opentoken-client-ip':ip});
  const models=(k,h)=>request('/v1/models',{session:false,token:k.secret,headers:h});
  const call=(h,stream=false)=>request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,headers:h,
    body:{model:'mock-text',messages:[{role:'user',content:'policy acceptance'}],max_completion_tokens:128,stream}});
  assert.equal((await models(old)).status,200);
  for(const ip of ['192.0.2.255','2001:db8:42::abcd','198.51.100.4'])assert.equal((await models(key,headers(ip))).status,200);
  const snapshot=async()=>{
    const {data:d}=await mine('/api/dashboard');
    const row=(await mine('/api/keys?q='+key.prefix)).data.items[0];
    return {balance:d.balanceMicros,held:d.heldMicros,spent:row.spentMicros,keyHeld:row.heldMicros,
      usage:(await mine('/api/usage?key_id='+key.id)).data.items.length,entries:(await mine('/api/wallet/entries')).data.items.length};
  };
  const before=await snapshot();
  for(const [i,h] of [undefined,headers('192.0.3.0'),headers('2001:db8:43::1'),headers('192.0.2.1, 192.0.2.2'),
    {'x-forwarded-for':'192.0.2.1','cf-connecting-ip':'192.0.2.1','x-opentoken-client-ip':'192.0.2.1'}].entries()){
    assert.equal((await models(key,h)).status,403);
    assert.equal((await call(h,i%2===1)).data.error.code,'key_ip_denied');
  }
  assert.deepEqual(await snapshot(),before);
  const ok=await call(headers('192.0.2.8'));assert.equal(ok.status,200);
  const billed=await snapshot();assert.equal(billed.usage,before.usage+1);assert.equal(billed.entries,before.entries+1);
  assert.equal(billed.spent,'750000');assert.equal(BigInt(before.balance)-BigInt(billed.balance),BigInt(billed.spent));
  assert.equal(billed.held,'0');assert.equal(billed.keyHeld,'0');
  assert.equal((await patch({allowedIps:['2001:db8:42::1']})).status,200);
  assert.equal((await call(headers('192.0.2.8'))).status,403);
  assert.equal((await models(key,headers('2001:db8:42::1'))).status,200);
  await database.query("UPDATE gateway.api_keys SET expires_at=clock_timestamp() WHERE id=$1",[key.id]);
  assert.equal((await models(key,headers('2001:db8:42::1'))).data.error.code,'key_expired');
  assert.equal((await call(headers('2001:db8:42::1'),true)).data.error.code,'key_expired');
  assert.ok(!(await mine('/api/keys/options')).data.active.some(k=>k.id===key.id));
  assert.deepEqual(await snapshot(),billed);
  // A loopback ingress derives the client address from its socket.
  const ingress=createServer(async(req,res)=>{
    const verified=await models(key,headers(req.socket.remoteAddress));
    res.writeHead(verified.status);res.end();
  });
  ingress.listen(0,'127.0.0.1');await once(ingress,'listening');
  try {
    assert.equal((await patch({expiresAt:null,allowedIps:['127.0.0.1']})).status,200);
    const target='http://127.0.0.1:'+ingress.address().port;
    assert.equal((await fetch(target)).status,200);
    assert.equal((await models(key,{'x-opentoken-client-ip':'127.0.0.1'})).status,403);
    assert.equal((await patch({allowedIps:['192.0.2.1']})).status,200);
    assert.equal((await fetch(target,{headers:{'x-forwarded-for':'192.0.2.1'}})).status,403);
  } finally {await new Promise(resolve=>ingress.close(resolve));}
  assert.equal((await patch({expiresAt:null,allowedIps:[]})).status,200);
  assert.equal((await models(key)).status,200);
  for(const url of ['/api/keys','/api/keys?q='+key.prefix,'/api/keys/options']){
    const page=(await mine(url)).data;
    assert.ok(!JSON.stringify(page).includes(key.secret));assert.ok(JSON.stringify(page).includes(key.prefix));
  }
});

test('the login form waits for its JSON submit handler before accepting input submission',async()=>{
  const response=await fetch(base+'/login?redirect=/pricing&model=value-chat');
  assert.equal(response.status,200);
  const html=await response.text();
  assert.match(html,/<button\b[^>]*\bdisabled(?:=""|\s|>)[^<]*>登录<\/button>/);
});

test('keys render the selected model and group in the help link before the catalog loads',async()=>{
  const login=await request('/api/session/login',loginPayload('member@example.test'));
  assert.equal(login.status,200);
  const headers={cookie:login.headers.get('set-cookie').split(';')[0]};
  const result=await fetch(base+'/api/catalog',{headers});
  const rate=(await result.json()).rates.at(-1);
  const query=new URLSearchParams({model:rate.model,groupId:rate.groupId});
  const page=await fetch(base+'/keys?'+query,{headers});
  assert.equal(page.status,200);
  const html=await page.text();
  assert.ok(html.includes('href="/help?'+query.toString().replaceAll('&','&amp;')+'"'));
});

test('key management searches public metadata, combines filters and pages only the owner’s keys',async()=>{
  const session = async email=>(await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const sessionOverride = await session('key-manager@example.test');
  const foreign = await session('member@example.test');
  const mine = (path,options={})=>request(path,{sessionOverride,...options});
  const groups = [...new Set((await mine('/api/catalog')).data.rates.map(rate=>rate.groupId))];
  assert.ok(groups.length>=2);
  const create = async (name,groupId)=>{
    const result = await mine('/api/keys',{method:'POST',body:{name,groupId,rpm:12}});
    assert.equal(result.status,201);
    return result.data;
  };
  const first = await create('Search_One',groups[0]), second = await create('Search_Two',groups[1]);
  const patch = (key,body)=>mine('/api/keys/'+key.id,{method:'PATCH',body});
  assert.equal((await patch(second,{status:'disabled'})).status,200);
  const third = await create('SearchXThree',groups[0]);
  const list = async params=>(await mine('/api/keys?'+new URLSearchParams(params))).data;
  const page1 = await list({q:'sEaRcH',limit:'2'});
  assert.deepEqual(page1.items.map(row=>row.id),[third.id,second.id]);
  const page2 = await list({q:'sEaRcH',limit:'2',cursor:page1.nextCursor});
  assert.deepEqual(page2.items.map(row=>row.id),[first.id]);
  assert.equal(page2.nextCursor,null);
  assert.deepEqual((await list({q:'search_',groupId:groups[1],status:'disabled'})).items.map(row=>row.id),[second.id]);
  assert.deepEqual((await list({q:'search_',groupId:groups[0]})).items.map(row=>row.id),[first.id]);
  assert.deepEqual((await list({q:first.prefix})).items.map(row=>row.id),[first.id]);
  assert.equal((await mine('/api/keys?status=invalid')).status,400);
  assert.equal((await patch(second,{name:'Renamed',rpm:37,capMicros:'1250000'})).status,200);
  assert.equal((await patch(second,{groupId:groups[0]})).status,400);
  assert.equal((await patch(second,{rpm:601})).status,400);
  const edited = (await list({q:'renamed'})).items[0];
  assert.deepEqual([edited.name,edited.rpm,edited.capMicros,edited.status],['Renamed',37,'1250000','disabled']);
  const foreignPage = await request('/api/keys?q='+first.prefix,{sessionOverride:foreign});
  assert.deepEqual(foreignPage.data.items,[]);
  assert.equal((await request('/api/keys/'+first.id,{method:'PATCH',sessionOverride:foreign,body:{name:'other'}})).status,404);
  const options = (await mine('/api/keys/options')).data;
  assert.deepEqual(options.active.map(row=>row.id),[third.id,first.id]);
  assert.deepEqual(new Set(options.groups.map(row=>row.id)),new Set(groups.slice(0,2)));
  const revoked = await mine('/api/keys/'+second.id,{method:'DELETE'});
  assert.equal(revoked.status,200);
  assert.equal((await patch(second,{name:'Revived'})).status,404);
  assert.deepEqual((await list({status:'revoked'})).items.map(row=>row.id),[second.id]);
  const publicData = JSON.stringify([options,page1,page2,edited,(await mine('/api/keys')).data,revoked.data]);
  for (const key of [first,second,third]) assert.equal(publicData.includes(key.secret),false);
  assert.doesNotMatch(publicData,/secret_digest|"secret":/);
});

test('key limit edits respect spent plus in-flight holds and govern the next gateway admission',async()=>{
  const login = await request('/api/session/login',loginPayload('key-manager@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const mine = (path,options={})=>request(path,{sessionOverride,...options});
  const credit = await withDatabaseOwner(()=>redeemCommand(admin,['issue','8.00',new Date(Date.now()+3600000).toISOString()]));
  assert.equal((await mine('/api/redeem',{method:'POST',body:{code:credit.code}})).status,200);
  const groupId = (await mine('/api/catalog')).data.rates.find(rate=>rate.model==='mock-text').groupId;
  const created = await mine('/api/keys',{method:'POST',body:{name:'Admission',groupId,rpm:10}});
  assert.equal(created.status,201);
  const {id,secret,prefix} = created.data;
  const call = ()=>request('/v1/chat/completions',{method:'POST',session:false,token:secret,
    body:{model:'mock-text',messages:[{role:'user',content:'Verify key admission'}],max_completion_tokens:128}});
  const patch = body=>mine('/api/keys/'+id,{method:'PATCH',body});
  const read = async ()=>(await mine('/api/keys?q='+prefix)).data.items[0];
  assert.equal((await call()).status,200);
  const pending = call();
  let row;
  for(let i=0;i<60;i++){
    row=await read();
    if(row.heldMicros!=='0') break;
    await sleep(50);
  }
  assert.deepEqual([row.spentMicros,row.heldMicros],['750000','2000000']);
  const denied = await patch({name:'Should roll back',rpm:1,capMicros:'2749999'});
  assert.equal(denied.status,409);
  assert.equal(denied.data.error.code,'key_cap_too_low');
  row=await read();
  assert.deepEqual([row.name,row.rpm,row.capMicros],['Admission',10,null]);
  assert.equal((await patch({capMicros:'2750000'})).status,200);
  const budget = await call();
  assert.deepEqual([budget.status,budget.data.error.code],[402,'key_budget_exceeded']);
  assert.equal((await pending).status,200);
  assert.equal((await patch({rpm:1,capMicros:null})).status,200);
  const limited = await call();
  assert.deepEqual([limited.status,limited.data.error.code],[429,'rate_limit']);
  assert.equal((await patch({rpm:3})).status,200);
  assert.equal((await call()).status,200);
  row=await read();
  assert.deepEqual([row.spentMicros,row.heldMicros,row.capMicros,row.rpm],['2250000','0',null,3]);
  const records=(await mine('/api/usage?key_id='+id)).data.items;
  assert.equal(records.length,3);
  for (const receipt of records) assert.deepEqual([receipt.reservedMicros,receipt.chargedMicros,receipt.releasedMicros,receipt.ledgerDeltaMicros],
    ['2000000','750000','1250000','-750000']);
  const wallet=(await mine('/api/dashboard')).data;
  assert.deepEqual([wallet.balanceMicros,wallet.heldMicros],['5750000','0']);
});

test('13.2 quota usage matches admission, held and settled funds, and account isolation',async t=>{
  const signIn=async email=>(await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const owner=await signIn('quota-owner@example.test'),other=await signIn('quota-other@example.test');
  const mine=(path,options={})=>request(path,{sessionOverride:owner,...options});
  const dash=async()=> (await mine('/api/dashboard')).data;
  const groupId=(await mine('/api/catalog')).data.rates.find(r=>r.model==='mock-text').groupId;
  const issue=async(name,capMicros,rpm=30)=>{
    const r=await mine('/api/keys',{method:'POST',body:{name,groupId,capMicros,rpm}});assert.equal(r.status,201);return r.data;
  };
  const key=await issue('Quota boundary','2000000'),second=await issue('Same account',null);
  const credit=await withDatabaseOwner(()=>redeemCommand(admin,['issue','10.00',new Date(Date.now()+3600000).toISOString()]));
  assert.equal((await mine('/api/redeem',{method:'POST',body:{code:credit.code}})).status,200);
  const patch=body=>mine('/api/keys/'+key.id,{method:'PATCH',body});
  const lookup=async(k)=>(await mine('/api/keys?q='+k.prefix)).data.items[0];
  const call=k=>request('/v1/chat/completions',{method:'POST',session:false,token:k.secret,
    body:{model:'mock-text',messages:[{role:'user',content:'Quota acceptance'}],max_completion_tokens:128}});
  const snapshot=async()=>{
    const d=await dash(),k=await lookup(key);
    return [d.balanceMicros,d.heldMicros,d.requestsLastMinute,d.requests,k.spentMicros,k.heldMicros,k.remainingMicros,
      (await mine('/api/wallet/entries?kind=usage')).data.items.length];
  };
  const noTier=await dash();assert.deepEqual([noTier.accountRpmLimit,noTier.keySlotLimit],[null,null]);
  assert.equal((await lookup(second)).remainingMicros,null);
  await withDatabaseOwner(()=>database.query('INSERT INTO gateway.stripe_sandbox(enabled) VALUES(true)'));
  t.after(()=>withDatabaseOwner(()=>database.query('DELETE FROM gateway.stripe_sandbox')));
  const expiring=await issue('Expired slot',null);
  await database.query('UPDATE gateway.api_keys SET expires_at=now() WHERE id=$1',[expiring.id]);
  const baseTier=await dash();
  assert.deepEqual([baseTier.accountRpmLimit,baseTier.keySlotLimit,baseTier.occupiedKeySlots,baseTier.activeKeys],[10,5,3,2]);
  const pending=call(key);
  for(let i=0;i<65 && (await lookup(key)).heldMicros==='0';i++)await sleep(50);
  const held=await snapshot();
  assert.deepEqual(held,['10000000','2000000',1,1,'0','2000000','0',0]);
  const overCap=await call(key);
  assert.deepEqual([overCap.status,overCap.data.error.code],[402,'key_budget_exceeded']);
  assert.deepEqual(await snapshot(),held);
  const paid=await pending;assert.equal(paid.status,200);
  const settled=await snapshot();
  assert.deepEqual(settled,['9250000','0',1,1,'750000','0','1250000',1]);
  const bill=(await mine('/api/usage?request_id='+paid.data.id)).data.items[0];
  assert.deepEqual([bill.reservedMicros,bill.chargedMicros,bill.releasedMicros,bill.ledgerDeltaMicros],['2000000','750000','1250000','-750000']);
  assert.equal((await patch({rpm:1,capMicros:null})).status,200);
  const unlimited=await snapshot(),keyDenied=await call(key);
  assert.deepEqual([keyDenied.status,keyDenied.data.error.code],[429,'rate_limit']);
  assert.deepEqual(await snapshot(),unlimited);
  // Nine additional admissions in the window; the tenth historical fixture is outside it.
  await database.query(`INSERT INTO gateway.usage_requests(user_id,key_id,group_id,model_id,rate_id,upstream_model_snapshot,
      reserved_micros,status,created_at,finalized_at,terminal_reason)
    SELECT user_id,key_id,group_id,model_id,rate_id,upstream_model_snapshot,0,'released',
      now()-(CASE WHEN i=10 THEN 61 ELSE 1 END)*interval '1 second',now(),'upstream_rejected'
    FROM gateway.usage_requests CROSS JOIN generate_series(1,10) i WHERE id=$1`,[paid.data.id]);
  const full=await snapshot();assert.equal(full[2],10);assert.equal(full[3],11);
  const accountDenied=await call(second);
  assert.deepEqual([accountDenied.status,accountDenied.data.error.code],[429,'account_rate_limit']);
  assert.deepEqual(await snapshot(),full);
  const foreign=(await request('/api/dashboard',{sessionOverride:other})).data;
  assert.deepEqual([foreign.requestsLastMinute,foreign.occupiedKeySlots,foreign.heldMicros],[0,0,'0']);
  assert.deepEqual((await request('/api/keys?q='+key.prefix,{sessionOverride:other})).data.items,[]);
  assert.deepEqual((await request('/api/usage?request_id='+paid.data.id,{sessionOverride:other})).data.items,[]);
});

test('optional verifier gates ordinary sessions and recovery requires both the password and an unused code',async()=>{
  const email='security@example.test',password='fixture-test-password';
  const login=(extra={})=>request('/api/session/login',{method:'POST',body:{email,password,...extra},session:false});
  const cookie=(await login()).headers.get('set-cookie').split(';')[0];
  const change=body=>request('/api/security',{method:'POST',sessionOverride:cookie,body:{password,...body}});
  const setup=await change({action:'prepare'});assert.equal(setup.status,200);
  const otp=new TOTP({secret:setup.data.secret}),code=otp.generate();
  assert.equal((await change({action:'enable',code})).status,200);
  assert.equal((await request('/api/security',{sessionOverride:cookie})).status,401);
  assert.deepEqual((await login()).data,{challenge:true});
  assert.equal((await login({code})).status,403);
  assert.equal((await login({password:'incorrect',recovery:setup.data.recovery})).status,401);
  assert.deepEqual((await login({recovery:setup.data.recovery})).data,{recovered:true});
  assert.equal((await login({recovery:setup.data.recovery})).status,403);
  assert.deepEqual((await login()).data,{ok:true});
});

test('public readiness checks PostgreSQL and Auth without disclosing service configuration', async () => {
  const health = await request('/api/health',{session:false});
  assert.equal(health.status,200);
  assert.deepEqual(health.data,{status:'ok'});
  assert.match(health.headers.get('cache-control'),/no-store/);
});

test('admin entry rejects ordinary sessions and valid gateway keys', async () => {
  const login = await request('/api/session/login',loginPayload('member@example.test'));
  assert.equal(login.status,200);
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const ordinary = await request('/api/admin/session',{sessionOverride});
  assert.equal(ordinary.status,403);
  assert.match(ordinary.headers.get('cache-control'),/no-store/);
  const visitor = await fetch(base+'/admin',{redirect:'manual'});
  assert.equal(visitor.status,307);
  assert.equal(visitor.headers.get('location'),'/login?redirect=/admin');
  const restrictedPage = await fetch(base+'/admin',{headers:{cookie:sessionOverride}});
  assert.equal(restrictedPage.status,404);
  assert.doesNotMatch(await restrictedPage.text(),/data-admin-entry/);
  const consolePage = await fetch(base+'/dashboard',{headers:{cookie:sessionOverride}});
  assert.doesNotMatch(await consolePage.text(),/href="\/admin"/);
  const {data:catalog} = await request('/api/catalog',{sessionOverride});
  const key = await request('/api/keys',{method:'POST',sessionOverride,body:{name:'admin boundary',groupId:catalog.rates[0].groupId,rpm:10}});
  assert.equal(key.status,201);
  const token = key.data.secret;
  assert.equal((await request('/v1/models',{session:false,token})).status,200);
  const blocked = await request('/api/admin/session',{session:false,token});
  assert.equal(blocked.status,401);
  const keyPage = await fetch(base+'/admin',{redirect:'manual',headers:{authorization:'Bearer '+token}});
  assert.equal(keyPage.status,307);
  assert.equal(keyPage.headers.get('location'),'/login?redirect=/admin');
});

async function withDatabaseOwner(work) {
  await database.exec('RESET ROLE');
  try { return await work(); }
  finally { await database.exec('SET ROLE opentoken_app'); }
}

async function changeAdminRole(userId,role,reason='role_review') {
  const args = role ? ['grant',userId,role,reason] : ['revoke',userId,reason];
  return (await withDatabaseOwner(()=>adminCommand(admin,args))).role;
}

test('trusted role changes are audited and immediately affect the same validated session', async () => {
  const unknown = '30000000-0000-4000-8000-000000000010';
  await assert.rejects(changeAdminRole(unknown,'system_admin'),/confirmed/i);
  await assert.rejects(changeAdminRole(staff,'operator'),/administrator first/i);
  assert.equal(await changeAdminRole(owner,'system_admin','initial_setup'),'system_admin');
  await assert.rejects(changeAdminRole(owner,null,'incident_response'),/last.*administrator/i);
  const ownerLogin = await request('/api/session/login',loginPayload('owner@example.test'));
  const ownerCookie = ownerLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/admin/session',{sessionOverride:ownerCookie})).data.role,'system_admin');
  const consolePage = await fetch(base+'/dashboard',{headers:{cookie:ownerCookie}});
  assert.match(await consolePage.text(),/href="\/admin"/);
  const {data:catalog} = await request('/api/catalog',{sessionOverride:ownerCookie});
  const ownerKey = await request('/api/keys',{method:'POST',sessionOverride:ownerCookie,
    body:{name:'admin-owned gateway key',groupId:catalog.rates[0].groupId,rpm:10}});
  assert.equal(ownerKey.status,201);
  const token = ownerKey.data.secret;
  assert.equal((await request('/v1/models',{session:false,token})).status,200);
  assert.equal((await request('/api/admin/session',{session:false,token})).status,401);

  const login = await request('/api/session/login',loginPayload('staff@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/admin/session',{sessionOverride})).status,403);
  assert.equal(await changeAdminRole(staff,'auditor'),'auditor');
  const allowed = await request('/api/admin/session',{sessionOverride});
  assert.equal(allowed.status,200);
  assert.equal(allowed.data.role,'auditor');
  const page = await fetch(base+'/admin',{headers:{cookie:sessionOverride}});
  assert.equal(page.status,200);
  assert.match(page.headers.get('cache-control'),/no-store/);
  assert.match(await page.text(),/data-admin-entry/);
  assert.equal(await changeAdminRole(staff,'operator'),'operator');
  assert.equal((await request('/api/admin/session',{sessionOverride})).data.role,'operator');
  assert.equal(await changeAdminRole(staff,null),null);
  const denied = await request('/api/admin/session',{sessionOverride});
  assert.equal(denied.status,403);
  assert.equal((await fetch(base+'/admin',{headers:{cookie:sessionOverride}})).status,404);
  assert.equal((await request('/api/dashboard',{sessionOverride})).status,200);

  await assert.rejects(database.query('SELECT * FROM gateway.admin_roles'),{code:'42501'});
  await assert.rejects(database.query('SELECT gateway.set_admin_role($1,$2,$3)',[member,'system_admin','role_review']),{code:'42501'});
  await assert.rejects(database.query('UPDATE gateway.admin_audit_events SET outcome=\'denied\''),{code:'42501'});
  await assert.rejects(database.query('SELECT * FROM gateway.login_events'),{code:'42501'});

  await database.exec('RESET ROLE');
  try {
    const {rows} = await database.query(`SELECT request_id,actor_user_id,action,outcome,reason,details
      FROM gateway.admin_audit_events WHERE request_id IN ($1,$2) ORDER BY occurred_at`,
    [allowed.headers.get('x-request-id'),denied.headers.get('x-request-id')]);
    assert.deepEqual(rows.map(row=>[row.actor_user_id,row.action,row.outcome,row.reason]),[
      [staff,'admin.session','success','granted'],[staff,'admin.session','denied','role_required'],
    ]);
    const {rows:[revocation]} = await database.query(`SELECT actor_db_role, details FROM gateway.admin_audit_events
      WHERE target_user_id=$1 AND action='admin.role_change' AND reason='revoked'`,[staff]);
    assert.ok(revocation.actor_db_role);
    assert.deepEqual(revocation.details,{before:'operator',after:null,requestedReason:'role_review'});
    const {rows:[blocked]} = await database.query(`SELECT outcome,reason,details FROM gateway.admin_audit_events
      WHERE target_user_id=$1 AND action='admin.role_change' AND outcome='denied'`,[owner]);
    assert.equal(blocked.reason,'last_admin');
    assert.deepEqual(blocked.details,{before:'system_admin',requestedRole:null,requestedReason:'incident_response'});
  } finally { await database.exec('SET ROLE opentoken_app'); }
});

test('an inactive Supabase account cannot retain access or count as a backup administrator', async () => {
  const login = await request('/api/session/login',loginPayload('staff@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  await changeAdminRole(staff,'system_admin');
  try {
    await withDatabaseOwner(()=>database.query("UPDATE auth.users SET banned_until=now()+interval '1 hour' WHERE id=$1",[staff]));
    assert.equal((await request('/api/admin/session',{sessionOverride})).status,401);
    await assert.rejects(changeAdminRole(owner,null),/last.*administrator/i);
    await withDatabaseOwner(()=>database.query('UPDATE auth.users SET banned_until=NULL,deleted_at=now() WHERE id=$1',[staff]));
    assert.equal((await request('/api/admin/session',{sessionOverride})).status,401);
    await assert.rejects(changeAdminRole(owner,null),/last.*administrator/i);
  } finally {
    await withDatabaseOwner(()=>database.query('UPDATE auth.users SET banned_until=NULL,deleted_at=NULL WHERE id=$1',[staff]));
    await changeAdminRole(staff,null);
  }
});

test('application login events record outcomes without storing submitted credentials', async () => {
  const accepted = await request('/api/session/login',loginPayload('staff@example.test'));
  const rejected = await request('/api/session/login',loginPayload('staff@example.test','incorrect-fixture-password'));
  const limited = await request('/api/session/login',loginPayload('limited@example.test'));
  assert.deepEqual([accepted.status,rejected.status,limited.status],[200,401,429]);
  await database.exec('RESET ROLE');
  try {
    const {rows} = await database.query(`SELECT * FROM gateway.login_events WHERE request_id IN ($1,$2,$3) ORDER BY occurred_at`,
      [accepted,rejected,limited].map(result=>result.headers.get('x-request-id')));
    assert.deepEqual(rows.map(row=>[row.outcome,row.user_id]),[['success',staff],['failure',null],['rate_limited',null]]);
    assert.equal(rows[0].identifier_digest.length,32);
    assert.deepEqual(rows[0].identifier_digest,rows[1].identifier_digest);
    assert.notDeepEqual(rows[1].identifier_digest,rows[2].identifier_digest);
    assert.doesNotMatch(JSON.stringify(rows),/example\.test|fixture-password|opentoken_session/);
  } finally { await database.exec('SET ROLE opentoken_app'); }
});

test('admin redeem codes are write-once secrets with scoped permissions and atomic operator quotas', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const emails = ['owner','staff','auditor','member','credit-a','credit-b'];
  const sessions = await Promise.all(emails.map(async name=>{
    const loggedIn = await request('/api/session/login',loginPayload(name+'@example.test'));
    assert.equal(loggedIn.status,200);
    return loggedIn.headers.get('set-cookie').split(';')[0];
  }));
  const [ownerSession,operatorSession,auditorSession,ordinarySession,...redeemerSessions] = sessions;
  const endpoint = '/api/admin/redeem-codes';
  const expiresAt = new Date(Date.now()+3_600_000).toISOString();
  const draft = amountUsd=>({amountUsd,expiresAt,operationId:crypto.randomUUID()});
  const issue = (sessionOverride,body)=>request(endpoint,{method:'POST',sessionOverride,body});
  const voidCode = (sessionOverride,id)=>request(endpoint+'/'+id+'/void',{method:'POST',sessionOverride});

  assert.equal((await request(endpoint,{sessionOverride:ordinarySession})).status,403);
  assert.equal((await issue(ordinarySession,draft('1'))).status,403);
  assert.equal((await issue(auditorSession,draft('1'))).status,403);
  assert.equal((await issue(operatorSession,draft('2.01'))).data.error.code,'operator_single_limit');
  assert.equal((await issue(operatorSession,{...draft('1'),expiresAt:'2000-01-01T00:00:00Z'})).status,400);
  const ownerIssued = await issue(ownerSession,draft('5'));
  assert.equal(ownerIssued.status,201);
  const forbiddenVoid = await voidCode(operatorSession,ownerIssued.data.id);
  assert.equal(forbiddenVoid.status,403);
  assert.equal((await voidCode(auditorSession,ownerIssued.data.id)).status,403);
  assert.equal((await voidCode(ordinarySession,ownerIssued.data.id)).status,403);

  const operation = draft('2');
  const duplicateIssue = await Promise.all([issue(operatorSession,operation),issue(operatorSession,operation)]);
  assert.deepEqual(duplicateIssue.map(result=>result.status).sort(),[200,201]);
  const issued = duplicateIssue.find(result=>result.status===201);
  const replay = duplicateIssue.find(result=>result.status===200);
  assert.match(issued.headers.get('cache-control'),/no-store/);
  assert.match(issued.data.code,/^otc_[A-Za-z0-9_-]{32}$/);
  assert.equal(replay.data.id,issued.data.id);
  assert.equal(replay.data.code,undefined);
  assert.equal((await issue(operatorSession,{...operation,amountUsd:'1'})).status,409);
  const competing = await Promise.all([issue(operatorSession,draft('0.75')),issue(operatorSession,draft('0.75'))]);
  assert.deepEqual(competing.map(result=>result.status).sort(),[201,409]);
  const toVoid = competing.find(result=>result.status===201).data;
  assert.equal(competing.find(result=>result.status===409).data.error.code,'operator_daily_limit');
  assert.equal((await voidCode(operatorSession,toVoid.id)).data.status,'voided');
  assert.equal((await voidCode(operatorSession,toVoid.id)).data.status,'voided');
  assert.equal((await issue(operatorSession,draft('0.5'))).data.error.code,'operator_daily_limit');
  const voided = await request(endpoint+'?status=voided',{sessionOverride:operatorSession});
  assert.deepEqual(voided.data.items.map(row=>row.id),[toVoid.id]);
  const operatorList = await request(endpoint,{sessionOverride:operatorSession});
  assert.equal(operatorList.data.items.length,2);
  const auditorList = await request(endpoint,{sessionOverride:auditorSession});
  assert.equal(auditorList.data.items.length,3);
  assert.ok(auditorList.data.items.every(item=>item.issuedBy===null && item.redeemedBy===null));
  assert.doesNotMatch(JSON.stringify(auditorList.data),/otc_|secret_digest|operationId/);
  const auditorPage = await fetch(base+'/admin',{headers:{cookie:auditorSession}});
  const auditorHtml = await auditorPage.text();
  assert.match(auditorHtml,/兑换码管理/);
  assert.doesNotMatch(auditorHtml,/签发兑换码/);
  const ownerPage = await fetch(base+'/admin',{headers:{cookie:ownerSession}});
  assert.match(await ownerPage.text(),/签发兑换码/);
  const redeem = (sessionOverride,code)=>request('/api/redeem',{method:'POST',sessionOverride,body:{code}});
  assert.equal((await redeem(redeemerSessions[0],toVoid.code)).status,404);

  const contenders = await Promise.all(redeemerSessions.map(session=>redeem(session,issued.data.code)));
  assert.deepEqual(contenders.map(result=>result.status).sort(),[200,404]);
  const winner = contenders.findIndex(result=>result.status===200);
  const receipt = contenders[winner].data.receipt;
  const repeat = await redeem(redeemerSessions[winner],issued.data.code);
  assert.equal(repeat.data.replayed,true);
  assert.deepEqual(repeat.data.receipt,receipt);
  assert.equal(repeat.data.wallet.balanceMicros,'2000000');
  assert.equal((await request('/api/dashboard',{sessionOverride:redeemerSessions[1-winner]})).data.balanceMicros,'0');
  const wallet = await request('/api/wallet/entries?kind=redemption',{sessionOverride:redeemerSessions[winner]});
  assert.deepEqual(wallet.data.items.map(row=>[row.id,row.deltaMicros]),[[receipt.id,'2000000']]);
  assert.equal((await voidCode(ownerSession,issued.data.id)).status,409);
  assert.equal((await request(endpoint+'?status=redeemed',{sessionOverride:operatorSession})).data.items[0].receiptId,receipt.id);

  await withDatabaseOwner(async()=>{
    await assert.rejects(redeemCommand(admin,['void',ownerIssued.data.id]),/administrator console/);
    await database.exec(`ALTER TABLE gateway.admin_audit_events ADD CONSTRAINT fixture_block_credit_audit
      CHECK (action<>'redeem.credit') NOT VALID`);
  });
  try {
    const loserSession = redeemerSessions[1-winner];
    assert.equal((await redeem(loserSession,ownerIssued.data.code)).status,500);
    assert.equal((await request('/api/dashboard',{sessionOverride:loserSession})).data.balanceMicros,'0');
    assert.deepEqual((await request('/api/wallet/entries?kind=redemption',{sessionOverride:loserSession})).data.items,[]);
    assert.equal((await request(endpoint+'?status=active',{sessionOverride:ownerSession})).data.items[0].id,ownerIssued.data.id);
  } finally {
    await withDatabaseOwner(()=>database.exec('ALTER TABLE gateway.admin_audit_events DROP CONSTRAINT fixture_block_credit_audit'));
  }

  await withDatabaseOwner(async()=>{
    const {rows} = await database.query(`SELECT request_id,action,actor_user_id,outcome,reason,details FROM gateway.admin_audit_events
      WHERE details->>'codeId'=$1 ORDER BY occurred_at`,[issued.data.id]);
    assert.deepEqual(rows.map(row=>[row.action,row.outcome]),[
      ['redeem.issue','success'],['redeem.credit','success'],['redeem.void','denied'],
    ]);
    assert.equal(rows[0].actor_user_id,staff);
    assert.equal(rows[0].request_id,issued.headers.get('x-request-id'));
    assert.equal(rows[1].details.receiptId,receipt.id);
    assert.equal(rows[1].details.amountMicros,receipt.amountMicros);
    assert.equal(rows[1].actor_user_id,[creditUserA,creditUserB][winner]);
    assert.doesNotMatch(JSON.stringify(rows),/otc_|secret_digest/);
    const {rows:[denial]} = await database.query(`SELECT reason,outcome FROM gateway.admin_audit_events WHERE request_id=$1`,
      [forbiddenVoid.headers.get('x-request-id')]);
    assert.deepEqual(denial,{reason:'forbidden',outcome:'denied'});
    const {rows:[voidAudit]} = await database.query(`SELECT count(*)::int AS count FROM gateway.admin_audit_events
      WHERE action='redeem.void' AND outcome='success' AND details->>'codeId'=$1`,[toVoid.id]);
    assert.equal(voidAudit.count,1);
  });
});

test('mock call settles once, hides the API key and isolates independent users', async () => {
  assert.equal((await request('/api/keys', {session:false})).status, 401);
  assert.equal((await request('/api/session/login',loginPayload('pilot-a@example.test','wrong'))).status,401);
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const { data: catalog } = await request('/api/catalog');
  const { data: start } = await request('/api/dashboard');
  assert.equal(start.balanceMicros,'10000000');
  const key = await request('/api/keys', { method:'POST', body:{name:'integration',groupId:catalog.rates[0].groupId,rpm:20} });
  assert.equal(key.status, 201);
  assert.match(key.headers.get('cache-control'), /no-store/);
  const secret = key.data.secret;
  const { data: keys } = await request('/api/keys');
  assert.equal(keys.items.find(item => item.id === key.data.id).prefix, secret.slice(0,12));
  assert.ok(!JSON.stringify(keys).includes(secret));

  const body = { model:'mock-text', messages:[{role:'user',content:'A local demo'}], max_completion_tokens:128 };
  for (const caps of [{max_tokens:128,max_completion_tokens:128},{max_tokens:129}]) {
    const invalid=await request('/v1/chat/completions',{method:'POST',token:secret,session:false,
      body:{model:body.model,messages:body.messages,...caps}});
    assert.equal(invalid.status,400);
  }
  const retry = crypto.randomUUID();
  const call = request('/v1/chat/completions', {method:'POST',body:{model:body.model,messages:body.messages,max_tokens:128},token:secret,retry,session:false});
  let pending;
  for (let i=0; i<60 && !pending; i++) {
    const {data} = await request('/api/usage?key_id=' + key.data.id);
    pending = data.items.find(row => row.status === 'dispatched');
    if (!pending) await sleep(70);
  }
  assert.ok(pending);
  const during = (await request('/api/dashboard')).data;
  assert.equal(during.balanceMicros, start.balanceMicros);
  assert.equal(during.heldMicros, '2000000');
  assert.equal(during.availableMicros, String(BigInt(start.balanceMicros)-2_000_000n));
  const duplicate = await request('/v1/chat/completions', {method:'POST',body:{...body,stream:false},token:secret,retry,session:false});
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code,'duplicate_request');
  assert.equal(duplicate.data.error.request_id, pending.id);
  const result = await call;
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-request-id'), pending.id);
  const end = (await request('/api/dashboard')).data;
  assert.equal(end.heldMicros, '0');
  assert.equal(end.balanceMicros, String(BigInt(start.balanceMicros)-750_000n));
  const rows = (await request('/api/usage?key_id=' + key.data.id)).data.items;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, pending.id);
  assert.equal(rows[0].status, 'settled');
  assert.equal(rows[0].chargedMicros, '750000');
  assert.equal(rows[0].ledgerDeltaMicros, '-750000');
  const limited = await request('/api/keys', { method:'POST', body:{name:'limited',groupId:catalog.rates[0].groupId,rpm:20,capMicros:'1000000'} });
  const blocked = await request('/v1/chat/completions', {method:'POST',body,token:limited.data.secret,session:false});
  assert.equal(blocked.status,402);
  assert.equal(blocked.data.error.code,'key_budget_exceeded');
  assert.equal((await request('/api/dashboard')).data.heldMicros,'0');
  const otherLogin = await request('/api/session/login',loginPayload('pilot-b@example.test'));
  const sessionOverride = otherLogin.headers.get('set-cookie').split(';')[0];
  assert.deepEqual((await request('/api/keys',{sessionOverride})).data.items,[]);
  assert.deepEqual((await request('/api/usage?request_id='+pending.id,{sessionOverride})).data.items,[]);
  assert.equal((await request('/api/keys/'+key.data.id,{method:'DELETE',sessionOverride})).status,404);
  assert.equal((await request('/api/dashboard',{sessionOverride})).data.balanceMicros,'0');
});

test('compatible upstream settles one debit, releases the remainder and handles missing billing evidence',async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  cookie = login.headers.get('set-cookie').split(';')[0];
  const price = (await request('/api/catalog')).data.rates.find(row=>row.model==='compatible-chat');
  assert.equal(price.upstream,'compatible');
  const key = await request('/api/keys',{method:'POST',body:{name:'provider fixture',groupId:price.groupId,rpm:20}});
  assert.equal(key.status,201);
  const call = content => request('/v1/chat/completions',{method:'POST',token:key.data.secret,session:false,
    retry:crypto.randomUUID(),body:{model:price.model,messages:[{role:'user',content}],max_completion_tokens:16,stream:false}});
  const dashboardBefore = (await request('/api/dashboard')).data;
  const result = await call('fixture success');
  assert.equal(result.status,200);
  const id = result.headers.get('x-request-id');
  const {items:[settled]} = (await request('/api/usage?request_id='+id)).data;
  assert.equal(settled.upstreamRequestId,'fixture-provider-request');
  assert.equal(settled.reservedMicros,'1648');
  assert.equal(settled.chargedMicros,'4');
  assert.equal(settled.releasedMicros,'1644');
  assert.equal(settled.ledgerDeltaMicros,'-4');
  const paid = (await request('/api/dashboard')).data;
  assert.equal(BigInt(dashboardBefore.balanceMicros)-BigInt(paid.balanceMicros),4n);
  assert.equal(paid.heldMicros,dashboardBefore.heldMicros);
  assert.equal(BigInt(paid.availableMicros)-(BigInt(dashboardBefore.availableMicros)-1648n),1644n);
  const rejected = await call('fixture rejection');
  assert.equal(rejected.status,503);
  const {items:[unconfirmed]} = (await request('/api/usage?request_id='+rejected.data.error.request_id)).data;
  assert.equal(unconfirmed.status,'review');
  assert.equal(unconfirmed.releasedMicros,null);
  assert.equal(unconfirmed.ledgerDeltaMicros,null);
  assert.equal((await request('/api/dashboard')).data.heldMicros,'1648');
  const failed = await call('fixture uncertain');
  assert.equal(failed.status,503);
  const {items:[review]} = (await request('/api/usage?request_id='+failed.data.error.request_id)).data;
  assert.equal(review.status,'review');
  assert.equal(review.releasedMicros,null);
  assert.equal(review.ledgerDeltaMicros,null);
  const held = (await request('/api/dashboard')).data;
  assert.equal(held.heldMicros,'3296');
  assert.equal(held.balanceMicros,paid.balanceMicros);
  const logout = await request('/api/session/logout',{method:'POST'});
  assert.equal(logout.status,204);
  assert.match(logout.headers.get('set-cookie'),/Max-Age=0/i);
  cookie = undefined;
  assert.equal((await request('/api/keys')).status,401);
});

test('concurrent requests on separate keys cannot over-reserve a shared wallet', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  cookie = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog');
  const groupId = rates.find(rate=>rate.model==='mock-text').groupId;
  const {data:before} = await request('/api/dashboard');
  const reserved = 2_000_000n;
  const admitted = Number(BigInt(before.availableMicros)/reserved);
  assert.ok(admitted>0 && admitted<6,'Fixture must have a small, positive wallet balance');
  const createKey = (index)=>request('/api/keys',{
    method:'POST',body:{name:'concurrent wallet '+index,groupId,rpm:10},
  });
  const indexes = Array.from({length:admitted+1},(_,index)=>index);
  const keys = [];
  if (process.env.OPENTOKEN_INTEGRATION_TEST_DATABASE_URL) {
    keys.push(...await Promise.all(indexes.map(createKey)));
  } else {
    // PGlite uses one engine behind its socket server. Prepare keys sequentially, then race the wallet calls below.
    for (const index of indexes) keys.push(await createKey(index));
  }
  assert.ok(keys.every(key=>key.status===201),JSON.stringify(keys.filter(key=>key.status!==201)
    .map(key=>({status:key.status,code:key.data?.error?.code}))));
  const calls = keys.map(key=>request('/v1/chat/completions',{method:'POST',token:key.data.secret,session:false,
    body:{model:'mock-text',messages:[{role:'user',content:'Concurrent wallet test'}],max_completion_tokens:128}}));
  const results = await Promise.all(calls);
  assert.equal(results.filter(call=>call.status===200).length,admitted);
  const denied = results.filter(call=>call.status===402);
  assert.equal(denied.length,1);
  assert.equal(denied[0].data.error.code,'insufficient_balance');
  const {data:after} = await request('/api/dashboard');
  assert.equal(after.heldMicros,before.heldMicros);
  assert.equal(BigInt(before.balanceMicros)-BigInt(after.balanceMicros),BigInt(admitted)*750_000n);
});

test('a late authoritative response settles a request moved to review by the scanner', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  cookie = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog');
  const groupId = rates.find(rate=>rate.model==='mock-text').groupId;
  const {data:key} = await request('/api/keys',{method:'POST',body:{name:'delayed response',groupId,rpm:10}});
  const pending = request('/v1/chat/completions',{method:'POST',token:key.secret,session:false,
    body:{model:'mock-text',messages:[{role:'user',content:'Delayed reply'}],max_completion_tokens:128}});
  let dispatched;
  for(let attempt=0;attempt<40&&!dispatched;attempt++){
    const {data} = await request('/api/usage?key_id='+key.id);
    dispatched = data.items.find(row=>row.status==='dispatched');
    if(!dispatched)await sleep(60);
  }
  assert.ok(dispatched);
  await database.query(`UPDATE gateway.usage_requests SET status='review',terminal_reason='dispatch_interrupted'
    WHERE id=$1 AND status='dispatched'`,[dispatched.id]);
  assert.equal((await pending).status,200);
  const {data:{items:[row]}} = await request('/api/usage?request_id='+dispatched.id);
  assert.equal(row.status,'settled');
  assert.equal(row.ledgerDeltaMicros,'-750000');
});

test('only one account can redeem a code and the winner can replay its original receipt', async () => {
  const sessions = await Promise.all(['pilot-a@example.test','pilot-b@example.test'].map(async email => {
    const result = await request('/api/session/login',loginPayload(email));
    assert.equal(result.status,200);
    return result.headers.get('set-cookie').split(';')[0];
  }));
  const useCode = (code,sessionOverride) => request('/api/redeem',{method:'POST',body:{code},sessionOverride});
  assert.equal((await request('/api/redeem',{method:'POST',body:{code:trialCodes.contest},session:false})).status,401);
  const starts = await Promise.all(sessions.map(sessionOverride=>request('/api/dashboard',{sessionOverride})));
  const results = await Promise.all(sessions.map(session=>useCode(trialCodes.contest,session)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,404]);
  const winner = results.findIndex(r=>r.status===200);
  const loser = 1-winner;
  const receipt = results[winner].data;
  assert.equal(receipt.receipt.amountMicros,'3000000');
  assert.equal(receipt.replayed,false);
  assert.equal(BigInt(receipt.wallet.balanceMicros)-BigInt(starts[winner].data.balanceMicros),3_000_000n);
  assert.equal(receipt.wallet.heldMicros,starts[winner].data.heldMicros);
  const replay = await useCode(trialCodes.contest,sessions[winner]);
  assert.deepEqual(replay.data,{...receipt,replayed:true});
  const activities = await Promise.all(sessions.map(sessionOverride=>request('/api/wallet/entries?kind=redemption',{sessionOverride})));
  assert.equal(activities[winner].data.items.filter(item=>item.id===receipt.receipt.id).length,1);
  assert.ok(activities[loser].data.items.every(item=>item.id!==receipt.receipt.id));
  assert.ok(!JSON.stringify(activities).includes(trialCodes.contest));
  assert.equal((await request('/api/dashboard',{sessionOverride:sessions[loser]})).data.balanceMicros,starts[loser].data.balanceMicros);
  for (const code of [trialCodes.expired,trialCodes.voided,'invalid',trialCodes.expired]) {
    const failed = await useCode(code,sessions[loser]);
    assert.equal(failed.status,404);
    assert.deepEqual(failed.data,results[loser].data);
  }
  const limited = await useCode(trialCodes.expired,sessions[loser]);
  assert.equal(limited.status,429);
  assert.ok(Number(limited.headers.get('retry-after'))>0);
});

test('a user with an empty wallet can redeem credit, call the mock model and reconcile the ledger', async () => {
  assert.equal((await fetch(base+'/redeem',{redirect:'manual'})).headers.get('location'),'/login?redirect=/redeem');
  const login = await request('/api/session/login',loginPayload('pilot-c@example.test'));
  assert.equal(login.status,200);
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const page=await fetch(base+'/redeem',{headers:{Cookie:sessionOverride}});
  assert.equal(page.status,200);
  assert.match(await page.text(),/兑换额度/);
  const {data:before} = await request('/api/dashboard',{sessionOverride});
  assert.equal(before.balanceMicros,'0');
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const groupId=rates.find(rate=>rate.model==='mock-text').groupId;
  const key = await request('/api/keys',{method:'POST',sessionOverride,body:{name:'funded trial',groupId,rpm:10}});
  const call = () => request('/v1/chat/completions',{method:'POST',session:false,token:key.data.secret,
    body:{model:'mock-text',messages:[{role:'user',content:'Trial credit fixture'}],max_completion_tokens:128,stream:false}});
  assert.equal((await call()).status,402);
  const credit = await request('/api/redeem',{method:'POST',sessionOverride,body:{code:trialCodes.funding}});
  assert.equal(credit.status,200);
  assert.equal(credit.data.wallet.availableMicros,'3000000');
  const result=await call();
  assert.equal(result.status,200);
  const {data:after} = await request('/api/dashboard',{sessionOverride});
  assert.equal(after.balanceMicros,'2250000');
  assert.equal(after.heldMicros,'0');
  const {data:{items}} = await request('/api/wallet/entries',{sessionOverride});
  assert.deepEqual(items.map(row=>[row.kind,row.deltaMicros]),[['usage','-750000'],['redemption','3000000']]);
  assert.equal(items[0].requestId,result.headers.get('x-request-id'));
  assert.equal(items[1].id,credit.data.receipt.id);
});

for (const disconnect of [false,true]) {
  test(disconnect ? 'disconnected mock stream settles with one ledger debit' : 'mock SSE exposes a hold before one settlement', async () => {
    const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
    const sessionOverride = login.headers.get('set-cookie').split(';')[0];
    const {data:{rates}} = await request('/api/catalog',{sessionOverride});
    const {data:before} = await request('/api/dashboard',{sessionOverride});
    const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
      body:{name:'stream fixture',groupId:rates.find(rate=>rate.model==='mock-text').groupId,rpm:10}});
    const response = await fetch(base+'/v1/chat/completions',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+key.secret,'idempotency-key':crypto.randomUUID()},
      body:JSON.stringify({model:'mock-text',messages:[{role:'user',content:'SSE fixture'}],max_completion_tokens:128,
        stream:true,stream_options:{include_usage:true}})});
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^text\/event-stream/);
    const id = response.headers.get('x-request-id');
    assert.match(id,/^[a-f0-9-]{36}$/);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done,false);
    const {data:during} = await request('/api/dashboard',{sessionOverride});
    assert.equal(BigInt(during.heldMicros)-BigInt(before.heldMicros),2_000_000n);
    if (disconnect) await reader.cancel();
    else {
      const decoder = new TextDecoder();
      let text = decoder.decode(first.value,{stream:true});
      while (!text.includes('data: [DONE]\n\n')) {
        const next = await reader.read();
        assert.equal(next.done,false,'SSE closed before the completion marker');
        text += decoder.decode(next.value,{stream:true});
      }
      const events = (text+decoder.decode()).trim().split('\n\n').map(line=>line.slice('data: '.length));
      assert.equal(events.pop(),'[DONE]');
      const chunks = events.map(line=>JSON.parse(line));
      assert.ok(chunks.every(chunk=>chunk.id===id && chunk.object==='chat.completion.chunk'));
      const content = chunks.flatMap(chunk=>chunk.choices.map(choice=>choice.delta.content).filter(Boolean));
      assert.ok(content.length>1,'response should contain multiple content chunks');
      assert.match(content.join(''),/本地模拟调用已完成/);
      assert.equal(chunks.find(chunk=>chunk.choices[0]?.finish_reason==='stop').id,id);
      assert.deepEqual(chunks.at(-1).choices,[]);
      assert.equal(chunks.at(-1).usage.completion_tokens,48);
    }
    const readUsage = async () => (await request('/api/usage?request_id='+id,{sessionOverride})).data.items[0];
    let row = await readUsage();
    if (disconnect) {
      for (let attempts = 0; row?.status!=='settled' && attempts < 40; attempts++) {
        await sleep(200);
        row = await readUsage();
      }
    } else {
      assert.equal((await reader.read()).done,true);
    }
    assert.equal(row.status,'settled');
    assert.equal(row.reservedMicros,'2000000');
    assert.equal(row.chargedMicros,'750000');
    assert.equal(row.releasedMicros,'1250000');
    const {data:after} = await request('/api/dashboard',{sessionOverride});
    assert.equal(after.heldMicros,before.heldMicros);
    assert.equal(BigInt(before.balanceMicros)-BigInt(after.balanceMicros),750_000n);
    const {data:ledger} = await request('/api/wallet/entries',{sessionOverride});
    assert.deepEqual(ledger.items.filter(entry=>entry.requestId===id).map(entry=>entry.deltaMicros),['-750000']);
  });
}

test('compatible SSE settles from upstream usage and retries cannot charge twice', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const rate = rates.find(item=>item.upstream==='compatible');
  const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'provider SSE fixture',groupId:rate.groupId,rpm:20}});
  const {data:before} = await request('/api/dashboard',{sessionOverride});
  const body = {model:rate.model,messages:[{role:'user',content:'stream success'}],max_completion_tokens:16,
    stream:true,stream_options:{include_usage:true}};
  const retry = crypto.randomUUID();
  const response = await fetch(base+'/v1/chat/completions',{method:'POST',headers:{
    'content-type':'application/json',authorization:'Bearer '+key.secret,'idempotency-key':retry},body:JSON.stringify(body)});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/^text\/event-stream/);
  const id = response.headers.get('x-request-id');
  const {data:held} = await request('/api/dashboard',{sessionOverride});
  assert.equal(BigInt(held.heldMicros)-BigInt(before.heldMicros),1648n);
  const duplicate = await request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,retry,body});
  assert.equal(duplicate.status,409);
  assert.equal(duplicate.data.error.code,'duplicate_request');
  const frames = (await response.text()).trim().split('\n\n').map(frame=>frame.slice(6));
  assert.equal(frames.pop(),'[DONE]');
  const chunks = frames.map(frame=>JSON.parse(frame));
  assert.equal(chunks.flatMap(chunk=>chunk.choices.map(choice=>choice.delta.content ?? '')).join(''),'流式输出');
  assert.ok(chunks.every(chunk=>chunk.id===id && chunk.model===rate.model));
  assert.deepEqual(chunks.at(-1).usage,{prompt_tokens:14,completion_tokens:2,total_tokens:16,
    prompt_tokens_details:{cached_tokens:4}});
  const {data:{items:[settled]}} = await request('/api/usage?request_id='+id,{sessionOverride});
  assert.equal(settled.status,'settled');
  assert.equal(settled.upstreamRequestId,'fixture-provider-request');
  assert.equal(settled.chargedMicros,'4');
  assert.equal(settled.releasedMicros,'1644');
  const {data:after} = await request('/api/dashboard',{sessionOverride});
  assert.equal(after.heldMicros,before.heldMicros);
  assert.equal(BigInt(before.balanceMicros)-BigInt(after.balanceMicros),4n);
});

test('compatible SSE keeps the hold in review when billing evidence is incomplete or exceeds its quote', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const rate = rates.find(item=>item.upstream==='compatible');
  const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'provider SSE review fixture',groupId:rate.groupId,rpm:20}});
  const {data:before} = await request('/api/dashboard',{sessionOverride});
  for (const scenario of ['missing usage','interrupted stream','over budget','unsupported output','malformed terminator']) {
    const response = await fetch(base+'/v1/chat/completions',{method:'POST',headers:{
      'content-type':'application/json',authorization:'Bearer '+key.secret},
      body:JSON.stringify({model:rate.model,messages:[{role:'user',content:scenario}],max_completion_tokens:16,stream:true})});
    assert.equal(response.status,200);
    const text = await response.text();
    assert.match(text,/"code":"billing_review"/);
    assert.ok(!text.includes('[DONE]'));
    const {data:{items:[row]}} = await request('/api/usage?request_id='+response.headers.get('x-request-id'),{sessionOverride});
    assert.equal(row.status,'review');
    assert.equal(row.ledgerDeltaMicros,null);
  }
  const {data:after} = await request('/api/dashboard',{sessionOverride});
  assert.equal(after.balanceMicros,before.balanceMicros);
  assert.equal(BigInt(after.heldMicros)-BigInt(before.heldMicros),8240n);
});

test('compatible SSE drains upstream after the client disconnects and settles once', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const rate = rates.find(item=>item.upstream==='compatible');
  const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'disconnected provider',groupId:rate.groupId,rpm:10}});
  const response = await fetch(base+'/v1/chat/completions',{method:'POST',headers:{
    'content-type':'application/json',authorization:'Bearer '+key.secret},
    body:JSON.stringify({model:rate.model,messages:[{role:'user',content:'client disconnect'}],max_completion_tokens:16,stream:true})});
  assert.equal(response.status,200);
  const id = response.headers.get('x-request-id');
  const reader = response.body.getReader();
  const {value} = await reader.read();
  assert.match(new TextDecoder().decode(value),/"role":"assistant"/);
  await reader.cancel();
  let row;
  for(let attempt=0;attempt<30;attempt++) {
    const {data} = await request('/api/usage?request_id='+id,{sessionOverride});
    row = data.items[0];
    if (row.status==='settled') break;
    await sleep(200);
  }
  assert.equal(row.status,'settled');
  const {data:ledger} = await request('/api/wallet/entries',{sessionOverride});
  assert.deepEqual(ledger.items.filter(entry=>entry.requestId===id).map(entry=>entry.deltaMicros),['-4']);
});

test('additional models use their configured group and rate without crossing key groups', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const rate = rates.find(item=>item.model==='value-chat');
  assert.ok(rate);
  assert.equal(rate.groupName,'用量分组');
  assert.equal(rate.multiplierBps,9000);
  assert.equal(rate.streaming,false);
  const compatible = rates.find(item=>item.model==='compatible-chat');
  assert.equal(compatible.streaming,true);
  const makeKey = async groupId => (await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'routing fixture',groupId,rpm:10}})).data;
  const key = await makeKey(rate.groupId);
  const pilotKey = await makeKey(compatible.groupId);
  const models = await request('/v1/models',{session:false,token:key.secret});
  assert.deepEqual(models.data.data.map(item=>item.id),['value-chat']);
  const call = (token,model,stream=false) => request('/v1/chat/completions',{method:'POST',session:false,token,
    body:{model,messages:[{role:'user',content:'model selection fixture'}],max_completion_tokens:16,stream}});
  assert.equal((await call(key.secret,'compatible-chat')).status,400);
  assert.equal((await call(pilotKey.secret,rate.model)).status,400);
  const notStreaming = await call(key.secret,rate.model,true);
  assert.equal(notStreaming.status,400);
  assert.equal(notStreaming.data.error.code,'stream_not_supported');
  const ok = await call(key.secret,rate.model);
  assert.equal(ok.status,200);
  assert.equal(ok.data.model,'value-chat');
  const {data:{items:[row]}} = await request('/api/usage?request_id='+ok.data.id,{sessionOverride});
  assert.equal(row.chargedMicros,'5');
  assert.equal(row.standardMicros,'6');
  assert.equal((await request('/api/usage?key_id='+key.id,{sessionOverride})).data.items.length,1);

  const publish = async providers => {
    await database.exec('RESET ROLE');
    try { await seed(admin,null,providers); }
    finally { await database.exec('SET ROLE opentoken_app'); }
  };
  const current = resolveLiveUpstreams(upstreamEnv);
  try {
    await publish(current.map(provider=>provider.alias===rate.model ?
      {...provider,groups:provider.groups.map(group=>({...group,multiplierBps:8000}))} : provider));
    assert.ok(!(await request('/api/catalog',{sessionOverride})).data.rates.some(item=>item.model===rate.model));
    assert.deepEqual((await request('/v1/models',{session:false,token:key.secret})).data.data,[]);
    assert.equal((await request('/api/keys',{method:'POST',sessionOverride,
      body:{name:'stale route',groupId:rate.groupId,rpm:10}})).status,400);
    const stale = await call(key.secret,rate.model);
    assert.equal(stale.status,503);
    assert.equal(stale.data.error.code,'seed_config_mismatch');
    const {data:{items:[historic]}} = await request('/api/usage?request_id='+ok.data.id,{sessionOverride});
    assert.equal(historic.chargedMicros,'5');
    assert.equal(historic.ledgerDeltaMicros,'-5');
  } finally {
    await publish(current);
  }
});

test('daily usage trends fill 7 and 30 local days, reconcile charges, and isolate accounts', async () => {
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const sessionOverride = await signIn('pilot-a@example.test');
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const rate = rates.find(item=>item.model==='value-chat');
  const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'trend fixture',groupId:rate.groupId,rpm:10}});
  const call = await request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,
    body:{model:rate.model,messages:[{role:'user',content:'daily trend fixture'}],max_completion_tokens:16}});
  assert.equal(call.status,200);
  const {rows:[past]} = await database.query(`UPDATE gateway.usage_requests
    SET created_at=(date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '8 days'+interval '20 hours'
    WHERE id=$1 RETURNING created_at`,[call.data.id]);
  const utcDay = new Date(past.created_at).toISOString().slice(0,10);
  const shanghaiDay = new Date(new Date(past.created_at).getTime()+8*3_600_000).toISOString().slice(0,10);
  assert.notEqual(utcDay,shanghaiDay);
  const records = async day => (await request('/api/usage?tz=Asia%2FShanghai&fromDay='+day+'&throughDay='+day,{sessionOverride})).data.items;
  assert.deepEqual((await records(shanghaiDay)).map(row=>row.id),[call.data.id]);
  assert.deepEqual(await records(utcDay),[]);
  const trend = (days,tz,session=sessionOverride) => request('/api/usage-trend?days='+days+'&tz='+encodeURIComponent(tz),{sessionOverride:session});
  const utc = await trend(30,'UTC');
  assert.equal(utc.status,200);
  const shanghai = await trend(30,'Asia/Shanghai');
  assert.equal(shanghai.status,200);
  assert.equal(shanghai.data.items.length,30);
  assert.deepEqual(utc.data.items.find(day=>day.date===utcDay),{date:utcDay,requests:1,tokens:'16',chargedMicros:'5'});
  assert.deepEqual(shanghai.data.items.find(day=>day.date===shanghaiDay),
    {date:shanghaiDay,requests:1,tokens:'16',chargedMicros:'5'});
  const seven = await trend(7,'Asia/Shanghai');
  assert.equal(seven.data.items.length,7);
  assert.deepEqual(seven.data.items,shanghai.data.items.slice(-7));
  assert.ok(seven.data.items.some(day=>day.requests===0 && day.tokens==='0' && day.chargedMicros==='0'));
  const {data:dashboard} = await request('/api/dashboard?tz=Asia%2FShanghai',{sessionOverride});
  assert.equal(shanghai.data.items.reduce((sum,day)=>sum+BigInt(day.chargedMicros),0n),BigInt(dashboard.chargedMicros));
  const other = await trend(7,'UTC',await signIn('pilot-b@example.test'));
  assert.equal(other.status,200);
  assert.ok(other.data.items.every(day=>day.requests===0 && day.tokens==='0' && day.chargedMicros==='0'));
  assert.equal((await trend(8,'UTC')).status,400);
  assert.equal((await trend(7,'Invalid/Timezone')).status,400);
});

test('filtered usage trend reconciles every detail page, cached input, held funds and ledger debits',async()=>{
  const login=await request('/api/session/login',loginPayload('usage-report@example.test'));
  const sessionOverride=login.headers.get('set-cookie').split(';')[0];
  const mine=(path,options={})=>request(path,{sessionOverride,...options});
  const credit=await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3600000).toISOString()]));
  assert.equal((await mine('/api/redeem',{method:'POST',body:{code:credit.code}})).status,200);
  const {groupId,model}=(await mine('/api/catalog')).data.rates.find(r=>r.model==='compatible-chat');
  const makeKey=async name=>(await mine('/api/keys',{method:'POST',body:{name,groupId,rpm:60}})).data;
  const key=await makeKey('report'),otherKey=await makeKey('separate key');
  const call=(key,model,content)=>request('/v1/chat/completions',{method:'POST',token:key.secret,session:false,
    body:{model,messages:[{role:'user',content}],max_completion_tokens:16}});
  for(let i=0;i<21;i++) assert.equal((await call(key,model,'report fixture')).status,200);
  assert.equal((await call(key,model,'fixture uncertain')).status,503);
  assert.equal((await call(otherKey,model,'separate key')).status,200);
  assert.equal((await call(key,'mock-text','separate model')).status,200);
  // Shanghai midnight has different UTC and local dates. Identical timestamps exercise the cursor tie-breaker.
  await database.query("UPDATE gateway.usage_requests SET created_at='2025-03-04 20:00:00Z' WHERE key_id IN ($1,$2)",[key.id,otherKey.id]);
  const params={key_id:key.id,model,fromDay:'2025-03-05',throughDay:'2025-03-05',tz:'Asia/Shanghai',trend:'1'};
  const report=async change=>{
    const result=await mine('/api/usage?'+new URLSearchParams({...params,...change}));
    assert.equal(result.status,200);
    return result.data;
  };
  const first=await report({});
  assert.equal(first.items.length,20);
  const second=await report({cursor:first.nextCursor});
  assert.equal(second.items.length,2);
  assert.equal(second.nextCursor,null);
  assert.deepEqual(first.days,second.days);
  const rows=[...first.items,...second.items],paid=rows.filter(r=>r.status==='settled');
  assert.equal(new Set(rows.map(r=>r.id)).size,22);
  assert.ok(rows.every(r=>r.model===model && r.keyId===key.id));
  const sum=field=>String(paid.reduce((n,r)=>n+BigInt(r[field]),0n));
  const [day]=first.days;
  assert.equal(first.days.length,1);
  assert.deepEqual(day,{date:'2025-03-05',requests:22,inputTokens:sum('inputTokens'),cachedTokens:sum('cachedTokens'),
    outputTokens:sum('outputTokens'),tokens:'336',chargedMicros:sum('chargedMicros'),heldMicros:'1648'});
  assert.deepEqual([day.inputTokens,day.cachedTokens,day.outputTokens,day.chargedMicros],['294','84','42','84']);
  const review=rows.find(r=>r.status==='review');
  assert.deepEqual([review.reservedMicros,review.chargedMicros,review.releasedMicros,review.ledgerDeltaMicros],['1648',null,null,null]);
  assert.equal((await mine('/api/dashboard')).data.heldMicros,day.heldMicros);
  const entries=new Map();
  let cursor='';
  do {
    const {data}=await mine('/api/wallet/entries?kind=usage'+(cursor?'&cursor='+cursor:''));
    data.items.forEach(e=>entries.set(e.requestId,e.deltaMicros));
    cursor=data.nextCursor;
  }while(cursor);
  for(const r of paid) assert.equal(entries.get(r.id),String(-BigInt(r.chargedMicros)));
  assert.ok(!entries.has(review.id));
  const reviewed=await report({status:'review'}),settled=await report({status:'settled'});
  assert.deepEqual(reviewed.items.map(r=>r.id),[review.id]);
  assert.deepEqual([reviewed.days[0].requests,reviewed.days[0].tokens,reviewed.days[0].chargedMicros,reviewed.days[0].heldMicros],[1,'0','0','1648']);
  assert.deepEqual([settled.days[0].requests,settled.days[0].heldMicros],[21,'0']);
  assert.equal((await report({model:'mock-text'})).days[0].requests,1);
  assert.equal((await report({key_id:otherKey.id})).days[0].requests,1);
  assert.deepEqual((await report({tz:'UTC'})),{items:[],nextCursor:null,days:[]});
  assert.equal((await report({tz:'UTC',fromDay:'2025-03-04',throughDay:'2025-03-04'})).days[0].date,'2025-03-04');
  assert.deepEqual((await report({request_id:review.id})).days,reviewed.days);
  assert.deepEqual((await mine('/api/usage/models')).data.models,[model,'mock-text'].sort());
  const otherLogin=await request('/api/session/login',loginPayload('audit-credit@example.test'));
  const other={sessionOverride:otherLogin.headers.get('set-cookie').split(';')[0]};
  assert.deepEqual((await request('/api/usage?'+new URLSearchParams(params),other)).data,{items:[],nextCursor:null,days:[]});
  assert.deepEqual((await request('/api/usage/models',other)).data.models,[]);
  await database.query("UPDATE gateway.usage_requests SET created_at=created_at-interval '1 day' WHERE id=$1",[paid[0].id]);
  const spanning=await report({fromDay:'2025-03-04'});
  assert.deepEqual(spanning.days.map(d=>[d.date,d.requests,d.tokens,d.chargedMicros,d.heldMicros]),[
    ['2025-03-04',1,'16','4','0'],['2025-03-05',21,'320','80','1648'],
  ]);
});

test('dashboard model costs and recent bills reconcile to usage for the selected local days',async()=>{
  const login=await request('/api/session/login',loginPayload('cost-sources@example.test'));
  const sessionOverride=login.headers.get('set-cookie').split(';')[0];
  const mine=(path,options={})=>request(path,{sessionOverride,...options});
  const tz='Asia/Shanghai';
  const sources=async days=>{
    const r=await mine('/api/usage-trend?'+new URLSearchParams({tz,days,sources:'1'}));
    assert.equal(r.status,200);return r.data;
  };
  const empty=await sources(7);
  assert.deepEqual(empty.models,[]);assert.deepEqual(empty.recent,[]);
  assert.ok(empty.items.every(d=>d.requests===0 && d.chargedMicros==='0'));
  const credit=await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3600000).toISOString()]));
  assert.equal((await mine('/api/redeem',{method:'POST',body:{code:credit.code}})).status,200);
  const price=(await mine('/api/catalog')).data.rates.find(r=>r.model==='compatible-chat');
  const key=(await mine('/api/keys',{method:'POST',body:{name:'cost sources',rpm:20,groupId:price.groupId}})).data;
  const call=(model,content,max_completion_tokens)=>request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,
    body:{model,messages:[{role:'user',content}],max_completion_tokens}});
  const mock=await call('mock-text','cost sources',128);
  assert.equal(mock.status,200);
  await database.query("UPDATE gateway.usage_requests SET created_at=now()-interval '9 days' WHERE id=$1",[mock.data.id]);
  for(let i=0;i<4;i++) assert.equal((await call(price.model,'report fixture',16)).status,200);
  const pending=await call(price.model,'fixture uncertain',16);
  assert.equal(pending.status,503);
  const seven=await sources(7),month=await sources(30);
  assert.deepEqual(seven.models.map(r=>r.model),[price.model]);
  assert.deepEqual(month.models.map(r=>r.model),['mock-text',price.model]);
  const {items:ledger}=(await mine('/api/wallet/entries?kind=usage')).data;
  const debits=new Map(ledger.map(r=>[r.requestId,r.deltaMicros]));
  for(const report of [seven,month]){
    const range={fromDay:report.items[0].date,throughDay:report.items.at(-1).date,tz};
    const details=(await mine('/api/usage?'+new URLSearchParams(range))).data.items;
    assert.deepEqual(report.recent.map(r=>r.id),details.slice(0,5).map(r=>r.id));
    assert.equal(report.recent[0].id,pending.data.error.request_id);
    assert.equal(report.recent[0].chargedMicros,null);
    for(const metric of ['requests','tokens','chargedMicros']){
      const sum=rows=>rows.reduce((n,r)=>n+BigInt(r[metric]),0n);
      assert.equal(sum(report.models),sum(report.items));
    }
    for(const model of report.models){
      const detail=(await mine('/api/usage?'+new URLSearchParams({...range,model:model.model,trend:'1'}))).data;
      assert.equal(detail.items.length,model.requests);
      for(const metric of ['tokens','inputTokens','cachedTokens','outputTokens','chargedMicros','heldMicros']){
        assert.equal(detail.days.reduce((n,d)=>n+BigInt(d[metric]),0n),BigInt(model[metric]));
      }
      assert.equal(detail.items.reduce((n,r)=>n-BigInt(debits.get(r.id)??'0'),0n),BigInt(model.chargedMicros));
    }
  }
  assert.deepEqual(seven.models[0],{model:price.model,requests:5,inputTokens:'56',cachedTokens:'16',outputTokens:'8',
    tokens:'64',chargedMicros:'16',heldMicros:'1648'});
  assert.equal(month.models[0].chargedMicros,'750000');
  assert.equal(month.recent.length,5);
});

test('dashboard call metrics reconcile hourly and daily buckets to individual durations and usage',async()=>{
  const signIn=async email=>(await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const sessionOverride=await signIn('call-metrics@example.test');
  const mine=(path,options={})=>request(path,{sessionOverride,...options});
  const report=async(granularity,tz,days=7)=>{
    const r=await mine('/api/usage-trend?'+new URLSearchParams({granularity,tz,days,sources:'1'}));
    assert.equal(r.status,200);return r.data;
  };
  const empty=await report('hour','UTC');
  assert.ok(empty.buckets.length>=144);
  assert.ok(empty.buckets.every(b=>b.requests===0 && b.rpm===0 && b.tpm===0 && b.averageMs===null && b.timedRequests===0));
  assert.equal((await mine('/api/usage-trend?granularity=minute')).status,400);

  const credit=await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3600000).toISOString()]));
  await mine('/api/redeem',{method:'POST',body:{code:credit.code}});
  const rate=(await mine('/api/catalog')).data.rates.find(r=>r.model==='compatible-chat');
  const {data:key}=await mine('/api/keys',{method:'POST',body:{name:'metrics fixture',rpm:20,groupId:rate.groupId}});
  const midnight=new Date();
  midnight.setUTCDate(midnight.getUTCDate()-2);
  midnight.setUTCHours(16,0,0,0); // Shanghai local midnight.
  const timestamp=minutes=>new Date(midnight.getTime()+minutes*60000).toISOString();
  let settledId;
  for(const [offset,duration,review] of [[-1,320,false],[-30,0,false],[-12,null,false],[0,null,true]]){
    const r=await request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,
      body:{model:rate.model,messages:[{role:'user',content:review?'fixture uncertain':'metrics fixture'}],max_completion_tokens:16}});
    assert.equal(r.status,review?503:200);
    const id=review?r.data.error.request_id:r.data.id;
    if(!review) settledId=id;
    await database.query('UPDATE gateway.usage_requests SET created_at=$2,duration_ms=$3 WHERE id=$1',[id,timestamp(offset),duration]);
  }
  await database.query(`INSERT INTO gateway.usage_requests(user_id,key_id,group_id,model_id,rate_id,upstream_model_snapshot,
    reserved_micros,status,created_at,finalized_at,terminal_reason)
    SELECT user_id,key_id,group_id,model_id,rate_id,upstream_model_snapshot,0,'released',$2::timestamptz,$2,'upstream_rejected'
    FROM gateway.usage_requests WHERE id=$1`,[settledId,timestamp(1)]);
  const details=(await mine('/api/usage?key_id='+key.id)).data.items;
  assert.deepEqual(details.map(r=>r.status),['released','review','settled','settled','settled']);
  for(const [tz,days] of [['UTC',7],['Asia/Shanghai',30],['Asia/Kathmandu',7]]){
    for(const grain of ['day','hour']){
      const {items,buckets}=await report(grain,tz,days);
      assert.equal(items.length,days);
      assert.equal(buckets.reduce((sum,b)=>sum+b.requests,0),details.length);
      for(const b of buckets.filter(b=>b.requests)){
        const start=Date.parse(b.start),end=Date.parse(b.end);
        const rows=details.filter(r=>Date.parse(r.createdAt)>=start && Date.parse(r.createdAt)<end);
        const paid=rows.filter(r=>r.status==='settled');
        const tokens=paid.reduce((sum,r)=>sum+r.inputTokens+r.outputTokens,0);
        const durations=paid.map(r=>r.durationMs).filter(ms=>ms!==null);
        assert.equal(b.requests,rows.length);assert.equal(b.tokens,String(tokens));
        assert.equal(b.chargedMicros,String(paid.reduce((sum,r)=>sum+BigInt(r.chargedMicros),0n)));
        assert.equal(b.timedRequests,durations.length);
        assert.equal(b.averageMs,durations.length?durations.reduce((sum,ms)=>sum+ms,0)/durations.length:null);
        const minutes=(end-start)/60000;
        assert.ok(Math.abs(b.rpm-rows.length/minutes)<1e-10);
        assert.ok(Math.abs(b.tpm-tokens/minutes)<1e-10);
      }
      for(const day of items){
        const same=buckets.filter(b=>b.date===day.date);
        assert.equal(same.reduce((sum,b)=>sum+b.requests,0),day.requests);
        assert.equal(same.reduce((sum,b)=>sum+BigInt(b.tokens),0n),BigInt(day.tokens));
      }
      if(tz==='Asia/Shanghai' && grain==='hour'){
        const busy=buckets.filter(b=>b.requests);
        assert.equal(busy.length,2);assert.notEqual(busy[0].date,busy[1].date);
        assert.deepEqual(busy.map(b=>[b.requests,b.timedRequests,b.averageMs]),[[3,2,160],[2,0,null]]);
      }
    }
  }
  const other=await signIn('pilot-b@example.test');
  const foreign=await request('/api/usage-trend?days=7&tz=UTC&granularity=hour',{sessionOverride:other});
  const theirDetail=await request('/api/usage?key_id='+key.id,{sessionOverride:other});
  assert.deepEqual(theirDetail.data.items,[]);
  assert.ok(foreign.data.buckets.every(b=>b.requests===0));
});

async function stripeEvent(type,object,{id='evt_'+crypto.randomUUID().replaceAll('-',''),live=false,valid=true}={}) {
  const timestamp = Math.floor(Date.now()/1000);
  const payload = JSON.stringify({id,type,object:'event',livemode:live,created:timestamp,data:{object}});
  const signature = createHmac('sha256',valid?'whsec_fixture':'invalid_secret').update(timestamp+'.'+payload).digest('hex');
  const response = await fetch(base+'/api/stripe/webhook',{method:'POST',body:payload,headers:{
    'content-type':'application/json','stripe-signature':'t='+timestamp+',v1='+signature,
  }});
  return response.status;
}

async function enableStripeFixture() {
  const {rows:[{marked}]} = await database.query('SELECT EXISTS(SELECT 1 FROM gateway.stripe_sandbox) AS marked');
  if (marked) return;
  await database.exec('RESET ROLE');
  try {
    const {rows:[{fixtures}]} = await database.query("SELECT EXISTS (SELECT 1 FROM gateway.usage_requests WHERE upstream_model_snapshot='vendor/text-model') AS fixtures");
    if (fixtures) {
      await assert.rejects(enableStripeSandbox(admin),/separate database/);
      // All earlier upstream requests were fixtures. Simulate a dedicated database for the payment tests.
      await database.query('INSERT INTO gateway.stripe_sandbox(enabled) VALUES(true)');
    } else {
      await enableStripeSandbox(admin);
    }
  } finally { await database.exec('SET ROLE opentoken_app'); }
}

test('pricing settings atomically fill gaps and separate environmental quotes from retail rates',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  const login=await request('/api/session/login',loginPayload('owner@example.test'));
  const sessionOverride=login.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  const read=async()=>(await request('/api/admin/pricing',{sessionOverride})).data;
  const page=await read();
  const post=rates=>request('/api/admin/pricing',{sessionOverride,method:'POST',body:{rates,expectedVersion:page.version,reason:'compare supplier prices'}});
  const model='pricing-fill';
  const created=await request('/api/admin/models/create',{sessionOverride,method:'POST',body:{code:model,maxContextTokens:8192,maxOutputTokens:128}});
  assert.equal(created.status,201);
  const rates=async code=>(await read()).models.find(m=>m.code===code).rates;
  assert.equal((await rates(model)).length,0);
  const edit={model,group:'pilot',expectedRateId:null,environment:false,inputUsd:'2',cachedUsd:'0.04',outputUsd:'8',multiplierBps:10000};
  const env={...edit,model:'value-chat',group:'value',environment:true,expectedRateId:(await rates('value-chat')).find(r=>!r.closedAt).id};
  assert.equal((await post([edit,{...env,expectedRateId:crypto.randomUUID()}])).status,409);
  assert.equal((await rates(model)).length,0);
  assert.equal((await post([edit,env])).status,200);
  assert.equal((await rates(model))[0].cacheMicros,'40000');
  assert.equal((await post([env])).status,409);
  const catalog=async()=>(await request('/api/catalog',{sessionOverride})).data.rates.find(r=>r.model==='value-chat');
  assert.equal((await catalog()).inputMicros,'2000000');
  assert.equal((await read()).quotes.find(q=>q.model==='value-chat').inputMicros,'300000');
  await withDatabaseOwner(()=>seed(admin,'owner@example.test',resolveLiveUpstreams(upstreamEnv)));
  assert.equal((await catalog()).inputMicros,'2000000');
  assert.equal((await post([{...env,expectedRateId:(await rates('value-chat')).find(r=>!r.closedAt).id,
    inputUsd:'0.30',cachedUsd:'0.06',outputUsd:'0.90',multiplierBps:9000}])).status,200);
  assert.equal((await catalog()).inputMicros,'300000');
});

test('model runtime profiles preserve output limits, usage and idempotency across updates',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const signed=async email=>{
    const response=await request('/api/session/login',loginPayload(email));
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  };
  const root=await signed('owner@example.test');
  const operator=await signed('staff@example.test');
  const account='runtime@example.test';
  await withDatabaseOwner(()=>seed(admin,account,resolveLiveUpstreams(upstreamEnv)));
  const user=await signed(account);
  const path='/api/admin/model-runtime';
  const current=await request(path,{sessionOverride:root});
  assert.equal(current.status,200);
  const model=current.data.items.find(item=>item.code==='compatible-chat');
  const mock=current.data.items.find(item=>item.code==='mock-text');
  assert.equal((await request(path,{sessionOverride:operator})).data.canWrite,false);
  assert.equal((await request(path,{sessionOverride:user})).status,403);
  const basic={defaultOutput:9,heartbeatSeconds:null,adapter:'inherit',tokenField:'max_completion_tokens',
    reasoning:'inherit',parameters:{temperature:0.35}};
  const publish=(settings,expectedVersion=model.version,sessionOverride=root,modelId=model.id)=>request(path,{
    method:'POST',sessionOverride,body:{modelId,expectedVersion,settings,reason:'Isolated model profile'}
  });
  assert.equal((await publish(basic,model.version,operator)).status,403);
  const olderRoot=root.split('; ').filter(c=>!c.startsWith('opentoken_admin_')).join('; ');
  assert.equal((await publish(basic,model.version,olderRoot)).status,403);
  assert.equal((await publish(basic,mock.version,root,mock.id)).data.error.code,'model_runtime_mock');
  const one=await publish(basic);
  assert.equal(one.status,200,JSON.stringify(one.data));
  assert.equal((await publish(basic)).status,409);
  const group=(await request('/api/catalog',{sessionOverride:user})).data.rates.find(row=>row.model===model.code).groupId;
  const key=await request('/api/keys',{sessionOverride:user,method:'POST',body:{name:'model runtime profile',groupId:group,rpm:20}});
  assert.equal(key.status,201);
  const body=content=>({model:model.code,messages:[{role:'user',content}]});
  const run=(content,retry=crypto.randomUUID(),extra={})=>request('/v1/chat/completions',{method:'POST',session:false,
    token:key.data.secret,retry,body:{...body(content),...extra}});
  const retry=crypto.randomUUID();
  const plain=await run('runtime-plain',retry);
  assert.equal(plain.status,200,JSON.stringify(plain.data));
  const first=plain.headers.get('x-request-id');
  const verifyBill=async(id,limit,revision)=>{
    const use=(await request('/api/usage?request_id='+id,{sessionOverride:user})).data.items[0];
    assert.equal(use.status,'settled');
    assert.deepEqual([use.chargedMicros,use.ledgerDeltaMicros],['4','-4']);
    assert.equal(BigInt(use.reservedMicros)-BigInt(use.releasedMicros),4n);
    const {rows:[row]}=await database.query('SELECT output_limit_snapshot,model_runtime_version,reserved_tokens,output_tokens FROM gateway.usage_requests WHERE id=$1',[id]);
    assert.deepEqual(row,{output_limit_snapshot:limit,model_runtime_version:revision,reserved_tokens:8192+limit,output_tokens:2});
  };
  await verifyBill(first,9,one.data.version);
  const over=await run('runtime-over');
  assert.equal(over.status,503);
  assert.equal(over.data.error.code,'billing_review');
  const pending=(await request('/api/usage?request_id='+over.data.error.request_id,{sessionOverride:user})).data.items[0];
  assert.equal(pending.status,'review');
  assert.equal(pending.ledgerDeltaMicros,null);
  await withDatabaseOwner(()=>database.query(
    "SELECT gateway.resolve_billing_request($1,'release','qa-model-runtime','fixture exceeds its output limit',null,null,null)",
    [over.data.error.request_id]));

  const thinking={...basic,defaultOutput:11,heartbeatSeconds:1,adapter:'deepseek',tokenField:'max_tokens',reasoning:'high'};
  const two=await publish(thinking,one.data.version);
  assert.equal(two.status,200);
  const conflict=await run('runtime-plain',retry);
  assert.equal(conflict.data.error.code,'duplicate_request');
  assert.equal((await run('runtime-plain',retry,{max_tokens:9})).data.error.code,'idempotency_conflict');
  const stream=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+key.data.secret,'Idempotency-Key':crypto.randomUUID()
  },body:JSON.stringify({...body('runtime-thinking'),max_tokens:16,stream:true,stream_options:{include_usage:true}})});
  assert.equal(stream.status,200);
  const id=stream.headers.get('x-request-id');
  const three=await publish({...basic,defaultOutput:7},two.data.version);
  assert.equal(three.status,200);
  const raw=await stream.text();
  assert.match(raw,/: keep-alive\n\n/);
  assert.match(raw,/"completion_tokens":2/);
  assert.match(raw,/data: \[DONE\]/);
  assert.doesNotMatch(raw,/fixture internal reasoning/);
  await verifyBill(id,16,two.data.version);
  const audit=(await request('/api/admin/operation-logs?action=model.runtime_publish',{sessionOverride:root})).data.items;
  assert.ok(audit.some(item=>item.details.revision===three.data.version&&item.details.modelId===model.id));
  const reset={defaultOutput:null,heartbeatSeconds:null,adapter:'inherit',tokenField:'inherit',reasoning:'inherit',parameters:{}};
  assert.equal((await publish(reset,three.data.version)).status,200);
});


test('monitor reconciles request metrics and traces alerts without changing accounting or audit history',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const email='monitoring@example.test';
  await withDatabaseOwner(()=>seed(admin,email,[]));
  const signIn=async name=>{
    const response=await request('/api/session/login',loginPayload(name));
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  };
  const [root,operator,user]=await Promise.all(['owner@example.test','staff@example.test',email].map(signIn));
  const overview='/api/admin/monitor?days=7&tz=UTC',alerts='/api/admin/monitor/billing-alerts';
  const read=(url,sessionOverride=root)=>request(url,{sessionOverride});
  const scan=(sessionOverride=root)=>request(alerts+'/scan',{method:'POST',sessionOverride});
  assert.equal((await read(overview,user)).status,403);
  assert.equal((await read(overview,operator)).data.canSeeAlerts,false);
  assert.equal((await read(alerts,operator)).status,403);
  assert.equal((await scan(operator)).status,403);
  const expired=root.split('; ').filter(c=>!c.startsWith('opentoken_admin_')).join('; ');
  assert.equal((await scan(expired)).status,403);

  const catalog=(await read('/api/catalog',user)).data.rates;
  const group=catalog.find(row=>row.model==='compatible-chat').groupId;
  const key=await request('/api/keys',{method:'POST',sessionOverride:user,body:{name:'monitor fixture',groupId:group,rpm:20}});
  assert.equal(key.status,201);
  const call=(model,content)=>request('/v1/chat/completions',{method:'POST',session:false,token:key.data.secret,
    body:{model,messages:[{role:'user',content}],max_completion_tokens:16}});
  const ok=await call('mock-text','monitor success');
  const failed=await call('compatible-chat','fixture rejection');
  assert.equal(ok.status,200);
  assert.equal(failed.status,503);
  const goodId=ok.headers.get('x-request-id'),issueId=failed.data.error.request_id;
  const [good,bad]=await Promise.all([goodId,issueId].map(async id=>(await read('/api/usage?request_id='+id,user)).data.items[0]));
  assert.deepEqual([good.executionOutcome,good.status,bad.executionOutcome,bad.status],['success','settled','error','review']);
  assert.ok(good.durationMs>0&&bad.durationMs>0);
  assert.equal(bad.ledgerDeltaMicros,null);
  await withDatabaseOwner(()=>database.query("UPDATE gateway.usage_requests SET updated_at=now()-interval '16 min' WHERE id=$1",[issueId]));
  const report=(await read(overview)).data;
  const {rows}=await database.query(`SELECT status,execution_outcome,terminal_reason,duration_ms,charged_micros::text
    FROM gateway.usage_requests WHERE created_at>=$1::date::timestamp AT TIME ZONE 'UTC' AND created_at<$2`,
    [report.fromDay,report.asOf]);
  const successes=rows.filter(r=>r.execution_outcome==='success'||(!r.execution_outcome&&r.status==='settled'&&r.duration_ms!=null));
  const reasons=['upstream_rejected','upstream_uncertain','release_uncertain','usage_outside_quote','settlement_uncertain'];
  const errors=rows.filter(r=>r.execution_outcome==='error'||(!r.execution_outcome&&r.status!=='settled'&&reasons.includes(r.terminal_reason)));
  const measured=[...successes,...errors].map(r=>r.duration_ms).filter(ms=>ms!==null).sort((a,b)=>a-b);
  assert.deepEqual(report.totals,{requests:rows.length,successes:successes.length,errors:errors.length,
    unknown:rows.length-successes.length-errors.length,settled:rows.filter(r=>r.status==='settled').length,
    released:rows.filter(r=>r.status==='released').length,review:rows.filter(r=>r.status==='review').length,
    chargedMicros:rows.filter(r=>r.status==='settled').reduce((sum,r)=>sum+BigInt(r.charged_micros),0n).toString(),
    timed:measured.length,averageMs:Math.round(measured.reduce((sum,n)=>sum+n,0)/measured.length),
    p95Ms:measured[Math.ceil(measured.length*.95)-1]});
  for(const field of ['requests','successes','errors','review','timed'])assert.equal(report.series.reduce((sum,r)=>sum+r[field],0),report.totals[field]);

  const keyWallet=()=>withDatabaseOwner(async()=>(await database.query(`SELECT
    (SELECT to_jsonb(w) FROM gateway.wallets w WHERE user_id=u.user_id) wallet,
    (SELECT to_jsonb(k) FROM gateway.api_keys k WHERE id=u.key_id) key,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM gateway.wallet_entries e WHERE user_id=u.user_id) entries,
    to_jsonb(u) request,
    (SELECT jsonb_agg(request_id ORDER BY request_id) FROM gateway.admin_audit_events WHERE action NOT IN ('billing.alert_scan','operations.purge')) audit
    FROM gateway.usage_requests u WHERE u.id=$1`,[issueId])).rows[0]);
  const originalOperations=(await read('/api/admin/operations')).data;
  const retention=await request('/api/admin/operations',{sessionOverride:root,method:'POST',body:{
    action:'publish',expectedVersion:originalOperations.version,settings:{...originalOperations.settings,retentionDays:30},
    reason:'Monitor fixture login retention'
  }});
  assert.equal(retention.status,200,JSON.stringify(retention.data));
  const state=await keyWallet();
  const scanned=await scan();
  assert.equal(scanned.status,200,JSON.stringify(scanned.data));
  assert.deepEqual(await keyWallet(),state);
  const tracking=()=>read(alerts+'?entity='+issueId);
  const flagged=(await tracking()).data;
  assert.equal(flagged.items.length,1);
  assert.deepEqual([flagged.items[0].kind,flagged.items[0].request.id,flagged.items[0].request.ledgerDeltaMicros],['review_stale',issueId,null]);
  const trace=(await read('/api/admin/operation-logs?requestId='+scanned.data.requestId)).data.items[0];
  assert.equal(trace.action,'billing.alert_scan');
  assert.equal(trace.details.openAlerts,scanned.data.openAlerts);

  const old=crypto.randomUUID();
  await withDatabaseOwner(()=>database.query(`INSERT INTO gateway.login_events(request_id,identifier_digest,outcome,occurred_at)
    VALUES($1,decode(repeat('ab',32),'hex'),'failure',now()-interval '4000 days')`,[old]));
  const operations=(await read('/api/admin/operations')).data;
  const purge=await request('/api/admin/operations',{sessionOverride:root,method:'POST',
    body:{expectedVersion:operations.version,action:'purge',reason:'Monitor log retention isolation'}});
  assert.equal(purge.status,200,JSON.stringify(purge.data));
  assert.ok(purge.data.removed>=1);
  assert.deepEqual(await keyWallet(),state);
  assert.deepEqual((await tracking()).data,flagged);
  await withDatabaseOwner(()=>database.query("SELECT gateway.resolve_billing_request($1,'release','monitor-fixture','verified fixture',null,null,null)",[issueId]));
  const corrected=(await read('/api/usage?request_id='+issueId,user)).data.items[0];
  assert.equal(corrected.status,'released');
  assert.equal(corrected.executionOutcome,'error');
  assert.equal(corrected.durationMs,bad.durationMs);
  assert.equal((await scan()).status,200);
  assert.equal((await tracking()).data.items.length,0);
  const completed=(await read(alerts+'?state=resolved&entity='+issueId)).data.items[0];
  assert.ok(completed.resolvedAt);
  assert.equal(completed.request.resolution,'release');

  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL});
    try{
      for(const width of [1360,390]){
        const ctx=await browser.newContext({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
        try{
          assert.equal((await ctx.request.post(base+'/api/session/login',{headers:{origin:base},data:loginPayload('owner@example.test').body})).status(),200);
          const page=await ctx.newPage();
          await page.goto(base+'/admin/monitor');
          await page.getByRole('heading',{name:'全站请求性能',exact:true}).waitFor();
          await page.getByText('查看全站按日明细',{exact:true}).click();
          await page.getByRole('table',{name:'全站请求按日明细'}).waitFor();
          await page.getByLabel('告警状态').selectOption('resolved');
          await page.getByLabel('对象 UUID').fill(issueId);
          await page.getByRole('button',{name:'查询告警',exact:true}).click();
          const row=page.getByRole('table',{name:'账务告警记录'}).locator('tbody tr').filter({hasText:issueId});
          await row.getByRole('button',{name:'查看告警'}).click();
          const drawer=page.getByRole('dialog',{name:'账务告警详情'});
          await drawer.getByRole('heading',{name:'关联请求'}).waitFor();
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
            [...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)));
        }finally{await ctx.close();}
      }
    }finally{await browser.close();}
  }
  const restoredOperations=await request('/api/admin/operations',{sessionOverride:root,method:'POST',body:{
    action:'publish',expectedVersion:operations.version,settings:originalOperations.settings,reason:'Restore fixture login retention'
  }});
  assert.equal(restoredOperations.status,200);
});

test('managed channel lifecycle preserves one route and the billing snapshot', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const logins = await Promise.all(['owner','staff','channel'].map(name=>request('/api/session/login',loginPayload(name+'@example.test'))));
  const [adminCookie,operatorCookie,userCookie] = logins.map(login=>{
    assert.equal(login.status,200);
    return login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  });
  const channelPage = (cookie)=>fetch(base+'/admin/channels',{headers:{cookie}});
  assert.equal((await channelPage(userCookie)).status,404);
  assert.match(await (await channelPage(adminCookie)).text(),/渠道管理/);
  const expires = new Date(Date.now()+3_600_000).toISOString();
  const funding = await withDatabaseOwner(async()=>{
    await database.exec(`INSERT INTO gateway.models(code,upstream_model,max_context_tokens,max_output_tokens)
      VALUES ('managed-chat','vendor/managed',8192,128);
      INSERT INTO gateway.model_rates(model_id,group_id,input_micros_per_mtok,cached_input_micros_per_mtok,output_micros_per_mtok,multiplier_bps)
      SELECT m.id,g.id,200000,40000,600000,10000 FROM gateway.models m CROSS JOIN gateway.pricing_groups g
      WHERE m.code='managed-chat' AND g.code='pilot';`);
    return redeemCommand(admin,['issue','3',expires]);
  });
  assert.equal((await request('/api/redeem',{method:'POST',sessionOverride:userCookie,body:{code:funding.code}})).status,200);
  const catalog = await request('/api/catalog',{sessionOverride:userCookie});
  const groupId = catalog.data.rates.find(rate=>rate.model==='mock-text').groupId;
  const key = await request('/api/keys',{method:'POST',sessionOverride:userCookie,body:{name:'managed-test',groupId,rpm:20}});
  const token = key.data.secret;
  assert.equal(key.status,201);
  const basePath = '/api/admin/channels';
  const post = (path,body,sessionOverride=adminCookie)=>request(basePath+path,{method:'POST',sessionOverride,body});
  const binding = {model:'managed-chat',group:'pilot',upstreamModel:'vendor/managed',streaming:false,tokenField:'max_tokens'};
  const draft = (name,credentialRef,policy={priority:10,weight:100,automaticFailover:false,autoPublishModels:[]})=>
    ({name,credentialRef,bindings:[binding],policy});
  assert.equal((await request(basePath,{sessionOverride:userCookie})).status,403);
  assert.equal((await post('',draft('Denied','blue'),operatorCookie)).status,403);
  const registration={operationId:crypto.randomUUID(),type:'compatible',baseUrl:'https://managed-provider.example/v1',apiKey:'test-provider-blue'};
  assert.equal((await post('/credentials',registration,operatorCookie)).status,403);
  assert.equal((await post('/credentials',registration,adminCookie.split('; ').filter(c=>!c.startsWith('opentoken_admin_recent=')).join('; '))).status,403);
  assert.equal((await post('/credentials',{...registration,baseUrl:'http://invalid.example'})).status,400);
  const rootAddress=await post('/credentials',{...registration,operationId:crypto.randomUUID(),baseUrl:'https://managed-provider.example/'});
  assert.equal(rootAddress.data.endpoint,'https://managed-provider.example/v1/chat/completions');
  assert.equal((await post('/credentials',{...registration,baseUrl:'https://managed-provider.example/v1/models'})).status,400);
  const createdCredential=await post('/credentials',registration);
  assert.equal(createdCredential.status,201);
  const {ref}=createdCredential.data;
  assert.equal((await post('/credentials',registration)).data.ref,ref);
  assert.equal((await post('/credentials',{...registration,apiKey:'different-value'})).status,409);
  assert.doesNotMatch(JSON.stringify(createdCredential.data),/test-provider-blue|ciphertext/);
  const stored=await database.query('SELECT ciphertext FROM gateway.channel_secrets WHERE ref=$1',[ref]);
  assert.equal(Buffer.from(stored.rows[0].ciphertext).includes(Buffer.from(registration.apiKey)),false);
  const audited=await withDatabaseOwner(()=>database.query("SELECT details FROM gateway.admin_audit_events WHERE reason='credential_registered' AND details->>'credentialRef'=$1",[ref]));
  assert.equal(audited.rows.length,1);
  assert.doesNotMatch(JSON.stringify(audited.rows),/test-provider-blue|ciphertext/);
  assert.equal((await post('/discover',{credentialRef:ref},operatorCookie)).status,403);
  assert.deepEqual((await post('/discover',{credentialRef:ref})).data.models,['vendor/managed']);
  const standby = await post('',{...draft('Standby','green'),bindings:[{...binding,streaming:true}]});
  assert.equal(standby.status,201);
  const policy = {priority:20,weight:60,automaticFailover:true,standbyChannelId:standby.data.id,
    failoverThreshold:4,failoverCooldownSeconds:120,autoPublishModels:['vendor/managed'],autoPublishGroup:'pilot',discoveryIntervalMinutes:30};
  for(const invalid of [{organization:'bad'},{headers:{Authorization:'blocked'}},{parameters:{max_tokens:200}}]){
    assert.equal((await post('',{...draft('Invalid',ref),...invalid})).status,400);
  }
  const first = await post('',{...draft('Primary',ref,policy),organization:'org-fixture',headers:{'OpenAI-Project':'proj_example'},
    parameters:{temperature:0.25}});
  assert.equal(first.status,201);
  const path = '/'+first.data.id;
  const oldVersion = first.data.versionId;
  const reason = 'isolated verification';
  const run = ()=>request('/v1/chat/completions',{method:'POST',token,session:false,body:{model:'managed-chat',
    messages:[{role:'user',content:'managed test'}],max_completion_tokens:16}});
  const listed = async()=> (await request('/v1/models',{token,session:false})).data.data.some(model=>model.id==='managed-chat');
  assert.equal(await listed(),false);
  assert.equal((await post(path+'/enable',{versionId:oldVersion,reason})).status,409);
  assert.equal((await post(path+'/test',{versionId:oldVersion,binding:0})).data.status,'passed');
  await withDatabaseOwner(()=>assert.rejects(enableStripeSandbox(admin),/separate database/));
  const redacted = await request(basePath,{sessionOverride:operatorCookie});
  assert.equal(redacted.status,200);
  assert.doesNotMatch(JSON.stringify(redacted.data),/test-provider-|credentialRef/);
  assert.equal((await post(path+'/enable',{versionId:oldVersion,reason})).status,200);

  for (const [upstreamModel,expected] of Object.entries({'vendor/missing':'model_unavailable','vendor/timeout':'timeout','vendor/no-cache':'unverified'})) {
    const invalid = await post(path+'/versions',{...draft('Primary','blue'),bindings:[{...binding,upstreamModel}]});
    assert.equal(invalid.status,201);
    assert.equal((await post(path+'/test',{versionId:invalid.data.versionId,binding:0})).data.status,expected);
    assert.equal((await post(path+'/enable',{versionId:invalid.data.versionId,reason})).status,409);
  }
  assert.equal((await post(path+'/enable',{versionId:oldVersion,reason})).data.error.code,'channel_stale_draft');
  assert.equal(await listed(),true);
  assert.deepEqual((await request(basePath,{sessionOverride:adminCookie})).data.items.find(c=>c.id===first.data.id).active.policy,policy);
  await withDatabaseOwner(async()=>{
    const [legacy] = resolveLiveUpstreams(upstreamEnv);
    await seed(admin,undefined,[{...legacy,alias:'managed-chat',model:'vendor/managed',inputMicros:'900000'}]);
    const {rows:[rate]} = await database.query(`SELECT r.input_micros_per_mtok::text AS price FROM gateway.model_rates r
      JOIN gateway.models m ON m.id=r.model_id WHERE r.closed_at IS NULL AND m.code='managed-chat'`);
    assert.equal(rate.price,'200000');
  });
  const competing = '/'+standby.data.id;
  assert.equal((await post(competing+'/test',{versionId:standby.data.versionId,binding:0})).data.status,'passed');
  // Several enabled channels may serve one model and group; the old single-route conflict is gone.
  assert.equal((await post(competing+'/enable',{versionId:standby.data.versionId,reason})).status,200);
  assert.equal((await request(basePath,{sessionOverride:adminCookie})).data.policyExecution,'weighted_failover');
  assert.equal((await post(competing+'/disable',{reason})).status,200);

  const running = run();
  let pending;
  for (let attempt=0;attempt<40 && !pending;attempt++) {
    const result = await request('/api/usage?status=dispatched',{sessionOverride:userCookie});
    pending = result.data.items[0];
    if (!pending) await sleep(25);
  }
  assert.equal(pending?.reservedMicros,'1648');
  assert.equal((await request('/api/dashboard',{sessionOverride:userCookie})).data.heldMicros,'1648');
  assert.equal((await post(path+'/disable',{reason})).status,200);
  assert.equal(await listed(),false);
  assert.equal((await run()).status,400);
  const completed = await running;
  assert.equal(completed.status,200);
  assert.equal(completed.data.choices[0].message.content,'blue');
  const settled = (await request('/api/usage?request_id='+completed.data.id,{sessionOverride:userCookie})).data.items[0];
  assert.deepEqual([settled.reservedMicros,settled.chargedMicros,settled.releasedMicros,settled.ledgerDeltaMicros],['1648','4','1644','-4']);
  assert.equal((await request('/api/dashboard',{sessionOverride:userCookie})).data.heldMicros,'0');
  assert.equal((await post(path+'/enable',{versionId:oldVersion,reason})).status,200);

  const bad = await post(path+'/versions',draft('Primary','rejected',policy));
  assert.equal((await post(path+'/test',{versionId:bad.data.versionId,binding:0})).data.status,'auth_failed');
  assert.equal((await post(path+'/enable',{versionId:bad.data.versionId,reason})).status,409);
  const replacement=await post('/credentials',{...registration,operationId:crypto.randomUUID(),apiKey:'test-provider-green'});
  assert.equal(replacement.status,201);
  const rotated = await post(path+'/versions',{...draft('Primary',replacement.data.ref,policy),bindings:[{...binding,streaming:true}]});
  assert.equal(rotated.status,201);
  assert.equal((await post(path+'/test',{versionId:rotated.data.versionId,binding:0})).data.status,'passed');
  assert.equal((await post(path+'/enable',{versionId:rotated.data.versionId,reason},adminCookie.split('; ')[0])).status,403);
  assert.equal((await post(path+'/enable',{versionId:rotated.data.versionId,reason})).status,200);
  const green = await run();
  assert.equal(green.data.choices[0].message.content,'green');
  const streaming = await fetch(base+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({model:'managed-chat',stream:true,messages:[{role:'user',content:'managed SSE'}],max_completion_tokens:16})});
  assert.equal(streaming.status,200);
  const sse = await streaming.text();
  assert.match(sse,/green/);
  assert.match(sse,/\[DONE\]/);
  assert.equal((await post(path+'/rollback',{versionId:oldVersion,reason})).status,200);
  const reverted = await run();
  assert.equal(reverted.data.choices[0].message.content,'blue');
  await withDatabaseOwner(async()=>{
    const {rows} = await database.query(`SELECT u.channel_version_id,u.charged_micros::text,e.delta_micros::text
      FROM gateway.usage_requests u JOIN gateway.wallet_entries e ON e.request_id=u.id
      WHERE u.user_id=$1 ORDER BY u.created_at`,[channelUser]);
    assert.deepEqual(rows.map(row=>[row.channel_version_id,row.charged_micros,row.delta_micros]),
      [[oldVersion,'4','-4'],[rotated.data.versionId,'4','-4'],[rotated.data.versionId,'4','-4'],[oldVersion,'4','-4']]);
  });
  assert.equal((await request('/api/dashboard',{sessionOverride:userCookie})).data.balanceMicros,'2999984');

  const getLegacy = async()=> (await request(basePath,{sessionOverride:adminCookie})).data.legacy.find(item=>item.model==='compatible-chat');
  const legacyListed = async()=> (await request('/v1/models',{token,session:false})).data.data.some(model=>model.id==='compatible-chat');
  assert.deepEqual(await getLegacy(),{model:'compatible-chat',group:'pilot',status:'ready',credentialRegistered:true});
  assert.equal(await legacyListed(),true);
  const adoption = await post('',{...draft('Imported route','legacy'),bindings:[{...binding,model:'compatible-chat',upstreamModel:'vendor/text-model'}]});
  assert.equal(adoption.status,201);
  const imported = '/'+adoption.data.id;
  const versionId = adoption.data.versionId;
  assert.equal((await post(imported+'/test',{versionId,binding:0})).data.status,'passed');
  assert.equal((await post(imported+'/enable',{versionId,reason})).status,200);
  assert.equal((await getLegacy()).status,'managed');
  assert.equal(await legacyListed(),true);
  assert.equal((await post(imported+'/disable',{reason})).status,200);
  const expiring=await post('',{...draft('Expiring',ref),bindings:[{...binding,model:'compatible-chat'}],
    testModel:{upstreamModel:'vendor/managed',streaming:false,tokenField:'max_tokens'},headers:{'X-Title':'rotation-test'},autoDisable:true});
  const checkRotation=(binding)=>post('/'+expiring.data.id+'/test',{versionId:expiring.data.versionId,binding});
  assert.equal((await checkRotation(0)).data.status,'passed');
  assert.equal((await post('/'+expiring.data.id+'/enable',{versionId:expiring.data.versionId,reason})).status,200);
  assert.equal((await checkRotation(-1)).data.disabled,false);
  assert.equal(await legacyListed(),true);
  const rotatedAuth=await checkRotation(0);
  assert.equal(rotatedAuth.data.disabled,true);
  assert.match(rotatedAuth.data.hint,/HTTP 401/);
  assert.equal(await legacyListed(),false);

  const listNow = async()=> (await request(basePath,{sessionOverride:adminCookie})).data;
  const bulkPath = '/api/admin/channels/bulk';
  const bulk = (body,sessionOverride=adminCookie)=>request(bulkPath,{method:'POST',sessionOverride,body});
  // Non-admin roles cannot use batch operations; enable/disable need a recent admin login.
  assert.equal((await bulk({action:'test',channelIds:[first.data.id]},operatorCookie)).status,403);
  assert.equal((await bulk({action:'test',channelIds:[first.data.id]},userCookie)).status,403);
  assert.equal((await bulk({action:'disable',channelIds:[first.data.id],reason:'批量停用未重新登录'},
    adminCookie.split('; ').filter(c=>!c.startsWith('opentoken_admin_recent=')).join('; '))).status,403);
  assert.equal((await bulk({action:'test',channelIds:[]})).status,400);
  assert.equal((await bulk({action:'test',channelIds:Array.from({length:21},()=>crypto.randomUUID())})).status,400);
  assert.equal((await bulk({action:'disable',channelIds:[first.data.id],reason:'x'})).status,400);
  // One missing channel and one duplicate do not block the valid channel in the same batch.
  const bulkMixed = await bulk({action:'test',channelIds:[standby.data.id,crypto.randomUUID(),standby.data.id]});
  assert.equal(bulkMixed.status,200);
  assert.equal(bulkMixed.data.summary.total,3);
  assert.equal(bulkMixed.data.summary.succeeded,1);
  assert.equal(bulkMixed.data.summary.failed,2);
  assert.deepEqual(bulkMixed.data.items.map(item=>[item.ok,item.status]),[[true,'passed'],[false,'channel_not_found'],[false,'duplicate']]);
  // Batch stop disables active channels and skips duplicates instead of failing the whole request.
  const bulkStop = await bulk({action:'disable',channelIds:[first.data.id,standby.data.id,first.data.id],reason:'批量停用验收'});
  assert.equal(bulkStop.status,200);
  assert.equal(bulkStop.data.summary.succeeded,2);
  assert.equal(bulkStop.data.summary.failed,1);
  assert.deepEqual(bulkStop.data.items.map(item=>item.ok),[true,true,false]);
  assert.equal((await run()).status,400);
  // Batch enable uses each channel's current draft version: both channels may
  // now serve the same model and group, with Primary's higher priority winning.
  const bulkStart = await bulk({action:'enable',channelIds:[first.data.id,standby.data.id],reason:'批量启用验收'});
  assert.equal(bulkStart.status,200);
  assert.equal(bulkStart.data.summary.succeeded,2);
  assert.equal(bulkStart.data.summary.failed,0);
  assert.deepEqual(bulkStart.data.items.map(item=>[item.ok,item.status]),[[true,'enabled'],[true,'enabled']]);
  assert.equal((await run()).data.choices[0].message.content,'green');
  // A batch test that hits one failing channel reports its status and keeps going to the next channel.
  const bulkTestFailed = await bulk({action:'test',channelIds:[expiring.data.id,adoption.data.id]});
  assert.equal(bulkTestFailed.status,200);
  assert.equal(bulkTestFailed.data.summary.succeeded,1);
  assert.equal(bulkTestFailed.data.summary.failed,1);
  assert.deepEqual(bulkTestFailed.data.items.map(item=>[item.ok,item.status]),[[false,'auth_failed'],[true,'passed']]);
  // Restore the single-enabled-channel fixture state used by the browser checks below.
  assert.equal((await post(competing+'/disable',{reason})).status,200);
  assert.equal((await post(path+'/rollback',{versionId:oldVersion,reason})).status,200);
  assert.equal((await run()).data.choices[0].message.content,'blue');

  // Weighted routing: priority selects the top band and a standby channel is held
  // in reserve until automatic failover opens a cooldown on the primary route.
  await withDatabaseOwner(async()=>{
    await database.exec(`INSERT INTO gateway.models(code,upstream_model,max_context_tokens,max_output_tokens)
      VALUES ('routing-chat','vendor/managed',8192,128);
      INSERT INTO gateway.model_rates(model_id,group_id,input_micros_per_mtok,cached_input_micros_per_mtok,output_micros_per_mtok,multiplier_bps)
      SELECT m.id,g.id,200000,40000,600000,10000 FROM gateway.models m CROSS JOIN gateway.pricing_groups g
      WHERE m.code='routing-chat' AND g.code='pilot';`);
  });
  const routingBinding = {model:'routing-chat',group:'pilot',upstreamModel:'vendor/managed',streaming:false,tokenField:'max_tokens'};
  const routingStandby = await post('',{name:'Routing standby',credentialRef:'green',
    bindings:[{...routingBinding,streaming:true}],policy:{priority:10,weight:100,automaticFailover:false,autoPublishModels:[]}});
  assert.equal(routingStandby.status,201);
  const routingPrimary = await post('',{name:'Routing primary',credentialRef:'blue',bindings:[routingBinding],
    timeoutSeconds:1,autoDisable:true,autoRecover:true,
    policy:{priority:20,weight:100,automaticFailover:true,standbyChannelId:routingStandby.data.id,
      failoverThreshold:3,failoverCooldownSeconds:10,autoPublishModels:[]}});
  assert.equal(routingPrimary.status,201);
  const rp = '/'+routingPrimary.data.id, rs = '/'+routingStandby.data.id;
  assert.equal((await post(rs+'/test',{versionId:routingStandby.data.versionId,binding:0})).data.status,'passed');
  assert.equal((await post(rp+'/test',{versionId:routingPrimary.data.versionId,binding:0})).data.status,'passed');
  assert.equal((await post(rs+'/enable',{versionId:routingStandby.data.versionId,reason})).status,200);
  assert.equal((await post(rp+'/enable',{versionId:routingPrimary.data.versionId,reason})).status,200);
  const routingCall = (content,stream=false,retry)=>request('/v1/chat/completions',{method:'POST',token,session:false,retry,
    body:{model:'routing-chat',stream,messages:[{role:'user',content}],max_completion_tokens:16}});
  const routingCatalog = (await request('/api/catalog',{sessionOverride:userCookie})).data.rates.filter(row=>row.model==='routing-chat');
  assert.equal(routingCatalog.length,1);
  assert.equal(routingCatalog[0].streaming,true);
  assert.equal((await request('/v1/models',{token,session:false})).data.data.filter(row=>row.id==='routing-chat').length,1);
  const routingBindingView = (await request('/api/admin/models',{sessionOverride:operatorCookie})).data.models
    .find(item=>item.code==='routing-chat').bindings.find(item=>item.group==='pilot');
  assert.deepEqual([routingBindingView.channels,routingBindingView.effectiveChannels,routingBindingView.streaming],[2,2,true]);
  const preferredRoute = await routingCall('routing preferred');
  assert.equal(preferredRoute.status,200);
  assert.equal(preferredRoute.data.choices[0].message.content,'blue');
  const routingStream = await fetch(base+'/v1/chat/completions',{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({model:'routing-chat',stream:true,messages:[{role:'user',content:'routing stream'}],max_completion_tokens:16})});
  assert.equal(routingStream.status,200);
  assert.match(await routingStream.text(),/green/);
  const failoverRow = ()=>withDatabaseOwner(async()=>{
    const {rows:[row]} = await database.query(`SELECT consecutive_failures,cooldown_until,
      (cooldown_until IS NOT NULL AND cooldown_until>clock_timestamp()) AS cooling,last_success_at IS NOT NULL AS success
      FROM gateway.channel_failover WHERE channel_id=$1 AND model_id=(SELECT id FROM gateway.models WHERE code='routing-chat')
        AND group_id=(SELECT id FROM gateway.pricing_groups WHERE code='pilot')`,[routingPrimary.data.id]);
    return row;
  });
  const failRoute = ()=>routingCall('managed-fail');
  assert.equal((await failRoute()).status,503);
  assert.deepEqual(await failoverRow().then(row=>[row.consecutive_failures,row.cooling]),[1,false]);
  // Request-level 4xx rejections do not count toward automatic failover.
  const rejectedRoute = await routingCall('managed-reject');
  assert.equal(rejectedRoute.status,503);
  assert.equal(rejectedRoute.data.error.code,'billing_review');
  assert.equal((await failoverRow()).consecutive_failures,1);
  assert.equal((await failRoute()).status,503);
  assert.deepEqual(await failoverRow().then(row=>[row.consecutive_failures,row.cooling]),[2,false]);
  assert.equal((await failRoute()).status,503);
  assert.deepEqual(await failoverRow().then(row=>[row.consecutive_failures,row.cooling]),[3,true]);
  const switched = await routingCall('routing failover');
  assert.equal(switched.status,200);
  assert.equal(switched.data.choices[0].message.content,'green');
  await withDatabaseOwner(async()=>{
    const {rows:[usage]} = await database.query('SELECT channel_version_id FROM gateway.usage_requests WHERE id=$1',[switched.data.id]);
    assert.equal(usage.channel_version_id,routingStandby.data.versionId);
    const bill=await database.query(`SELECT u.status, u.charged_micros > 0 AND u.reserved_micros >= u.charged_micros
      AND e.delta_micros=-u.charged_micros AS correct FROM gateway.usage_requests u
      JOIN gateway.wallet_entries e ON e.request_id=u.id WHERE u.id=$1`,[switched.data.id]);
    assert.deepEqual(bill.rows,[{status:'settled',correct:true}]);
    const {rows:[event]} = await database.query(`SELECT actor_user_id,outcome,reason,details FROM gateway.admin_audit_events
      WHERE action='channel.failover' AND reason='failover_opened' AND details->>'channelId'=$1
      ORDER BY occurred_at DESC LIMIT 1`,[routingPrimary.data.id]);
    assert.deepEqual([event.actor_user_id,event.outcome,event.reason],[channelUser,'success','failover_opened']);
    assert.deepEqual([event.details.threshold,event.details.cooldownSeconds,event.details.failures],[3,10,3]);
  });
  // With the standby disabled, a primary in cooldown leaves no usable route.
  assert.equal((await post(rs+'/disable',{reason})).status,200);
  const routingBalances=async()=>withDatabaseOwner(async()=>(await database.query(`SELECT balance_micros,held_micros,
    (SELECT count(*) FROM gateway.usage_requests WHERE user_id=$1) AS requests,
    (SELECT count(*) FROM gateway.wallet_entries WHERE user_id=$1) AS entries
    FROM gateway.wallets WHERE user_id=$1`,[channelUser])).rows[0]);
  const beforeDenial=await routingBalances();
  const coolingOnly = await routingCall('routing unavailable');
  assert.equal(coolingOnly.status,503);
  assert.equal(coolingOnly.data.error.code,'channel_unavailable');
  assert.deepEqual(await routingBalances(),beforeDenial);
  assert.equal((await post(rs+'/enable',{versionId:routingStandby.data.versionId,reason})).status,200);
  // Once the cooldown expires, the primary route is preferred again; its success clears the state.
  await withDatabaseOwner(()=>database.query(`UPDATE gateway.channel_failover SET cooldown_until=clock_timestamp()-interval '1 second'
    WHERE channel_id=$1`,[routingPrimary.data.id]));
  const recovered = await routingCall('routing recovered');
  assert.equal(recovered.status,200);
  assert.equal(recovered.data.choices[0].message.content,'blue');
  assert.deepEqual(await failoverRow().then(row=>[row.consecutive_failures,row.cooldown_until,row.success]),[0,null,true]);
  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {checkChannelBill}=await import('./stage14-browser.mjs');
    await checkChannelBill(base,switched.data.id);
  }
  await withDatabaseOwner(async()=>{
    const {rows} = await database.query(`SELECT outcome,details FROM gateway.admin_audit_events
      WHERE action='channel.failover' AND reason='failover_cleared' AND details->>'channelId'=$1
      ORDER BY occurred_at DESC LIMIT 1`,[routingPrimary.data.id]);
    assert.equal(rows.length,1);
    assert.deepEqual([rows[0].outcome,rows[0].details.failures],['success',3]);
  });
  const primaryState=async()=> (await listNow()).items.find(c=>c.id===routingPrimary.data.id);
  const attempt=crypto.randomUUID();
  const time=Date.now();
  const timeout=await routingCall('qa-health-timeout',false,attempt);
  assert.equal(timeout.status,503);
  assert.ok(Date.now()-time<3800,'configured 1-second timeout should abort the upstream');
  assert.equal(timeout.data.error.code,'billing_review');
  const unknown=timeout.data.error.request_id;
  assert.ok(unknown);
  const billFor=async id=>(await request('/api/usage?request_id='+id,{sessionOverride:userCookie})).data.items[0];
  const beforeRetry=await routingBalances();
  assert.equal((await routingCall('qa-health-timeout',false,attempt)).data.error.code,'duplicate_request');
  assert.deepEqual(await routingBalances(),beforeRetry);
  assert.deepEqual([(await billFor(unknown)).status,(await billFor(unknown)).ledgerDeltaMicros],['review',null]);
  assert.equal((await failoverRow()).consecutive_failures,1);
  const rejected=await routingCall('qa-health-auth');
  assert.equal(rejected.status,503);
  assert.equal(rejected.data.error.code,'billing_review');
  assert.equal((await primaryState()).enabled,false);
  assert.ok((await primaryState()).autoDisabledAt);
  const backup=await routingCall('qa switched after authentication failure');
  assert.equal(backup.status,200);
  assert.equal(backup.data.choices[0].message.content,'green');
  const patrolRecovery=await post('/patrol',{scope:'enabled'});
  assert.equal(patrolRecovery.status,200);
  const recoveredItem=patrolRecovery.data.items.find(c=>c.id===routingPrimary.data.id);
  assert.ok(recoveredItem?.ok);
  assert.match(recoveredItem.message,/渠道已恢复/);
  assert.equal((await primaryState()).enabled,true);
  assert.equal((await primaryState()).autoDisabledAt,null);
  const primaryAgain=await routingCall('qa recovered after authentication failure');
  assert.equal(primaryAgain.status,200);
  assert.equal(primaryAgain.data.choices[0].message.content,'blue');
  await withDatabaseOwner(async()=>{
    const settle=async()=> (await database.query(
      "SELECT gateway.resolve_billing_request($1,'settle','qa-reader','fixture billing receipt',14,4,2) value",[unknown])).rows[0].value;
    assert.equal((await settle()).status,'settled');
    assert.equal((await settle()).replayed,true);
    const {rows:[ledger]}=await database.query('SELECT count(*)::int count,sum(delta_micros)::text debit FROM gateway.wallet_entries WHERE request_id=$1',[unknown]);
    assert.deepEqual(ledger,{count:1,debit:'-4'});
    const {rows:events}=await database.query(`SELECT reason FROM gateway.admin_audit_events
      WHERE action='channel.failover' AND details->>'channelId'=$1 AND reason IN ('runtime_auth_failed','probe_recovered')`,[routingPrimary.data.id]);
    assert.deepEqual(new Set(events.map(e=>e.reason)),new Set(['runtime_auth_failed','probe_recovered']));
  });
  const beforeLate=await routingBalances();
  const late=routingCall('managed-late-failure');
  for(let i=0;i<40 && (await routingBalances()).requests===beforeLate.requests;i++)await sleep(25);
  assert.equal((await post(rp+'/disable',{reason})).status,200);
  const lateResult=await late;
  assert.equal(lateResult.status,503);
  assert.equal(lateResult.data.error.code,'billing_review');
  assert.equal((await failoverRow()).consecutive_failures,0);
  const manualProbe=await post(rp+'/test',{versionId:routingPrimary.data.versionId,binding:0});
  assert.equal(manualProbe.data.status,'passed');
  assert.equal(manualProbe.data.recovered,false);
  assert.equal((await primaryState()).enabled,false);
  const afterLate=await routingBalances();
  assert.equal(afterLate.balance_micros,beforeLate.balance_micros);
  assert.equal(afterLate.entries,beforeLate.entries);
  assert.ok(BigInt(afterLate.held_micros)>BigInt(beforeLate.held_micros));
  assert.equal((await post(rs+'/disable',{reason})).status,200);
  // Tag aggregation counts channels by their current (active, else draft) tag without changing routing.
  const beforeTags = (await listNow()).tags;
  const tagged = await post('',{...draft('Tagged route','legacy'),tag:'批量标记',
    bindings:[{...binding,model:'compatible-chat',upstreamModel:'vendor/text-model'}]});
  assert.equal(tagged.status,201);
  const afterTags = (await listNow()).tags;
  assert.ok(afterTags.some(item=>item.tag==='批量标记' && item.count===1));
  assert.deepEqual(beforeTags.filter(item=>!afterTags.some(next=>next.tag===item.tag)),[]);

  // Channel health aggregates probes and traffic in a local-day window; patrols reuse per-binding probes.
  const healthPath = '/api/admin/channels/health';
  const patrolPath = '/api/admin/channels/patrol';
  const health = (query,sessionOverride=adminCookie)=>request(healthPath+(query?'?'+query:''),{sessionOverride});
  const patrol = (body,sessionOverride=adminCookie)=>request(patrolPath,{method:'POST',sessionOverride,body});
  const noRecent = adminCookie.split('; ').filter(c=>!c.startsWith('opentoken_admin_recent=')).join('; ');
  const badDays = await health('days=14');
  assert.equal(badDays.status,400);
  assert.equal(badDays.data.error.code,'invalid_request');
  assert.equal((await health('days=7&tz=Bad%2FZone')).status,400);
  assert.equal((await health('days=7&tz=Bad%2FZone')).data.error.code,'invalid_timezone');
  assert.equal((await request(healthPath,{sessionOverride:userCookie})).status,403);
  assert.equal((await request(healthPath,{sessionOverride:operatorCookie})).status,200);
  const operatorHealth = (await health('days=7',operatorCookie)).data;
  assert.equal(operatorHealth.canPatrol,false);
  assert.equal((await health('days=7&tz=UTC')).data.timeZone,'UTC');
  for (const days of [7,15,30]) {
    const result = await health('days='+days+'&tz=UTC');
    assert.equal(result.status,200);
    assert.equal(result.data.days,days);
    assert.equal(result.data.series.length,days);
    assert.equal(result.data.fromDay,result.data.series[0].date);
    assert.equal(result.data.throughDay,result.data.series.at(-1).date);
    const ordered = [...result.data.series].sort((a,b)=>a.date.localeCompare(b.date));
    assert.deepEqual(result.data.series.map(day=>day.date),ordered.map(day=>day.date));
  }
  const sevenDays = (await health('days=7&tz=UTC')).data;
  assert.equal(sevenDays.canPatrol,true);
  const firstHealth = sevenDays.items.find(item=>item.id===first.data.id);
  assert.ok(firstHealth?.enabled);
  assert.equal(firstHealth.versionId,oldVersion);
  assert.ok(firstHealth.probes.passed>=1);
  assert.equal(firstHealth.probes.total,firstHealth.probes.passed+firstHealth.probes.failed);
  assert.equal(firstHealth.probes.successRate,Math.round(firstHealth.probes.passed/firstHealth.probes.total*1000)/10);
  assert.ok(firstHealth.probes.averageMs!==null);
  assert.ok(firstHealth.probes.lastAt);
  assert.equal(firstHealth.traffic.settled,6);
  assert.equal(firstHealth.traffic.requests,6);
  assert.equal(firstHealth.traffic.chargedMicros,'24');
  assert.ok(firstHealth.traffic.averageMs!==null);
  assert.equal(firstHealth.traffic.timedRequests,6);
  const expiringHealth = sevenDays.items.find(item=>item.id===expiring.data.id);
  assert.equal(expiringHealth.enabled,false);
  assert.ok(expiringHealth.probes.failed>=1);
  assert.equal(expiringHealth.probes.lastStatus,'auth_failed');
  assert.equal(expiringHealth.traffic.requests,0);
  const standbyHealth = sevenDays.items.find(item=>item.id===standby.data.id);
  assert.equal(standbyHealth.enabled,false);
  assert.ok(standbyHealth.probes.passed>=1);
  const dayTotals = sevenDays.series.reduce((total,day)=>({requests:total.requests+day.requests,charged:total.charged+BigInt(day.chargedMicros),
    probesPassed:total.probesPassed+day.probesPassed,probesFailed:total.probesFailed+day.probesFailed}),
    {requests:0,charged:0n,probesPassed:0,probesFailed:0});
  const channelTraffic = sevenDays.items.reduce((total,item)=>total+item.traffic.requests,0);
  assert.equal(dayTotals.requests,channelTraffic);
  assert.equal(dayTotals.charged,52n);
  assert.equal(dayTotals.probesPassed,sevenDays.items.reduce((n,item)=>n+item.probes.passed,0));
  assert.equal(dayTotals.probesFailed,sevenDays.items.reduce((n,item)=>n+item.probes.failed,0));
  assert.equal((await patrol({scope:'enabled'},userCookie)).status,403);
  assert.equal((await patrol({scope:'enabled'},operatorCookie)).status,403);
  assert.equal((await patrol({scope:'enabled'},noRecent)).status,403);
  assert.equal((await patrol({scope:'enabled'},noRecent)).data.error.code,'admin_recent_auth_required');
  assert.equal((await patrol({scope:'everything'})).status,400);
  // Enabled-scope patrol only checks live channels and passes the active Primary route.
  const enabledPatrol = await patrol({scope:'enabled'});
  assert.equal(enabledPatrol.status,200);
  assert.equal(enabledPatrol.data.scope,'enabled');
  assert.deepEqual(enabledPatrol.data.items.map(item=>item.id),[first.data.id]);
  assert.equal(enabledPatrol.data.summary.total,1);
  assert.equal(enabledPatrol.data.summary.succeeded,1);
  assert.equal(enabledPatrol.data.items[0].ok,true);
  assert.equal(enabledPatrol.data.items[0].status,'passed');
  assert.equal(enabledPatrol.data.items[0].versionId,oldVersion);
  assert.match(enabledPatrol.data.items[0].message,/1 \/ 1/);
  // Full patrol also checks drafts and disabled channels, reporting failures per channel and continuing.
  const auditCount = async()=> withDatabaseOwner(async()=>{
    const {rows:[row]} = await database.query(`SELECT count(*)::int AS n FROM gateway.admin_audit_events
      WHERE action IN ('channel.probe_started','channel.probe_finished') AND actor_user_id=$1`,[owner]);
    return row.n;
  });
  const beforeAudit = await auditCount();
  const fullPatrol = await patrol({scope:'all'});
  assert.equal(fullPatrol.status,200);
  const byPatrolId = new Map(fullPatrol.data.items.map(item=>[item.id,item]));
  assert.equal(fullPatrol.data.summary.total,fullPatrol.data.items.length);
  assert.equal(fullPatrol.data.summary.succeeded+fullPatrol.data.summary.failed,fullPatrol.data.summary.total);
  assert.equal(fullPatrol.data.items.find(item=>item.id===first.data.id)?.ok,true);
  const taggedPatrol = fullPatrol.data.items.find(item=>item.id===tagged.data.id);
  assert.equal(taggedPatrol.ok,true);
  assert.equal(taggedPatrol.status,'passed');
  assert.ok(taggedPatrol.versionId);
  const expiringPatrol = fullPatrol.data.items.find(item=>item.id===expiring.data.id);
  assert.equal(expiringPatrol.ok,false);
  assert.equal(expiringPatrol.status,'auth_failed');
  assert.match(expiringPatrol.message,/第 1 项连接测试未通过/);
  assert.equal(byPatrolId.get(standby.data.id)?.ok,true);
  assert.equal(byPatrolId.get(standby.data.id)?.status,'passed');
  const afterAudit = await auditCount();
  assert.ok(afterAudit>=beforeAudit+2);
  const patrolProbes = await withDatabaseOwner(()=>database.query(`SELECT count(*)::int AS n FROM gateway.channel_probes
    WHERE version_id=$1 AND status='passed'`,[tagged.data.versionId]));
  assert.ok(patrolProbes.rows[0].n>=1);
  const afterPatrol = (await health('days=7&tz=UTC')).data;
  assert.ok((afterPatrol.items.find(item=>item.id===tagged.data.id)?.probes.total??0)>=1);
  assert.equal(afterPatrol.items.find(item=>item.id===tagged.data.id)?.probes.lastStatus,'passed');
  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    const {verifyChannelForm}=await import('./channel-browser.mjs');
    for(const width of [1360,390])await verifyChannelForm(base,chromium,width,oldVersion);
  }
});

test('model administration publishes versioned rates without changing in-flight or historical billing', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const accounts = await Promise.all(['owner','staff','model'].map(name=>request('/api/session/login',loginPayload(name+'@example.test'))));
  const [adminCookie,operatorCookie,userCookie] = accounts.map(login=>{
    assert.equal(login.status,200);
    return login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  });
  const endpoint = '/api/admin/models';
  const write = (action,body,sessionOverride=adminCookie)=>request(endpoint+'/'+action,{method:'POST',sessionOverride,body});
  const read = sessionOverride=>request(endpoint,{sessionOverride});
  const model = {code:'model-admin-fixture',maxContextTokens:8192,maxOutputTokens:128};
  async function marketCard() {
    const response=await fetch(base+'/');
    assert.equal(response.status,200);
    const html=await response.text();
    for(const field of ['multiplierBps','groupName','groupId','credentialRef','隔离模型分组','vendor/managed']){
      assert.ok(!html.includes(field),'Public HTML or hydration data contains '+field);
    }
    return (html.match(/<article\b[^>]*>[\s\S]*?<\/article>/g)??[]).find(card=>card.includes('<h2>'+model.code+'</h2>'));
  }
  assert.equal((await read(userCookie)).status,403);
  assert.equal((await write('create',model,operatorCookie)).status,403);
  assert.equal((await read(operatorCookie)).status,200);
  assert.match(await (await fetch(base+'/admin/models',{headers:{cookie:adminCookie}})).text(),/模型管理/);
  assert.equal((await write('create',model)).status,201);
  assert.equal(await marketCard(),undefined);
  assert.equal((await request('/api/catalog',{session:false})).status,401);
  assert.equal((await write('create',model)).status,409);
  const group = 'model-fixture';
  const createdGroup = await write('group-create',{code:group,name:'模型验收分组'});
  assert.equal(createdGroup.status,201);
  assert.equal((await write('group-rename',{code:group,name:'隔离模型分组'})).status,200);
  assert.equal((await write('group-state',{code:group,enabled:true,reason:'打开隔离分组'})).status,200);
  const pair = {model:model.code,group};
  const price = {...pair,inputUsd:'0.20',cachedUsd:'0.04',outputUsd:'0.60',multiplierBps:10000,
    expectedRateId:null,reason:'首发费率'};
  assert.equal((await write('rate-publish',price,adminCookie.split('; ')[0])).status,403);
  const legacyRate = await write('rate-publish',{...price,model:'value-chat',group:'value'});
  assert.equal(legacyRate.status,409);
  assert.equal(legacyRate.data.error.code,'legacy_rate_managed');
  const firstRate = await write('rate-publish',price);
  assert.equal(firstRate.status,201);
  const firstRateId = firstRate.data.id;
  assert.equal((await write('state',{code:model.code,enabled:true,reason:'尝试提前上架'})).status,409);
  const channelWrite = (path,body)=>request('/api/admin/channels'+path,{method:'POST',sessionOverride:adminCookie,body});
  const channel = await channelWrite('',{name:'模型验收渠道',credentialRef:'blue',
    bindings:[{...pair,upstreamModel:'vendor/managed',streaming:false,tokenField:'max_tokens'}],
    policy:{priority:0,weight:100,automaticFailover:false,autoPublishModels:[]}});
  assert.equal(channel.status,201);
  const path = '/'+channel.data.id;
  const versionId = channel.data.versionId;
  assert.equal((await channelWrite(path+'/test',{versionId,binding:0})).data.status,'passed');
  assert.equal((await channelWrite(path+'/enable',{versionId,reason:'准备绑定'})).status,200);
  const catalog = async()=> (await request('/api/catalog',{sessionOverride:userCookie})).data.rates;
  assert.ok(!(await catalog()).some(row=>row.model===model.code));
  assert.equal(await marketCard(),undefined);
  assert.equal((await write('state',{code:model.code,enabled:true,reason:'上架隔离模型'})).status,200);
  const listed = (await catalog()).find(row=>row.model===model.code);
  assert.equal(listed.inputMicros,'200000');
  assert.match(await marketCard(),/USD 0\.20/);
  const funding = await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3_600_000).toISOString()]));
  assert.equal((await request('/api/redeem',{method:'POST',sessionOverride:userCookie,body:{code:funding.code}})).status,200);
  const key = (await request('/api/keys',{method:'POST',sessionOverride:userCookie,
    body:{name:'model-stage',groupId:listed.groupId,rpm:20}})).data;
  const visible = async()=> (await request('/v1/models',{token:key.secret,session:false})).data.data.map(row=>row.id);
  assert.deepEqual(await visible(),[model.code]);
  const run = ()=>request('/v1/chat/completions',{method:'POST',token:key.secret,session:false,body:{model:model.code,
    messages:[{role:'user',content:'model admin billing'}],max_completion_tokens:16}});
  const running = run();
  let pending;
  for (let attempt=0;attempt<40 && !pending;attempt++) {
    pending = (await request('/api/usage?status=dispatched',{sessionOverride:userCookie})).data.items[0];
    if (!pending) await sleep(25);
  }
  assert.equal(pending?.reservedMicros,'1648');
  const revised = {...price,inputUsd:'1.20',expectedRateId:firstRateId,reason:'更新输入价'};
  const revisions = await Promise.all([write('rate-publish',revised),write('rate-publish',revised)]);
  assert.deepEqual(revisions.map(response=>response.status).sort(),[201,409]);
  const secondRate = revisions.find(response=>response.status===201);
  assert.notEqual(secondRate.data.id,firstRateId);
  assert.equal((await write('rate-publish',{...revised,inputUsd:'0.40'})).status,409);
  assert.equal((await running).status,200);
  assert.match(await marketCard(),/USD 1\.20/);
  const later = await run();
  assert.equal(later.status,200);
  const rows = (await request('/api/usage',{sessionOverride:userCookie})).data.items;
  const older = rows.find(row=>row.id===pending.id), newer = rows.find(row=>row.id===later.data.id);
  assert.deepEqual([older.reservedMicros,older.chargedMicros,older.releasedMicros,older.ledgerDeltaMicros],['1648','4','1644','-4']);
  assert.deepEqual([newer.reservedMicros,newer.chargedMicros,newer.releasedMicros,newer.ledgerDeltaMicros],['9840','14','9826','-14']);
  const modelRates = (await read(operatorCookie)).data.models.find(item=>item.code===model.code).rates;
  assert.deepEqual(modelRates.map(rate=>[rate.id,!!rate.closedAt]),[[secondRate.data.id,false],[firstRateId,true]]);
  assert.equal((await write('group-state',{code:group,enabled:false,reason:'暂停隔离分组'})).status,200);
  assert.equal(await marketCard(),undefined);
  assert.deepEqual(await visible(),[]);
  assert.equal((await run()).status,400);
  assert.equal((await write('group-state',{code:group,enabled:true,reason:'恢复隔离分组'})).status,200);
  assert.deepEqual(await visible(),[model.code]);
  assert.equal((await write('state',{code:model.code,enabled:false,reason:'下架隔离模型'})).status,200);
  assert.equal(await marketCard(),undefined);
  assert.deepEqual(await visible(),[]);
  assert.equal((await run()).status,400);
  assert.equal((await request(endpoint,{session:false})).status,401);
  assert.equal((await request(endpoint,{token:key.secret,session:false})).status,401);
  await withDatabaseOwner(()=>database.query('INSERT INTO gateway.stripe_sandbox(enabled) VALUES(true)'));
  try {
    const sandboxBinding = (await read(operatorCookie)).data.models.find(item=>item.code===model.code).bindings[0];
    assert.equal(sandboxBinding.effective,false);
    assert.equal((await write('state',{code:model.code,enabled:true,reason:'验证沙盒隔离'})).data.error.code,'model_route_required');
  } finally {
    await withDatabaseOwner(()=>database.query('DELETE FROM gateway.stripe_sandbox'));
  }
  const summary = (await request('/api/dashboard',{sessionOverride:userCookie})).data;
  assert.deepEqual([summary.balanceMicros,summary.heldMicros,summary.chargedMicros],['2999982','0','18']);
  const ledger = (await request('/api/wallet/entries?kind=usage',{sessionOverride:userCookie})).data.items;
  assert.deepEqual(Object.fromEntries(ledger.map(row=>[row.requestId,row.deltaMicros])),{[older.id]:'-4',[newer.id]:'-14'});
  const history = await request('/api/usage',{sessionOverride:userCookie});
  assert.equal(history.data.items.length,2);
  await withDatabaseOwner(async()=>{
    const {rows:requests} = await database.query(`SELECT rate_id,charged_micros::text FROM gateway.usage_requests
      WHERE user_id=$1 ORDER BY created_at`,[modelUser]);
    assert.deepEqual(requests.map(row=>[row.rate_id,row.charged_micros]),[[firstRateId,'4'],[secondRate.data.id,'14']]);
    const {rows:[event]} = await database.query('SELECT action,outcome,details FROM gateway.admin_audit_events WHERE request_id=$1',
      [secondRate.headers.get('x-request-id')]);
    assert.equal(event.action,'model.rate_publish');
    assert.equal(event.outcome,'success');
    assert.equal(event.details.previousRateId,firstRateId);
  });
  await withDatabaseOwner(()=>seed(admin,undefined,[{...resolveLiveUpstreams(upstreamEnv)[0],alias:model.code,model:'vendor/new-env-model'}]));
  assert.equal((await read(operatorCookie)).data.models.find(item=>item.code===model.code).rates.length,2);

  // A successful equal-price probe need not prove cache usage. Do not activate a cache split on that evidence.
  const equalRate = await write('rate-publish',{...revised,cachedUsd:'1.20',expectedRateId:secondRate.data.id});
  assert.equal(equalRate.status,201);
  const draft = await channelWrite(path+'/versions',{name:'无缓存指标渠道',credentialRef:'blue',
    bindings:[{...pair,upstreamModel:'vendor/no-cache',streaming:true,tokenField:'max_tokens'}],
    policy:{priority:0,weight:100,automaticFailover:false,autoPublishModels:[]}});
  assert.equal(draft.status,201);
  const noCacheVersion = draft.data.versionId;
  assert.equal((await channelWrite(path+'/test',{versionId:noCacheVersion,binding:0})).data.status,'passed');
  assert.equal((await channelWrite(path+'/enable',{versionId:noCacheVersion,reason:'无缓存指标测试'})).status,200);
  const cacheSplit = await write('rate-publish',{...revised,expectedRateId:equalRate.data.id});
  assert.equal(cacheSplit.status,409);
  assert.equal(cacheSplit.data.error.code,'model_cache_probe_required');

  const existing = await channelWrite('',{name:'环境模型接管',credentialRef:'blue',
    bindings:[{model:'value-chat',group:'value',upstreamModel:'vendor/managed',streaming:false,tokenField:'max_tokens'}],
    policy:{priority:0,weight:100,automaticFailover:false,autoPublishModels:[]}});
  assert.equal(existing.status,201);
  const adoptionVersion = existing.data.versionId;
  const adoptionPath = '/'+existing.data.id;
  assert.equal((await channelWrite(adoptionPath+'/test',{versionId:adoptionVersion,binding:0})).data.status,'passed');
  assert.equal((await channelWrite(adoptionPath+'/enable',{versionId:adoptionVersion,reason:'接管环境模型'})).status,200);
  const extended = await write('rate-publish',{...price,model:'value-chat',group,reason:'发布接管后的新分组'});
  assert.equal(extended.status,201);
  await withDatabaseOwner(()=>seed(admin,undefined,[{...resolveLiveUpstreams(upstreamEnv)[1],inputMicros:'900000',
    groups:[{code:group,name:'环境不能覆盖该分组',multiplierBps:10000}]}]));
  const extendedRates = (await read(operatorCookie)).data.models.find(item=>item.code==='value-chat').rates;
  assert.equal(extendedRates.find(rate=>rate.group===group).id,extended.data.id);
  assert.equal(extendedRates.find(rate=>rate.group==='value').inputMicros,'300000');
  assert.ok(!(await catalog()).some(row=>row.model==='value-chat' && row.groupId===createdGroup.data.id));
});

test('user administration enforces roles and suspends access without interrupting a dispatched charge', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const signIn = async name => {
    const response = await request('/api/session/login',loginPayload(name+'@example.test'));
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  };
  const adminCookie = await signIn('owner'), operatorCookie = await signIn('staff');
  const auditorCookie = await signIn('auditor'), previous = await signIn('member');
  const legacy = previous.split('~')[0];
  const endpoint = '/api/admin/users';
  const read = (sessionOverride,query='')=>request(endpoint+query,{sessionOverride});
  const write = (action,id,body,sessionOverride=adminCookie)=>request(endpoint+'/'+id+'/'+action,{method:'POST',body,sessionOverride});
  assert.equal((await read(previous)).status,403);
  assert.equal((await request('/api/dashboard',{sessionOverride:legacy})).status,200);
  assert.equal((await read(auditorCookie)).status,403);
  assert.match(await (await fetch(base+'/admin/users',{headers:{cookie:adminCookie}})).text(),/用户管理/);
  const exact = '?search='+member;
  const operatorView = (await read(operatorCookie,exact)).data.items[0];
  assert.equal(operatorView.id,member);
  assert.equal(operatorView.email,'m***@example.test');
  assert.equal(operatorView.wallet,null);
  assert.equal((await read(adminCookie,'?search=MEMBER&status=active')).data.items[0].email,'member@example.test');
  const first = (await read(adminCookie,'?limit=2')).data;
  const next = (await read(adminCookie,'?limit=2&cursor='+first.nextCursor)).data;
  assert.equal(first.items.length,2);
  assert.equal(next.items.length,2);
  assert.ok(!next.items.some(row=>first.items.some(item=>item.id===row.id)));

  const promote = {role:'operator',expectedRole:null,reason:'隔离角色验收'};
  assert.equal((await write('role',member,promote,operatorCookie)).status,403);
  assert.equal((await write('role',member,promote,adminCookie.split('; ')[0])).status,403);
  assert.equal((await write('role',owner,{...promote,expectedRole:'system_admin',role:null})).status,409);
  assert.equal((await write('role',member,promote)).status,200);
  assert.equal((await request('/api/admin/session',{sessionOverride:previous})).data.role,'operator');
  assert.equal((await write('role',member,{...promote,role:'auditor'})).status,409);

  const funding = await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3_600_000).toISOString()]));
  assert.equal((await request('/api/redeem',{method:'POST',sessionOverride:previous,body:{code:funding.code}})).status,200);
  const mock = (await request('/api/catalog',{sessionOverride:previous})).data.rates.find(row=>row.model==='mock-text');
  const key = (await request('/api/keys',{method:'POST',sessionOverride:previous,body:{name:'user-state',groupId:mock.groupId,rpm:10}})).data;
  assert.equal((await request(endpoint,{token:key.secret,session:false})).status,401);
  const call = ()=>request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,body:{model:'mock-text',
    messages:[{role:'user',content:'account suspension fixture'}],max_completion_tokens:128}});
  const running = call();
  let pending;
  for (let attempt=0;attempt<35 && !pending;attempt++) {
    pending = (await request('/api/usage?status=dispatched',{sessionOverride:previous})).data.items[0];
    if (!pending) await sleep(75);
  }
  assert.ok(pending);
  const suspension = {suspended:true,expectedRevision:'0',reason:'隔离停用验收'};
  assert.equal((await write('state',member,suspension,operatorCookie)).status,403);
  assert.equal((await write('state',owner,suspension)).status,409);
  assert.equal((await write('state',member,{...suspension,reason:'意外粘贴 token_hash='+fixtureInviteHash})).status,400);
  const paused = await write('state',member,suspension);
  assert.equal(paused.status,200);
  assert.equal((await read(adminCookie,exact+'&status=suspended')).data.items[0].status,'suspended');
  assert.equal((await request('/api/session/login',loginPayload('member@example.test'))).status,403);
  assert.equal((await request('/api/dashboard',{sessionOverride:previous})).status,401);
  assert.equal((await request('/api/admin/session',{sessionOverride:previous})).status,401);
  assert.equal((await request('/v1/models',{token:key.secret,session:false})).status,401);
  assert.equal((await call()).status,401);
  assert.equal((await running).status,200);
  assert.equal((await write('state',member,{...suspension,suspended:false})).status,409);
  assert.equal((await write('state',member,{...suspension,suspended:false,expectedRevision:paused.data.revision})).status,200);
  assert.equal((await request('/api/dashboard',{sessionOverride:previous})).status,401);
  assert.equal((await request('/api/dashboard',{sessionOverride:legacy})).status,401);
  const current = await signIn('member');
  const wallet = (await request('/api/dashboard',{sessionOverride:current})).data;
  assert.deepEqual([wallet.balanceMicros,wallet.heldMicros],['2250000','0']);
  const {data:history} = await request('/api/usage',{sessionOverride:current});
  assert.equal(history.items.length,1);
  const item = history.items[0];
  assert.deepEqual([item.id,item.reservedMicros,item.chargedMicros,item.releasedMicros,item.ledgerDeltaMicros],
    [pending.id,'2000000','750000','1250000','-750000']);
  assert.deepEqual((await read(adminCookie,exact)).data.items[0].wallet.balanceMicros,wallet.balanceMicros);
  assert.equal((await request('/v1/models',{token:key.secret,session:false})).status,200);
  const revoke = {role:null,expectedRole:'operator',reason:'隔离撤权验收'};
  assert.equal((await write('role',member,revoke)).status,200);
  assert.equal((await request('/api/admin/session',{sessionOverride:current})).status,403);
  assert.equal((await request('/api/dashboard',{sessionOverride:current})).status,200);
  await withDatabaseOwner(async()=>{
    const {rows:[event]} = await database.query('SELECT * FROM gateway.admin_audit_events WHERE request_id=$1',
      [paused.headers.get('x-request-id')]);
    assert.deepEqual([event.action,event.actor_user_id,event.target_user_id,event.outcome],['user.state',owner,member,'success']);
    assert.deepEqual(event.details,{before:false,after:true,revision:'1'});
  });
  await withDatabaseOwner(()=>database.exec(`ALTER TABLE gateway.admin_audit_events ADD CONSTRAINT fixture_block_user_audit
    CHECK (action<>'user.state') NOT VALID`));
  try {
    assert.equal((await write('state',member,{...suspension,expectedRevision:'2'})).status,500);
    assert.equal((await request('/api/dashboard',{sessionOverride:current})).status,200);
    assert.equal((await read(adminCookie,exact)).data.items[0].revision,'2');
  } finally {
    await withDatabaseOwner(()=>database.exec('ALTER TABLE gateway.admin_audit_events DROP CONSTRAINT fixture_block_user_audit'));
  }
  assert.equal((await write('role',member,{...promote,role:'system_admin'})).status,200);
  const competing = [{target:member,revision:'2',actor:adminCookie},{target:owner,revision:'0',actor:current}];
  const results = await Promise.all(competing.map(({target,revision,actor})=>write('state',target,{
    ...suspension,expectedRevision:revision,
  },actor)));
  const winner = results.findIndex(response=>response.status===200);
  assert.ok(winner>=0);
  const loser = 1-winner;
  assert.ok([401,403].includes(results[loser].status));
  assert.equal((await request('/api/admin/session',{sessionOverride:competing[winner].actor})).data.role,'system_admin');
  assert.equal((await write('state',competing[winner].target,{...suspension,suspended:false,
    expectedRevision:results[winner].data.revision},competing[winner].actor)).status,200);
  await changeAdminRole(member,null);
});

test('administrator deletion permanently revokes access and preserves in-flight accounting', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(deleteUser,'operator');
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const ownerCookie = await signIn('owner@example.test'), targetCookie = await signIn('delete@example.test');
  const operatorCookie = await signIn('staff@example.test');
  const route = '/api/admin/users';
  const change = (target,action,body,sessionOverride=ownerCookie)=>request(route+'/'+target+'/'+action,{method:'POST',sessionOverride,body});
  const deletion = {expectedRevision:'0',expectedRole:'operator',confirmation:deleteUser,reason:'隔离删除验收'};
  assert.equal((await change(deleteUser,'delete',deletion,operatorCookie)).status,403);
  assert.equal((await change(deleteUser,'delete',deletion,ownerCookie.split('; ')[0])).status,403);
  assert.equal((await change(owner,'delete',{...deletion,confirmation:owner,expectedRole:'system_admin'})).status,409);
  assert.equal((await change(deleteUser,'delete',{...deletion,confirmation:owner})).status,400);
  assert.equal((await change(deleteUser,'delete',{...deletion,expectedRole:null})).data.error.code,'user_role_changed');
  assert.equal((await change(deleteUser,'delete',{...deletion,expectedRevision:'1'})).data.error.code,'user_state_changed');

  const checkout = await withDatabaseOwner(async()=>{
    const {rows:[row]} = await database.query(`INSERT INTO gateway.stripe_orders(user_id,nonce,kind,price_id,amount_cents)
      VALUES ($1,gen_random_uuid(),'credit','price_fixture_deletion',500) RETURNING id`,[deleteUser]);
    return row.id;
  });
  assert.equal((await change(deleteUser,'delete',deletion)).data.error.code,'user_billing_open');
  await withDatabaseOwner(()=>database.query("UPDATE gateway.stripe_orders SET expires_at=now()-interval '1 minute' WHERE id=$1",[checkout]));
  assert.equal((await change(deleteUser,'delete',deletion)).data.error.code,'user_billing_open');
  await withDatabaseOwner(()=>database.query("UPDATE gateway.stripe_orders SET state='expired' WHERE id=$1",[checkout]));
  const subscription = await withDatabaseOwner(async()=>{
    const {rows:[row]} = await database.query(`INSERT INTO gateway.stripe_orders
      (user_id,nonce,kind,price_id,amount_cents,state,subscription_id,subscription_status)
      VALUES ($1,gen_random_uuid(),'subscription','price_fixture_deletion',1000,'paid','sub_fixture_deletion','active') RETURNING id`,[deleteUser]);
    return row.id;
  });
  assert.equal((await change(deleteUser,'delete',deletion)).data.error.code,'user_billing_open');
  await withDatabaseOwner(()=>database.query("UPDATE gateway.stripe_orders SET subscription_status='canceled' WHERE id=$1",[subscription]));

  const credit = await withDatabaseOwner(()=>redeemCommand(admin,['issue','3',new Date(Date.now()+3_600_000).toISOString()]));
  assert.equal((await request('/api/redeem',{method:'POST',sessionOverride:targetCookie,body:{code:credit.code}})).status,200);
  const mock = (await request('/api/catalog',{sessionOverride:targetCookie})).data.rates.find(row=>row.model==='mock-text');
  const key = (await request('/api/keys',{method:'POST',sessionOverride:targetCookie,body:{name:'delete-fixture',groupId:mock.groupId,rpm:10}})).data;
  await withDatabaseOwner(()=>database.exec(`ALTER TABLE gateway.admin_audit_events ADD CONSTRAINT fixture_block_delete_audit
    CHECK (action<>'user.delete') NOT VALID`));
  try {
    assert.equal((await change(deleteUser,'delete',deletion)).status,500);
    assert.equal((await request('/v1/models',{token:key.secret,session:false})).status,200);
    assert.equal((await request('/api/admin/session',{sessionOverride:targetCookie})).data.role,'operator');
  } finally {
    await withDatabaseOwner(()=>database.exec('ALTER TABLE gateway.admin_audit_events DROP CONSTRAINT fixture_block_delete_audit'));
  }
  const call = ()=>request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,body:{model:'mock-text',
    messages:[{role:'user',content:'deletion fixture'}],max_completion_tokens:128}});
  const running = call();
  let pending;
  for (let attempt=0;attempt<35 && !pending;attempt++) {
    pending = (await request('/api/usage?status=dispatched',{sessionOverride:targetCookie})).data.items[0];
    if (!pending) await sleep(75);
  }
  assert.ok(pending);
  const lateCredit = await withDatabaseOwner(()=>redeemCommand(admin,['issue','1',new Date(Date.now()+3_600_000).toISOString()]));
  const beforeAuth = deleteUserAuthChecks;
  const encoded = new TextEncoder();
  let submitRemainder;
  const input = new ReadableStream({start(controller) {
    controller.enqueue(encoded.encode('{"code":'));
    submitRemainder = ()=>{
      controller.enqueue(encoded.encode(JSON.stringify(lateCredit.code)+'}'));
      controller.close();
    };
  }});
  const lateRedemption = fetch(base+'/api/redeem',{method:'POST',duplex:'half',
    headers:{'content-type':'application/json',origin:base,cookie:targetCookie},body:input,signal:AbortSignal.timeout(10000)});
  let results;
  try {
    for (let attempt=0;attempt<40 && deleteUserAuthChecks===beforeAuth;attempt++) await sleep(25);
    assert.ok(deleteUserAuthChecks>beforeAuth,'the redemption must begin authentication before deletion');
    results = await Promise.all([change(deleteUser,'delete',deletion),change(deleteUser,'delete',deletion)]);
  } finally {
    submitRemainder();
  }
  assert.equal((await lateRedemption).status,401);
  assert.deepEqual(results.map(res=>res.status).sort(),[200,409]);
  const removed = results.find(res=>res.status===200);
  assert.equal(results.find(res=>res.status===409).data.error.code,'user_deleted');
  assert.equal((await request('/api/dashboard',{sessionOverride:targetCookie})).status,401);
  assert.equal((await request('/api/session/login',loginPayload('delete@example.test'))).status,403);
  assert.equal((await request('/v1/models',{token:key.secret,session:false})).status,401);
  assert.equal((await call()).status,401);
  assert.equal((await running).status,200);
  assert.equal((await change(deleteUser,'state',{suspended:false,expectedRevision:removed.data.revision,reason:'验证禁止恢复'})).data.error.code,'user_deleted');
  assert.equal((await change(deleteUser,'role',{role:'operator',expectedRole:null,reason:'验证禁止赋权'})).data.error.code,'user_deleted');
  await assert.rejects(changeAdminRole(deleteUser,'operator'),/active, confirmed/i);
  assert.deepEqual((await request(route+'?search='+deleteUser,{sessionOverride:ownerCookie})).data.items,[]);
  const archive = route+'?status=deleted&search='+deleteUser;
  assert.deepEqual((await request(archive,{sessionOverride:operatorCookie})).data.items,[]);
  const deleted = (await request(archive,{sessionOverride:ownerCookie})).data.items[0];
  assert.deepEqual([deleted.status,deleted.role,deleted.wallet.balanceMicros,deleted.wallet.heldMicros],['deleted',null,'2250000','0']);
  assert.ok(Date.parse(deleted.deletedAt));
  await withDatabaseOwner(async()=>{
    const {rows:[receipt]} = await database.query(`SELECT u.status,k.status AS key_status,u.reserved_micros::text,
      u.charged_micros::text,e.delta_micros::text FROM gateway.usage_requests u
      JOIN gateway.api_keys k ON k.id=u.key_id JOIN gateway.wallet_entries e ON e.request_id=u.id WHERE u.id=$1`,[pending.id]);
    assert.deepEqual(receipt,{status:'settled',key_status:'revoked',reserved_micros:'2000000',charged_micros:'750000',delta_micros:'-750000'});
    const {rows:[event]} = await database.query('SELECT action,actor_user_id,target_user_id,details FROM gateway.admin_audit_events WHERE request_id=$1',
      [removed.headers.get('x-request-id')]);
    assert.deepEqual([event.action,event.actor_user_id,event.target_user_id,event.details.after],['user.delete',owner,deleteUser,'deleted']);
  });
});

test('user invitations generate one link, preserve uncertain outcomes and use the existing login flow', async () => {
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const login = await request('/api/session/login',loginPayload('staff@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const issue = (email,operationId=crypto.randomUUID())=>request('/api/admin/users/invitations',{method:'POST',sessionOverride,body:{email,operationId}});
  const email = 'invite@example.test', operationId = crypto.randomUUID();
  const existing = await issue('owner@example.test');
  assert.equal(existing.status,409);
  assert.equal(existing.data.error.code,'invite_recipient_unavailable');
  const responses = await Promise.all([issue(email,operationId),issue(email,operationId),issue(email)]);
  assert.deepEqual(responses.map(response=>response.status).sort(),[201,409,409]);
  const issued = responses.find(response=>response.status===201);
  assert.equal(issued.data.link,base+'/invite#token_hash='+fixtureInviteHash);
  assert.match(issued.headers.get('cache-control'),/no-store/);
  assert.equal(inviteCalls.get(email),1);
  assert.equal((await issue(email,operationId)).data.error.code,'invite_already_issued');
  const unknownEmail = 'unknown-invite@example.test';
  const unknownId = crypto.randomUUID();
  assert.equal((await issue(unknownEmail,unknownId)).data.error.code,'invite_unknown');
  assert.equal((await issue(unknownEmail)).data.error.code,'invite_unknown');
  assert.equal(inviteCalls.get(unknownEmail),1);
  const environment = {GATEWAY_SECRET:'01'.repeat(32)};
  const reconcile = recipient=>withDatabaseOwner(()=>adminCommand(admin,['reconcile-invite',unknownId,recipient],environment));
  await assert.rejects(reconcile(unknownEmail),/still waiting/i);
  await withDatabaseOwner(()=>database.query(
    "UPDATE gateway.admin_user_invites SET started_at=clock_timestamp()-interval '3 minutes' WHERE id=$1",[unknownId]));
  await assert.rejects(reconcile(email),/does not match/i);
  const released = await reconcile(unknownEmail);
  assert.equal(released.status,'failed');
  assert.equal((await issue(unknownEmail)).data.error.code,'invite_unknown');
  assert.equal(inviteCalls.get(unknownEmail),2);
  const secret = 'fixture-invited-password';
  assert.equal((await request('/api/invite',{method:'POST',session:false,body:{token_hash:fixtureInviteHash,password:secret}})).status,200);
  const invited = await request('/api/session/login',loginPayload(email,secret));
  assert.equal(invited.status,200);
  const invitedCookie = invited.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/admin/session',{sessionOverride:invitedCookie})).status,403);
  await withDatabaseOwner(async()=>{
    const {rows} = await database.query(`SELECT action,outcome,reason,details FROM gateway.admin_audit_events
      WHERE action IN ('user.invite_started','user.invite_finished') AND (request_id=$1 OR details->>'operationId'=$2)`,[operationId,operationId]);
    assert.ok(rows.some(row=>row.action==='user.invite_started' && row.outcome==='success'));
    assert.ok(rows.some(row=>row.action==='user.invite_finished' && row.reason==='issued'));
    assert.doesNotMatch(JSON.stringify(rows),/@|sb_secret_fixture|token_hash|fixture-invited-password/);
  });
});

test('admin navigation on each module matches the current role and page', async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const all = ['/admin/channels','/admin/monitor','/admin/models','/admin/users','/admin/model-discount','/admin/invoices','/admin','/admin/login-logs','/admin/operation-logs','/admin/settings'];
  for (const [email,visible] of [
    ['owner@example.test',all],
    ['staff@example.test',all.filter(path=>!['/admin/login-logs','/admin/invoices'].includes(path))],
    ['auditor@example.test',['/admin','/admin/login-logs','/admin/operation-logs']],
  ]) {
    const login = await request('/api/session/login',loginPayload(email));
    const headers = {cookie:login.headers.get('set-cookie').split(';')[0]};
    for(const path of all.filter(path=>!visible.includes(path))){
      assert.equal((await fetch(base+path,{headers})).status,404,path+' not permitted');
    }
    for (const path of visible) {
      const page = await fetch(base+path,{headers});
      assert.equal(page.status,200);
      const nav = (await page.text()).match(/<nav aria-label="管理员后台">([\s\S]*?)<\/nav>/)?.[1];
      assert.ok(nav);
      const links = [...nav.matchAll(/<a\b([^>]+)>/g)].map(([,attrs])=>({
        href:attrs.match(/href="([^"]+)"/)?.[1],current:attrs.includes('aria-current="page"'),
      }));
      assert.deepEqual(links.map(link=>link.href),[...visible,'/dashboard']);
      assert.deepEqual(links.filter(link=>link.current).map(link=>link.href),[path]);
    }
  }
});

test('login logs are read-only, scoped and filterable without exposing login inputs',async ()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const [admin,operator,auditor,ordinary] = await Promise.all([
    signIn('owner@example.test'),signIn('staff@example.test'),signIn('auditor@example.test'),signIn('pilot-b@example.test'),
  ]);
  const endpoint = '/api/admin/login-logs';
  const read = (sessionOverride,query='') => request(endpoint+query,{sessionOverride});
  assert.equal((await read(operator)).status,403);
  assert.equal((await read(ordinary)).status,403);
  assert.equal((await request(endpoint,{session:false})).status,401);
  assert.match(await (await fetch(base+'/admin/login-logs',{headers:{cookie:admin}})).text(),/登录日志/);
  const good = await request('/api/session/login',loginPayload('pilot-b@example.test'));
  const bad = await request('/api/session/login',loginPayload('pilot-b@example.test','wrong-private-password'));
  const limit = await request('/api/session/login',loginPayload('limited@example.test'));
  const readOne = async (session,id)=> (await read(session,'?requestId='+id)).data.items[0];
  const found = await readOne(admin,good.headers.get('x-request-id'));
  const refused = await readOne(auditor,bad.headers.get('x-request-id'));
  const limited = await readOne(auditor,limit.headers.get('x-request-id'));
  assert.deepEqual([found.userId,found.outcome,refused.userId,refused.outcome,limited.outcome],
    [secondary,'success',null,'failure','rate_limited']);
  assert.equal(found.identifier,refused.identifier);
  assert.match(found.identifier,/^[0-9a-f]{12}$/);
  assert.doesNotMatch(JSON.stringify([found,refused,limited]),/@example\.test|wrong-private-password|identifier_digest|access_token/);
  const byCode = (await read(auditor,'?identifier='+found.identifier+'&outcome=failure')).data.items;
  assert.ok(byCode.some(event=>event.requestId===refused.requestId));
  const first = (await read(admin,'?limit=2')).data;
  const next = (await read(admin,'?limit=2&cursor='+first.nextCursor)).data;
  assert.equal(first.items.length,2);
  assert.equal(next.items.length,2);
  assert.ok(next.items.every(event=>first.items.every(before=>before.requestId!==event.requestId)));
  assert.equal((await read(admin,'?from=2090-01-01T00%3A00%3A00Z')).data.items.length,0);
  assert.equal((await read(admin,'?limit=51')).status,400);
  assert.equal((await read(admin,'?from=0000-01-01T00%3A00%3A00Z')).status,400);
  assert.equal((await read(admin,'?from=2026-11-21T23%3A00%3A00%2B23%3A59')).status,200);
});

test('operation logs keep operator reads actor-scoped and expose only approved audit fields',async ()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const [admin,operator,auditor,ordinary] = await Promise.all([
    signIn('owner@example.test'),signIn('staff@example.test'),signIn('auditor@example.test'),signIn('audit-credit@example.test'),
  ]);
  const endpoint = '/api/admin/operation-logs';
  const read = (sessionOverride,query='') => request(endpoint+query,{sessionOverride});
  const [issue,remove,probe] = Array.from({length:3},()=>crypto.randomUUID());
  const [codeId,channelId] = Array.from({length:2},()=>crypto.randomUUID());
  await withDatabaseOwner(async()=>{
    await database.query(`INSERT INTO gateway.admin_audit_events(request_id,occurred_at,action,outcome,reason,actor_user_id,target_user_id,details)
      VALUES ($1,'2040-01-01T00:00:00Z','redeem.issue','success','issued',$4,NULL,$7),
        ($2,'2040-01-01T00:00:00Z','user.delete','success','timeout',$5,$6,$8),
        ($3,'2040-01-01T00:00:00Z','channel.probe_finished','denied','timeout',$5,NULL,$9)`,
      [issue,remove,probe,staff,owner,secondary,
        {codeId,amountMicros:'3000000',secret:'otc_PRIVATE',before:'free-text-private'},
        {before:{suspended:false,role:'operator',password:'private-pwd'},after:'deleted',revokedKeys:2,notes:'private-notes'},
        {channelId,elapsedMs:1000,credentialRef:'private-ref'}]);
  });
  assert.equal((await read(ordinary)).status,403);
  assert.match(await (await fetch(base+'/admin/operation-logs',{headers:{cookie:operator}})).text(),/操作日志/);
  const own = (await read(operator,'?object='+codeId)).data.items;
  assert.equal(own.length,1);
  assert.equal(own[0].requestId,issue);
  assert.equal(own[0].details.amountMicros,'3000000');
  assert.deepEqual((await read(operator,'?actorId='+owner)).data.items,[]);
  assert.deepEqual((await read(operator,'?cursor='+remove)).data.items,[]);
  const archived = (await read(auditor,'?action=user.delete&object='+secondary)).data.items.find(event=>event.requestId===remove);
  assert.deepEqual([archived.actorId,archived.targetId,archived.reason], [owner,secondary,'recorded']);
  assert.deepEqual(archived.details.before,{suspended:false,role:'operator'});
  assert.equal(archived.details.after,'deleted');
  const timed = (await read(admin,'?outcome=denied&object='+channelId)).data.items[0];
  assert.equal(timed.requestId,probe);
  assert.equal(timed.reason,'timeout');
  assert.doesNotMatch(JSON.stringify([own,archived,timed]),/private-|otc_PRIVATE|credentialRef|password/);
  const timeFilter = '?limit=2&from=2040-01-01T00%3A00%3A00Z&to=2040-01-02T00%3A00%3A00Z';
  const first = (await read(auditor,timeFilter)).data;
  const second = (await read(auditor,timeFilter+'&cursor='+first.nextCursor)).data;
  assert.deepEqual([...first.items,...second.items].map(row=>row.requestId),[issue,remove,probe].sort().reverse());
  const issued = await request('/api/admin/redeem-codes',{method:'POST',sessionOverride:admin,body:{
    amountUsd:'1',expiresAt:new Date(Date.now()+3600_000).toISOString(),operationId:crypto.randomUUID(),
  }});
  assert.equal(issued.status,201);
  const recorded = (await read(auditor,'?requestId='+issued.headers.get('x-request-id'))).data.items[0];
  assert.deepEqual([recorded.action,recorded.details.amountMicros],['redeem.issue','1000000']);
  assert.doesNotMatch(JSON.stringify(recorded),/otc_/);
  const redeemed = await request('/api/redeem',{method:'POST',sessionOverride:ordinary,body:{code:issued.data.code}});
  assert.equal(redeemed.status,200);
  const credited = (await read(auditor,'?action=redeem.credit&object='+issued.data.id)).data.items[0];
  assert.deepEqual([credited.actorId,credited.reason,credited.details.receiptId],[auditCreditUser,'credited',redeemed.data.receipt.id]);
  const untrusted = 'fixture-credential-looking-model-code';
  const failedModel = await request('/api/admin/models/state',{method:'POST',sessionOverride:admin,body:{
    code:untrusted,enabled:false,reason:'隔离日志脱敏',
  }});
  assert.equal(failedModel.status,404);
  const rejectedModel = (await read(auditor,'?requestId='+failedModel.headers.get('x-request-id'))).data.items[0];
  assert.equal(rejectedModel.action,'model.state');
  assert.doesNotMatch(JSON.stringify(rejectedModel),new RegExp(untrusted));
  assert.equal((await request(endpoint,{method:'DELETE',sessionOverride:admin})).status,404);
  await changeAdminRole(staff,null);
  assert.equal((await read(operator)).status,403);
  await changeAdminRole(staff,'operator');
});

test('Stripe sandbox checkout uses signed paid events and credits the wallet exactly once', async () => {
  const login = await request('/api/session/login',loginPayload('pilot-a@example.test'));
  const sessionOverride = login.headers.get('set-cookie').split(';')[0];
  const {data:before} = await request('/api/dashboard',{sessionOverride});
  const body = {kind:'credit',nonce:crypto.randomUUID()};
  assert.equal((await request('/api/billing/checkout',{method:'POST',body,sessionOverride})).status,503);
  const {data:{rates}} = await request('/api/catalog',{sessionOverride});
  const live = rates.find(rate=>rate.upstream==='compatible');
  const {data:key} = await request('/api/keys',{method:'POST',sessionOverride,
    body:{name:'prior provider key',groupId:live.groupId,rpm:10}});
  await enableStripeFixture();
  assert.ok((await request('/api/catalog',{sessionOverride})).data.rates.every(rate=>rate.upstream==='mock'));
  const forbiddenBeforePayment = await request('/v1/chat/completions',{method:'POST',session:false,token:key.secret,
    body:{model:live.model,messages:[{role:'user',content:'must never dispatch'}],max_completion_tokens:16}});
  assert.equal(forbiddenBeforePayment.status,400);
  assert.equal((await request('/api/usage?key_id='+key.id,{sessionOverride})).data.items.length,0);
  await assert.rejects(database.query(`INSERT INTO gateway.usage_requests
    (user_id,key_id,group_id,model_id,rate_id,upstream_model_snapshot,reserved_micros,status)
    SELECT k.user_id,k.id,k.group_id,m.id,r.id,m.upstream_model,1,'dispatched'
    FROM gateway.api_keys k JOIN gateway.model_rates r ON r.group_id=k.group_id
    JOIN gateway.models m ON m.id=r.model_id WHERE k.id=$1 AND m.code=$2 AND r.closed_at IS NULL`,[key.id,live.model]),
  {code:'23514',message:/Stripe sandbox prevents real upstream dispatch/});
  const order = await request('/api/billing/checkout',{method:'POST',body,sessionOverride});
  assert.equal(order.status,200);
  assert.match(order.data.url,/^https:\/\/checkout\.stripe\.com\//);
  const duplicate = await request('/api/billing/checkout',{method:'POST',body,sessionOverride});
  assert.deepEqual(duplicate.data,order.data);
  const object = {object:'checkout.session',id:'cs_test_'+order.data.id.replaceAll('-',''),mode:'payment',
    client_reference_id:order.data.id,livemode:false,amount_total:500,currency:'usd',payment_intent:'pi_fixture_credit',
    metadata:{opentoken_order:order.data.id,opentoken_price:'price_fixture_credit'},payment_status:'paid'};
  assert.equal(await stripeEvent('checkout.session.completed',object,{valid:false}),400);
  assert.equal(await stripeEvent('checkout.session.completed',object,{live:true}),400);
  assert.equal(await stripeEvent('checkout.session.completed',{...object,payment_status:'unpaid'}),200);
  assert.equal(await stripeEvent('checkout.session.completed',{...object,amount_total:499}),500);
  assert.equal((await request('/api/dashboard',{sessionOverride})).data.balanceMicros,before.balanceMicros);
  assert.equal(await stripeEvent('checkout.session.completed',object,{id:'evt_fixture_credit'}),200);
  assert.equal(await stripeEvent('checkout.session.completed',object,{id:'evt_fixture_credit'}),200);
  assert.equal(await stripeEvent('checkout.session.async_payment_succeeded',object),200);
  const {data:after} = await request('/api/dashboard',{sessionOverride});
  assert.equal(BigInt(after.balanceMicros)-BigInt(before.balanceMicros),5_000_000n);
  const {data:{orders}} = await request('/api/billing',{sessionOverride});
  assert.equal(orders.find(item=>item.id===order.data.id).state,'paid');
  const another = await request('/api/session/login',loginPayload('pilot-b@example.test'));
  assert.deepEqual((await request('/api/billing',{sessionOverride:another.headers.get('set-cookie').split(';')[0]})).data.orders,[]);
});

test('Stripe sandbox subscription reflects authoritative status and protects the customer portal', async () => {
  await enableStripeFixture();
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.get('set-cookie').split(';')[0];
  const sessionOverride = await signIn('pilot-a@example.test');
  const body = {kind:'subscription',nonce:crypto.randomUUID()};
  const order = await request('/api/billing/checkout',{method:'POST',body,sessionOverride});
  assert.equal(order.status,200);
  const id = order.data.id;
  const metadata = {opentoken_order:id,opentoken_price:'price_fixture_monthly'};
  const subscription = 'sub_'+id.replaceAll('-','');
  const record = async () => (await request('/api/billing',{sessionOverride})).data.orders.find(item=>item.id===id);
  await database.query("UPDATE gateway.stripe_orders SET checkout_id=NULL,expires_at=now()-interval '1 minute' WHERE id=$1",[id]);
  const delayed = await request('/api/billing/checkout',{method:'POST',sessionOverride,
    body:{kind:'subscription',nonce:crypto.randomUUID()}});
  assert.equal(delayed.status,409,'A completed Stripe checkout with delayed webhooks still blocks a replacement');
  assert.equal(await stripeEvent('customer.subscription.created',{id:subscription,metadata}),200);
  assert.equal((await record()).subscriptionStatus,'active');
  assert.equal(await stripeEvent('checkout.session.completed',{
    object:'checkout.session',id:'cs_test_'+id.replaceAll('-',''),mode:'subscription',client_reference_id:id,livemode:false,
    amount_total:1000,currency:'usd',metadata,payment_status:'paid',subscription,customer:'cus_fixture',
  }),200);
  assert.equal((await record()).state,'paid');
  const anotherCheckout = await request('/api/billing/checkout',{method:'POST',sessionOverride,
    body:{kind:'subscription',nonce:crypto.randomUUID()}});
  assert.equal(anotherCheckout.status,409);
  const portal = await request('/api/billing/portal',{method:'POST',sessionOverride});
  assert.equal(portal.data.url,'https://billing.stripe.com/p/session/fixture');
  const otherPortal = await request('/api/billing/portal',{method:'POST',sessionOverride:await signIn('pilot-b@example.test')});
  assert.equal(otherPortal.status,404);
  const initialPeriod = (await record()).periodEnd;
  const beforeRenewal = (await request('/api/dashboard',{sessionOverride})).data;
  const now=Math.floor(Date.now()/1000);
  const invoice = {id:'in_fixture_renewal',livemode:false,status:'paid',currency:'usd',amount_paid:1000,
    billing_reason:'subscription_cycle',parent:{subscription_details:{subscription}},
    lines:{has_more:false,data:[{amount:1000,pricing:{price_details:{price:'price_fixture_monthly'}},period:{start:now-1,end:now+7_200}}]}};
  assert.equal(await stripeEvent('invoice.paid',invoice,{id:'evt_fixture_renewal'}),200);
  const renewed = await record();
  assert.equal(renewed.subscriptionStatus,'active');
  assert.ok(Date.parse(renewed.periodEnd)>Date.parse(initialPeriod),'A paid renewal must advance the displayed period');
  assert.equal(await stripeEvent('invoice.paid',invoice,{id:'evt_fixture_renewal'}),200);
  assert.equal((await record()).periodEnd,renewed.periodEnd);
  assert.equal((await request('/api/billing',{sessionOverride})).data.invoices.length,1);
  await changeAdminRole(owner,'system_admin','initial_setup');
  const invoiceAdmin=await request('/api/session/login',loginPayload('owner@example.test'));
  const invoiceHeaders={cookie:invoiceAdmin.headers.get('set-cookie').split(';')[0]};
  const invoiceView=await fetch(base+'/admin/invoices?q=fixture_renewal&kind=subscription_cycle',{headers:invoiceHeaders});
  assert.equal(invoiceView.status,200);
  assert.match(await invoiceView.text(),/in_fixture_renewal/);
  const filteredView=await fetch(base+'/admin/invoices?kind=subscription_create',{headers:invoiceHeaders});
  assert.equal(filteredView.status,200);
  assert.doesNotMatch(await filteredView.text(),/in_fixture_renewal/);
  assert.equal((await request('/api/billing',{sessionOverride})).data.limits.rpm,60);
  const proDashboard=(await request('/api/dashboard',{sessionOverride})).data;
  assert.deepEqual([proDashboard.accountRpmLimit,proDashboard.keySlotLimit],[60,20]);
  assert.equal((await request('/api/dashboard',{sessionOverride})).data.balanceMicros,beforeRenewal.balanceMicros);
  assert.equal(await stripeEvent('invoice.payment_failed',{parent:{subscription_details:{subscription}}}),200);
  assert.equal((await record()).subscriptionStatus,'past_due');
  assert.equal(await stripeEvent('customer.subscription.deleted',{id:subscription,metadata}),200);
  assert.equal((await record()).subscriptionStatus,'canceled');
  assert.equal(await stripeEvent('customer.subscription.updated',{id:subscription,metadata}),200);
  assert.equal((await record()).subscriptionStatus,'canceled');

  const abandoned = (await database.query(`INSERT INTO gateway.stripe_orders
    (user_id,nonce,kind,price_id,amount_cents,created_at,expires_at)
    VALUES ($1,$2,'subscription','price_fixture_monthly',1000,now()-interval '1 hour',now()-interval '15 minutes')
    RETURNING id`,[primary,crypto.randomUUID()])).rows[0];
  const replacement = await request('/api/billing/checkout',{method:'POST',sessionOverride,
    body:{kind:'subscription',nonce:crypto.randomUUID()}});
  assert.equal(replacement.status,200,'A proven absent Stripe session no longer blocks a new subscription');
  const {data:{orders}} = await request('/api/billing',{sessionOverride});
  assert.equal(orders.find(item=>item.id===abandoned.id).state,'expired');
});

test('a signed refund event updates a scoped order and the wallet once',async ()=>{
  await enableStripeFixture();
  const sessionOverride=(await request('/api/session/login',loginPayload('pilot-b@example.test'))).headers.get('set-cookie').split(';')[0];
  const nonce=crypto.randomUUID();
  const checkout=await request('/api/billing/checkout',{method:'POST',sessionOverride,body:{kind:'credit',amountCents:2000,nonce}});
  assert.equal(checkout.status,200);
  assert.equal((await request('/api/billing/checkout',{method:'POST',sessionOverride,body:{kind:'credit',amountCents:500,nonce}})).status,409);
  const order=checkout.data.id, refund=crypto.randomUUID();
  const charge={id:'cs_test_'+order.replaceAll('-',''),mode:'payment',client_reference_id:order,livemode:false,
    amount_total:2000,currency:'usd',metadata:{opentoken_order:order,opentoken_price:'price_fixture_credit_20'},
    payment_status:'paid',payment_intent:'pi_'+order};
  assert.equal(await stripeEvent('checkout.session.completed',charge),200);
  const before=(await request('/api/dashboard',{sessionOverride})).data;
  await database.exec('RESET ROLE');
  try {await database.query("SELECT gateway.approve_stripe_refund($1,$2,200,'operator')",[refund,order]);}
  finally {await database.exec('SET ROLE opentoken_app');}
  const held=(await request('/api/dashboard',{sessionOverride})).data;
  assert.equal(BigInt(before.availableMicros)-BigInt(held.availableMicros),2_000_000n);
  assert.equal(held.refundHeldMicros,'2000000');
  const event={id:'re_fixture_'+order.replaceAll('-','')+'_'+refund.replaceAll('-','')+'_succeeded',metadata:{opentoken_refund:refund}};
  assert.equal(await stripeEvent('refund.created',event,{valid:false}),400);
  assert.equal(await stripeEvent('refund.created',event,{id:'evt_fixture_partialrefund'}),200);
  assert.equal(await stripeEvent('refund.created',event,{id:'evt_fixture_partialrefund'}),200);
  assert.equal(await stripeEvent('refund.updated',event),200);
  const {data:ledger}=await request('/api/wallet/entries?kind=stripe_refund',{sessionOverride});
  assert.equal(ledger.items.length,1);
  assert.equal(ledger.items[0].deltaMicros,'-2000000');
  const {data:billing}=await request('/api/billing',{sessionOverride});
  assert.deepEqual(billing.rechargeOptions,[500,2000]);
  assert.equal(billing.orders.find(item=>item.id===order).refundedCents,200);
  const another=(await request('/api/session/login',loginPayload('pilot-a@example.test'))).headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/billing',{sessionOverride:another})).data.orders.some(item=>item.id===order),false);
});
test('system settings publish atomically, enforce operator limits, and roll back by appending an audited version',async ()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  await changeAdminRole(auditStaff,'auditor');
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
  await changeAdminRole(identities.get('settings-operator@example.test'),'operator');
  const admin = await signIn('owner@example.test'), operator = await signIn('settings-operator@example.test');
  const auditor = await signIn('auditor@example.test'), member = await signIn('pilot-b@example.test');
  const endpoint = '/api/admin/settings';
  const read = sessionOverride => request(endpoint,{sessionOverride});
  const initial = await read(admin);
  assert.equal(initial.status,200);
  const original = initial.data.current;
  const settingsScreen = cookie=>fetch(base+'/admin/settings',{headers:{cookie}});
  assert.match(await (await settingsScreen(admin)).text(),/发布设置/);
  assert.doesNotMatch(await (await settingsScreen(operator)).text(),/发布设置/);
  assert.equal((await settingsScreen(member)).status,404);
  assert.equal(original.version,0);
  assert.equal(original.singleMicros,'2000000');
  assert.equal((await read(operator)).data.history,undefined);
  for (const session of [auditor,member]) assert.equal((await read(session)).status,403);
  assert.equal((await request(endpoint,{session:false,token:'fixture-gateway-key'})).status,401);
  for (const query of ['fromDay=2026-11-02&throughDay=2026-11-01','fromDay=0000-01-01']) {
    assert.equal((await request('/api/usage?'+query,{sessionOverride:member})).status,400);
  }
  const settings = {announcement:'测试服务公告',supportUrl:'https://support.example.test/help',timeZone:'Asia/Shanghai',
    singleMicros:'1',dailyMicros:'2'};
  const change = {expectedVersion:0,settings,reason:'试点调整'};
  const send = (sessionOverride,body) => request(endpoint,{method:'POST',sessionOverride,body});
  await withDatabaseOwner(()=>database.exec("ALTER TABLE gateway.admin_audit_events ADD CONSTRAINT fixture_settings_audit CHECK (action<>'settings.publish') NOT VALID"));
  try {
    assert.equal((await send(admin,change)).status,500);
    assert.equal((await read(admin)).data.current.version,0);
  } finally {
    await withDatabaseOwner(()=>database.exec('ALTER TABLE gateway.admin_audit_events DROP CONSTRAINT fixture_settings_audit'));
  }
  assert.equal((await send(operator,change)).status,403);
  assert.equal((await send(admin.split('; ')[0],change)).status,403);
  for (const invalid of [{stripeLive:true},{timeZone:'Invalid/Zone'},{supportUrl:'javascript:alert(1)'},{dailyMicros:'-1'}])
    assert.equal((await send(admin,{...change,settings:{...settings,...invalid}})).status,400);
  const race = await Promise.all([send(admin,change),send(admin,change)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const published = race.find(r=>r.status===200);
  const page = await fetch(base+'/dashboard',{headers:{cookie:member}});
  assert.match(await page.text(),/测试服务公告/);
  const issue = await request('/api/admin/redeem-codes',{method:'POST',sessionOverride:operator,body:{
    operationId:crypto.randomUUID(),amountUsd:'1',expiresAt:new Date(Date.now()+3600000).toISOString()}});
  assert.equal(issue.data.error.code,'operator_single_limit');
  const small = () => request('/api/admin/redeem-codes',{method:'POST',sessionOverride:operator,body:{
    operationId:crypto.randomUUID(),amountUsd:'0.000001',expiresAt:new Date(Date.now()+3600000).toISOString()}});
  assert.equal((await small()).status,201);
  assert.equal((await small()).status,201);
  assert.equal((await small()).data.error.code,'operator_daily_limit');
  const rollback = await send(admin,{expectedVersion:1,restoreVersion:0,reason:'回到原设置'});
  assert.equal(rollback.status,200);
  assert.equal((await small()).status,201);
  const after = (await read(admin)).data;
  assert.deepEqual(after.current,{...original,version:2});
  assert.deepEqual(after.history.map(row=>row.version),[2,1,0]);
  for (const [res,action,before,afterVersion] of [[published,'settings.publish',0,1],[rollback,'settings.rollback',1,2]]) {
    const {data:{items:[event]}} = await request('/api/admin/operation-logs?requestId='+res.headers.get('x-request-id'),{sessionOverride:auditor});
    assert.deepEqual([event.action,event.details.before,event.details.after],[action,before,afterVersion]);
  }
  await assert.rejects(database.query('SELECT * FROM gateway.setting_versions'),{code:'42501'});
  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {checkSettingsAndPermissions}=await import('./stage14-browser.mjs');
    await checkSettingsAndPermissions(base,original);
  }
});

test('readiness detects missing console display privileges',async ()=>{
  await withDatabaseOwner(()=>database.exec('REVOKE EXECUTE ON FUNCTION gateway.site_display() FROM opentoken_app'));
  try {
    await assert.rejects(check(admin),/privileges/);
    const deadline = Date.now()+17_000;
    let response = await request('/api/health',{session:false});
    while (response.status===200 && Date.now()<deadline) {
      await sleep(250);
      response = await request('/api/health',{session:false});
    }
    assert.equal(response.status,503);
  } finally {
    await withDatabaseOwner(()=>database.exec('GRANT EXECUTE ON FUNCTION gateway.site_display() TO opentoken_app'));
  }
});

test('release rehearsal reconciles a managed credit and both call modes to the same account',async ()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(auditStaff,'auditor');
  const signIn = async email => (await request('/api/session/login',loginPayload(email))).headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const operator = await signIn('owner@example.test'), auditor = await signIn('auditor@example.test');
  const user = await signIn('release-fixture@example.test');
  const account = path => request(path,{sessionOverride:user});
  const issue = await request('/api/admin/redeem-codes',{method:'POST',sessionOverride:operator,body:{
    amountUsd:'3',operationId:crypto.randomUUID(),expiresAt:new Date(Date.now()+3600000).toISOString()}});
  assert.equal(issue.status,201);
  const redemption = await request('/api/redeem',{method:'POST',sessionOverride:user,body:{code:issue.data.code}});
  assert.equal(redemption.data.wallet.balanceMicros,'3000000');
  const groupId = (await account('/api/catalog')).data.rates.find(rate=>rate.model==='mock-text').groupId;
  const key = await request('/api/keys',{method:'POST',sessionOverride:user,body:{name:'release rehearsal',groupId,rpm:10}});
  assert.equal(key.status,201);
  assert.equal((await request('/api/admin/settings',{session:false,token:key.data.secret})).status,401);
  const ids = [];
  for (const stream of [false,true]) {
    const response = await fetch(base+'/v1/chat/completions',{method:'POST',headers:{
      'content-type':'application/json',authorization:'Bearer '+key.data.secret},
      body:JSON.stringify({model:'mock-text',messages:[{role:'user',content:'Release rehearsal'}],stream,max_completion_tokens:128})});
    assert.equal(response.status,200);
    if (stream) assert.match(await response.text(),/data: \[DONE\]/);
    else assert.ok((await response.json()).choices[0].message.content);
    const id = response.headers.get('x-request-id');
    const row = (await account('/api/usage?request_id='+id)).data.items[0];
    assert.deepEqual([row.status,row.reservedMicros,row.chargedMicros,row.releasedMicros,row.ledgerDeltaMicros],
      ['settled','2000000','750000','1250000','-750000']);
    ids.push(id);
  }
  const wallet = (await account('/api/dashboard')).data;
  assert.deepEqual([wallet.balanceMicros,wallet.heldMicros,wallet.chargedMicros],['1500000','0','1500000']);
  const ledger = (await account('/api/wallet/entries')).data.items;
  assert.equal(ledger.length,3);
  assert.equal(ledger.find(row=>row.kind==='redemption').id,redemption.data.receipt.id);
  assert.deepEqual(ledger.filter(row=>row.kind==='usage').map(row=>row.requestId).sort(),ids.sort());
  const audit = (await request('/api/admin/operation-logs?action=redeem.credit&object='+issue.data.id,{sessionOverride:auditor})).data.items;
  assert.equal(audit[0].details.receiptId,redemption.data.receipt.id);
  const visible = JSON.stringify([ledger,audit,(await account('/api/keys')).data]);
  for (const secret of [key.data.secret,issue.data.code]) assert.equal(visible.includes(secret),false);
});

test('personal discount snapshot and directory edits stay isolated from other users and in-flight billing',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const id=crypto.randomUUID(),email='discount-test@example.test';
  identities.set(email,id);
  await withDatabaseOwner(async()=>{
    await database.query('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES ($1,$2,now())',[id,email]);
    await seed(admin,email,resolveLiveUpstreams(upstreamEnv));
  });
  const logins=await Promise.all(['owner@example.test','staff@example.test',email].map(name=>request('/api/session/login',loginPayload(name))));
  const [adminCookie,operatorCookie,userCookie]=logins.map(l=>l.headers.getSetCookie().map(c=>c.split(';')[0]).join('; '));
  const write=(body,sessionOverride=adminCookie)=>request('/api/admin/directory',{sessionOverride,method:'POST',body});
  const read=(url,sessionOverride=adminCookie)=>request(url,{sessionOverride});
  const vendor={kind:'vendor',name:'QA metadata',body:{icon:'QA',description:'sample'},expected:null};
  const savedVendor=await write(vendor);
  assert.equal(savedVendor.status,200);
  const presentation={kind:'model',name:'mock-text',expected:null,body:{match:'精确',vendor:vendor.name,icon:'QA',description:'public-mock-directory',
    provider:'',offer:'',tags:'',types:'',input:'',output:'',context:'',spec:'',maxInput:'',maxOutput:'',maxReasoning:'',released:'',
    enabled:true,sync:false,featured:true,weight:40,endpoints:{chat:{method:'POST',path:'/v1/chat/completions'}}}};
  const saved=await write(presentation);
  assert.equal(saved.status,200);
  const marketHtml=await (await fetch(base+'/')).text();
  assert.match(marketHtml,/public-mock-directory/);
  assert.match(marketHtml,new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'/v1/chat/completions'));
  assert.match(marketHtml,/aria-label="复制 mock-text 的 chat 接入地址"/);
  for(const bad of ['http://api.example.test/v1/chat/completions','/v2/chat/completions','ftp://api.example.test/v1/chat',
    'https://api.example.test/v1/chat/completions?x=1','https://api.example.test/v1/../chat','https://user:pw@api.example.test/v1/chat',`/v1/${'a'.repeat(200)}`]){
    const rejected=await write({...presentation,body:{...presentation.body,endpoints:{chat:{method:'POST',path:bad}}},expected:saved.data.requestId});
    assert.equal(rejected.status,400,'endpoint path should be rejected: '+bad);
  }
  const fullEndpoint='https://api.example.test/v1/chat/completions';
  const fullSaved=await write({...presentation,body:{...presentation.body,endpoints:{chat:{method:'POST',path:fullEndpoint}}},expected:saved.data.requestId});
  assert.equal(fullSaved.status,200);
  const fullHtml=await (await fetch(base+'/')).text();
  assert.ok(fullHtml.includes(fullEndpoint));
  assert.match(fullHtml,/aria-label="复制 mock-text 的 chat 接入地址"/);
  const backSaved=await write({...presentation,expected:fullSaved.data.requestId});
  assert.equal(backSaved.status,200);
  const savedRequestId=backSaved.data.requestId;
  assert.equal((await write({...vendor,body:null,expected:savedVendor.data.requestId})).status,409);
  const hidden=await write({...presentation,body:{...presentation.body,featured:false},expected:savedRequestId});
  assert.equal(hidden.status,200);
  assert.doesNotMatch(await (await fetch(base+'/')).text(),/public-mock-directory/);
  assert.equal((await write({...presentation,body:null,expected:hidden.data.requestId})).status,200);
  assert.equal((await write({...vendor,body:null,expected:savedVendor.data.requestId})).status,200);
  const profile={kind:'profile',name:id,body:{username:'qa-discount',displayName:'目录验收',note:'private note'},expected:null};
  assert.equal((await write(profile,operatorCookie)).status,403);
  assert.equal((await write(profile)).status,200);
  assert.equal((await read('/api/admin/users?search='+encodeURIComponent('目录验收'))).data.items[0].id,id);
  assert.doesNotMatch(JSON.stringify((await read('/api/admin/users?search='+id,operatorCookie)).data),/private note|qa-discount/);
  const price=async user=>(await read('/api/catalog',user)).data.rates.find(r=>r.model==='mock-text'&&r.groupName==='试点分组');
  const personal={kind:'discount',name:'mock-text',target:id,body:{percent:50},expected:null};
  assert.equal((await write(personal,userCookie)).status,403);
  assert.equal((await write(personal,operatorCookie)).status,403);
  assert.equal((await write({...personal,body:{percent:101}})).status,400);
  assert.equal((await read('/api/admin/discounts',userCookie)).status,403);
  const add=await write(personal);
  assert.equal(add.status,200);
  assert.equal((await write(personal)).status,409);
  assert.equal((await read('/api/admin/discounts')).data.items.find(d=>d.userId===id).username,'qa-discount');
  assert.equal((await price(adminCookie)).multiplierBps,10000);
  const rate=await price(userCookie);
  assert.equal(rate.multiplierBps,5000);
  const key=await request('/api/keys',{method:'POST',sessionOverride:userCookie,body:{name:'discount',groupId:rate.groupId,rpm:20}});
  assert.equal(key.status,201);
  assert.ok((await read('/api/admin/users?group=pilot')).data.items.some(u=>u.id===id));
  const run=()=>request('/v1/chat/completions',{method:'POST',session:false,token:key.data.secret,
    body:{model:'mock-text',messages:[{role:'user',content:'A local demo'}],max_completion_tokens:128}});
  const call=run();
  let hold;
  for(let i=0;i<50&&!hold;i++){
    hold=(await read('/api/usage?status=dispatched',userCookie)).data.items[0];if(!hold)await sleep(45);
  }
  assert.equal(hold.reservedMicros,'1000000');
  const edit=await write({...personal,body:{percent:25},expected:add.data.requestId});
  assert.equal(edit.status,200);
  assert.equal((await call).status,200);
  const bill=async requestId=>(await read('/api/usage?request_id='+requestId,userCookie)).data.items[0];
  const first=await bill(hold.id);
  assert.deepEqual([first.chargedMicros,first.releasedMicros,first.ledgerDeltaMicros],['375000','625000','-375000']);
  const next=await run();
  const second=await bill(next.data.id);
  assert.deepEqual([second.reservedMicros,second.chargedMicros,second.ledgerDeltaMicros],['500000','187500','-187500']);
  assert.equal((await write({...personal,body:null,expected:add.data.requestId})).status,409);
  assert.equal((await write({...personal,body:null,expected:edit.data.requestId})).status,200);
  assert.equal((await price(userCookie)).multiplierBps,10000);
  assert.equal((await bill(hold.id)).chargedMicros,'375000');
  const audit=await read('/api/admin/operation-logs?action=model.discount');
  assert.equal(audit.status,200);
  assert.ok(audit.data.items.filter(r=>r.targetId===id).length>=3);
});
test('pricing settings enforce group access, precedence and billing snapshots',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const id=crypto.randomUUID(),email='pricing-user@example.test';
  identities.set(email,id);
  await withDatabaseOwner(async()=>{
    await database.query('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES ($1,$2,now())',[id,email]);
    await seed(admin,email,resolveLiveUpstreams(upstreamEnv));
  });
  const sessions=await Promise.all(['owner@example.test','staff@example.test',email].map(name=>request('/api/session/login',loginPayload(name))));
  const [root,op,user]=sessions.map(l=>l.headers.getSetCookie().map(c=>c.split(';')[0]).join('; '));
  const read=(url,sessionOverride=root)=>request(url,{sessionOverride});
  const endpoint='/api/admin/pricing';
  const initial=(await read(endpoint)).data;
  assert.equal((await read(endpoint,user)).status,403);
  const post=(policy,expectedVersion,sessionOverride=root)=>request(endpoint,{sessionOverride,method:'POST',
    body:{expectedVersion,policy,reason:'group pricing review'}});
  const v=initial.version;
  const policy={auto:true,groups:[{group:'pilot',bps:5000,description:'group demo',priority:1,selectable:true}],
    members:[{id,group:'pilot'}],rules:[],tools:[{tool:'search',prefix:'',usd:'1'}]};
  assert.equal((await post(policy,v,op)).status,403);
  assert.equal((await post({...policy,members:[...policy.members,...policy.members]},v)).status,400);
  assert.equal((await post(policy,v)).status,200);
  assert.equal((await post(policy,v)).status,409);
  assert.deepEqual((await read(endpoint,op)).data.policy.members,[]);
  assert.deepEqual((await read(endpoint)).data.policy.tools,policy.tools);
  const rate=async session=>(await read('/api/catalog',session)).data.rates.find(r=>r.model==='mock-text'&&r.groupName==='试点分组');
  const first=await rate(user);
  assert.equal(first.multiplierBps,5000);
  assert.equal(first.groupDescription,'group demo');
  const createKey=()=>request('/api/keys',{method:'POST',sessionOverride:user,body:{name:'pricing',groupId:first.groupId,rpm:20}});
  const key=await createKey();
  assert.equal(key.status,201);
  const run=()=>request('/v1/chat/completions',{method:'POST',session:false,token:key.data.secret,
    body:{model:'mock-text',messages:[{role:'user',content:'A local demo'}],max_completion_tokens:128}});
  const call=run();
  let hold;
  for(let i=0;i<50&&!hold;i++){
    hold=(await read('/api/usage?status=dispatched',user)).data.items[0];if(!hold)await sleep(45);
  }
  assert.equal(hold.reservedMicros,'1000000');
  const rule={from:'pilot',to:'pilot',allowed:true,bps:2500};
  assert.equal((await post({...policy,rules:[rule]},v+1)).status,200);
  assert.equal((await call).status,200);
  const bill=async requestId=>(await read('/api/usage?request_id='+requestId,user)).data.items[0];
  const prior=await bill(hold.id);
  assert.deepEqual([prior.chargedMicros,prior.releasedMicros,prior.ledgerDeltaMicros],['375000','625000','-375000']);
  assert.equal((await rate(user)).multiplierBps,2500);
  assert.equal((await rate(root)).multiplierBps,5000);
  const second=await bill((await run()).data.id);
  assert.deepEqual([second.reservedMicros,second.chargedMicros,second.releasedMicros,second.ledgerDeltaMicros],
    ['500000','187500','312500','-187500']);
  const discount=await request('/api/admin/directory',{method:'POST',sessionOverride:root,
    body:{kind:'discount',name:'mock-text',target:id,body:{percent:40},expected:null}});
  assert.equal(discount.status,200);
  assert.equal((await rate(user)).multiplierBps,4000);
  assert.equal((await post({...policy,rules:[{...rule,allowed:false}]},v+2)).status,200);
  assert.equal(await rate(user),undefined);
  assert.equal((await createKey()).status,400);
  assert.equal((await run()).status,403);
  assert.equal((await read('/api/usage',user)).data.items.length,2);
  assert.equal((await post(initial.policy,v+3)).status,200);
  const logs=await read('/api/admin/operation-logs?action=pricing.publish');
  assert.equal(logs.data.items.length,4);
  assert.ok(!JSON.stringify(logs.data).includes(id));
});
test('admin quotas aggregate keys and requests, reject atomically and retain existing billing',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const ids=[crypto.randomUUID(),crypto.randomUUID()];
  const emails=['quota-one@example.test','quota-two@example.test'];
  await withDatabaseOwner(async()=>{
    for(let i=0;i<ids.length;i++){
      identities.set(emails[i],ids[i]);
      await database.query('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES ($1,$2,now())',[ids[i],emails[i]]);
      await seed(admin,emails[i],resolveLiveUpstreams(upstreamEnv));
    }
  });
  const sessions=await Promise.all(['owner@example.test','staff@example.test',...emails].map(name=>request('/api/session/login',loginPayload(name))));
  const [root,operator,first,second]=sessions.map(l=>l.headers.getSetCookie().map(c=>c.split(';')[0]).join('; '));
  const path='/api/admin/quota';
  const read=(path,sessionOverride=root)=>request(path,{sessionOverride});
  const initial=(await read(path)).data;
  const group=initial.groups.find(x=>x.label==='试点分组').id;
  const model=initial.models.find(x=>x.label==='mock-text').id;
  let version=initial.version;
  const rule=(scope,target,limits)=>({scope,target,rpm:null,tpm:null,concurrent:null,keys:null,...limits});
  const post=(rules,sessionOverride=root,expectedVersion=version)=>request(path,{sessionOverride,method:'POST',
    body:{rules,expectedVersion,reason:'Isolated quota verification'}});
  const publish=async (...rules)=>{
    const result=await post(rules);
    assert.equal(result.status,200,JSON.stringify(result.data));
    assert.equal(result.data.version,++version);
  };
  assert.equal((await read(path,first)).status,403);
  assert.equal((await post([rule('global',null,{rpm:1})],operator)).status,403);
  assert.equal((await post([rule('model',model,{keys:1})])).status,400);
  assert.equal((await post([rule('account',crypto.randomUUID(),{rpm:1})])).status,400);
  const keys=sessionOverride=>request('/api/keys',{method:'POST',sessionOverride,body:{name:'quota',groupId:group,rpm:40}});
  const a=await keys(first),b=await keys(first),c=await keys(second);
  assert.deepEqual([a.status,b.status,c.status],[201,201,201]);
  await publish(rule('account',ids[0],{keys:2}));
  assert.equal((await keys(first)).data.error.code,'quota_account_keys');
  assert.equal((await read('/api/dashboard',first)).data.keySlotLimit,2);
  assert.equal((await post([],root,version-1)).status,409);
  assert.equal((await read(path,operator)).data.canWrite,false);
  const changeKey=status=>request('/api/keys/'+b.data.id,{method:'PATCH',sessionOverride:first,body:{status}});
  assert.equal((await changeKey('disabled')).status,200);
  await publish(rule('account',ids[0],{keys:1}));
  assert.equal((await changeKey('active')).data.error.code,'quota_account_keys');
  await publish();
  assert.equal((await changeKey('active')).status,200);
  await publish(rule('group',group,{keys:1}));
  assert.equal((await keys(second)).data.error.code,'quota_group_keys');
  await publish(rule('global',null,{keys:1}));
  assert.equal((await keys(second)).data.error.code,'quota_global_keys');
  const run=(k,text)=>request('/v1/chat/completions',{method:'POST',session:false,token:k.data.secret,
    body:{model:'mock-text',messages:[{role:'user',content:text}],max_completion_tokens:128}});
  const snapshot=()=>withDatabaseOwner(async()=>(await database.query(`SELECT w.user_id,w.balance_micros,w.held_micros,
      (SELECT count(*) FROM gateway.usage_requests u WHERE u.user_id=w.user_id) AS requests,
      (SELECT count(*) FROM gateway.wallet_entries e WHERE e.user_id=w.user_id) AS entries
    FROM gateway.wallets w WHERE w.user_id=ANY($1::uuid[]) ORDER BY w.user_id`,[ids])).rows);
  const before=await snapshot();
  for(const [scope,target,k] of [['global',null,c],['group',group,c],['model',model,a],['account',ids[0],b]]){
    await publish(rule(scope,target,{tpm:1}));
    const denied=await run(k,'Denied by '+scope);
    assert.equal(denied.status,429);
    assert.equal(denied.data.error.code,'quota_'+scope+'_tpm');
    assert.deepEqual(await snapshot(),before);
  }
  await publish(rule('account',ids[0],{concurrent:1}));
  assert.equal((await read('/api/dashboard',first)).data.accountConcurrentLimit,1);
  const simultaneous=await Promise.all([run(a,'First request'),run(b,'Second request')]);
  assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,429]);
  assert.equal(simultaneous.find(r=>r.status===429).data.error.code,'quota_account_concurrent');
  const ok=simultaneous.find(r=>r.status===200);
  const bill=(await read('/api/usage?request_id='+ok.data.id,first)).data.items[0];
  assert.equal(BigInt(bill.chargedMicros)+BigInt(bill.releasedMicros),BigInt(bill.reservedMicros));
  assert.equal(bill.ledgerDeltaMicros,String(-BigInt(bill.chargedMicros)));
  const after=await snapshot();
  const old=before.find(w=>w.user_id===ids[0]),now=after.find(w=>w.user_id===ids[0]);
  assert.equal(BigInt(now.requests)-BigInt(old.requests),1n);
  assert.equal(BigInt(now.entries)-BigInt(old.entries),1n);
  assert.equal(now.held_micros,old.held_micros);
  await publish(rule('account',ids[0],{rpm:1}),rule('global',null,{rpm:1000000}));
  assert.equal((await read('/api/dashboard',first)).data.accountRpmLimit,1);
  assert.equal((await run(b,'Shared RPM')).data.error.code,'quota_account_rpm');
  assert.deepEqual(await snapshot(),after);
  assert.equal((await run(c,'Second account unaffected')).status,200);
  await publish(rule('global',null,{concurrent:1}));
  const beforeGlobal=await snapshot();
  const crossed=await Promise.all([run(a,'Global concurrency one'),run(c,'Global concurrency two')]);
  assert.deepEqual(crossed.map(r=>r.status).sort(),[200,429]);
  assert.equal(crossed.find(r=>r.status===429).data.error.code,'quota_global_concurrent');
  const afterGlobal=await snapshot();
  for(const field of ['requests','entries']){
    const total=rows=>rows.reduce((sum,x)=>sum+BigInt(x[field]),0n);
    assert.equal(total(afterGlobal)-total(beforeGlobal),1n);
  }
  assert.deepEqual(afterGlobal.map(x=>x.held_micros),beforeGlobal.map(x=>x.held_micros));
  const tpmStart=await withDatabaseOwner(async()=>{
    const {rows:[r]}=await database.query(`SELECT sum(input_tokens+output_tokens)::int AS tokens
      FROM gateway.usage_requests WHERE user_id=$1 AND status='settled'`,[ids[1]]);
    return r.tokens;
  });
  await publish(rule('account',ids[1],{tpm:tpmStart+1128}));
  assert.equal((await read('/api/dashboard',second)).data.accountTpmLimit,tpmStart+1128);
  assert.equal((await run(c,'Actual tokens leave room for this reservation')).status,200);
  const beforeTpmDenial=await snapshot();
  assert.equal((await run(c,'Actual tokens used up available room')).data.error.code,'quota_account_tpm');
  assert.deepEqual(await snapshot(),beforeTpmDenial);
  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {checkQuotaBill}=await import('./stage14-browser.mjs');
    await publish(rule('account',ids[0],{concurrent:1}));
    await checkQuotaBill(base,ok.data.id);
  }
  await publish(...initial.rules);
  const logs=(await read('/api/admin/operation-logs?action=quota.publish')).data.items;
  assert.equal(logs[0].details.revision,version);
});
test('initial and invitation credits are issued once and login retention preserves wallet and audit',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const login=async(name,password)=>request('/api/session/login',loginPayload(name,password));
  const getCookie=r=>{assert.equal(r.status,200,JSON.stringify(r.data));return r.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');};
  const [root,operator,referrer]=await Promise.all(['owner@example.test','staff@example.test','pilot-a@example.test'].map(async e=>getCookie(await login(e))));
  const read=(path,sessionOverride=root)=>request(path,{sessionOverride});
  const path='/api/admin/operations';
  const first=(await read(path)).data;
  const post=(body,sessionOverride=root)=>request(path,{sessionOverride,method:'POST',body});
  const publish=(expectedVersion,settings,sessionOverride=root)=>post({action:'publish',settings,expectedVersion,reason:'Isolated operations settings'},sessionOverride);
  const config={welcome:'2000000',low:'4000000',invite:'1000000',referral:'750000',units:100,retentionDays:30};
  assert.equal((await publish(first.version,config,operator)).status,403);
  assert.equal((await read(path,referrer)).status,403);
  const ref=(await read('/api/dashboard',referrer)).data;
  assert.equal((await publish(first.version,config)).status,200);
  assert.equal((await publish(first.version,config)).status,409);
  const refId=identities.get('pilot-a@example.test');
  const email='ops-invite@example.test',operationId=crypto.randomUUID();
  const invite=()=>request('/api/admin/users/invitations',{method:'POST',sessionOverride:root,body:{email,operationId,referrerId:refId}});
  assert.equal((await invite()).status,201);
  assert.equal((await invite()).status,409);
  const password='fixture-new-ops-password';
  assert.equal((await request('/api/invite',{method:'POST',session:false,body:{token_hash:'b'.repeat(56),password}})).status,200);
  const racing=process.env.OPENTOKEN_INTEGRATION_TEST_DATABASE_URL
    ? await Promise.all(Array.from({length:4},()=>login(email,password)))
    : [await login(email,password),await login(email,password)];
  const user=getCookie(racing[0]);
  for(const r of racing)assert.equal(r.status,200);
  const balance=(await read('/api/dashboard',user)).data;
  assert.equal(balance.balanceMicros,'3000000');
  assert.deepEqual(balance.operations,{low:'4000000',units:100});
  const ledger=async (cookie,kind)=> (await read('/api/wallet/entries'+(kind?'?kind='+kind:''),cookie)).data.items;
  const entries=await ledger(user);
  assert.deepEqual(entries.map(x=>[x.kind,x.deltaMicros]).sort(),[['invite_credit','1000000'],['welcome_credit','2000000']]);
  const reward=await ledger(referrer,'referral_credit');
  assert.deepEqual(reward.map(x=>x.deltaMicros),['750000']);
  assert.equal((await read('/api/dashboard',referrer)).data.balanceMicros,String(BigInt(ref.balanceMicros)+750000n));
  assert.equal((await ledger(root,'referral_credit')).length,0);
  const olderEmail='pre-operations@example.test',older=crypto.randomUUID();
  identities.set(olderEmail,older);
  const oldLog=crypto.randomUUID(),newLog=crypto.randomUUID();
  await withDatabaseOwner(async()=>{
    await database.query("INSERT INTO auth.users(id,email,email_confirmed_at,created_at) VALUES ($1,$2,now(),now()-interval '1 year')",[older,olderEmail]);
    await database.query(`INSERT INTO gateway.login_events(request_id,identifier_digest,outcome,occurred_at)
      VALUES ($1,decode(repeat('ab',32),'hex'),'failure',now()-interval '31 days'),($2,decode(repeat('ab',32),'hex'),'failure',now())`,[oldLog,newLog]);
  });
  assert.equal((await read('/api/dashboard',getCookie(await login(olderEmail)))).data.balanceMicros,'0');
  const target=invitedAccounts.get(email).user.id;
  const stable=async()=>withDatabaseOwner(async()=>(await database.query(`
    SELECT (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM gateway.wallet_entries w) entries,
           (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.entry_id) FROM gateway.wallet_credit_lots l) lots,
           (SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM gateway.usage_requests u) usage,
           (SELECT count(*)::int FROM gateway.security_events) security,
           (SELECT count(*)::int FROM gateway.admin_audit_events WHERE action<>'operations.purge') audit,
           (SELECT sum(remaining_micros)::text FROM gateway.wallet_credit_lots WHERE user_id=$1) remaining`,[target])).rows[0]);
  const prior=await stable();
  assert.equal(prior.remaining,'3000000');
  assert.ok((await read(path)).data.eligible>=1);
  const purge={action:'purge',expectedVersion:first.version+1,reason:'Isolated login retention'};
  assert.equal((await post(purge,operator)).status,403);
  assert.ok((await post(purge)).data.removed>=1);
  assert.equal((await post(purge)).data.removed,0);
  assert.deepEqual(await stable(),prior);
  await withDatabaseOwner(async()=>{
    const {rows}=await database.query('SELECT request_id FROM gateway.login_events WHERE request_id=ANY($1::uuid[])',[ [oldLog,newLog] ]);
    assert.deepEqual(rows,[{request_id:newLog}]);
  });
  assert.deepEqual(await ledger(user),entries);
  const log=(await read('/api/admin/operation-logs?action=operations.purge')).data.items;
  assert.equal(log[0].details.removed,0);
  assert.equal(log[0].details.retentionDays,30);
  assert.equal((await publish(first.version+1,first.settings)).status,200);
});

test('registration policy gates issuance while preserving existing login and invitations',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const login=(email,password)=>request('/api/session/login',loginPayload(email,password));
  const loginCookie=async email=>{
    const result=await login(email);
    assert.equal(result.status,200);
    return result.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  };
  const root=await loginCookie('owner@example.test');
  const operator=await loginCookie('staff@example.test');
  const path='/api/admin/registration';
  const availability=()=>request('/api/registration',{session:false});
  const signup=email=>request('/api/registration',{method:'POST',session:false,body:{email}});
  const settings=(mode,domains,inviteEmail)=>({mode,domains,inviteEmail});
  const publish=(expectedVersion,policy,sessionOverride=root)=>request(path,{
    method:'POST',sessionOverride,body:{expectedVersion,settings:policy,reason:'Isolated registration policy'}
  });
  const invite=email=>request('/api/admin/users/invitations',{method:'POST',sessionOverride:operator,
    body:{email,operationId:crypto.randomUUID()}});
  const password='fixture-registration-password';
  const activate=email=>request('/api/invite',{method:'POST',session:false,body:{token_hash:registrationHashes.get(email),password}});
  const totalInvites=()=>[...inviteCalls.values()].reduce((sum,count)=>sum+count,0);
  const executed=totalInvites();
  assert.deepEqual((await availability()).data,{enabled:false});
  assert.equal((await signup('new-reg@example.test')).data.error.code,'registration_closed');
  const current=(await request(path,{sessionOverride:root})).data;
  assert.equal(current.mailConfigured,true);
  assert.equal((await request(path,{sessionOverride:operator})).data.canWrite,false);
  assert.equal((await request(path,{session:false})).status,401);
  const publicPolicy=settings('public',['EXAMPLE.test'],true);
  assert.equal((await publish(current.version,publicPolicy,operator)).status,403);
  const noRecent=root.split('; ').filter(value=>!value.startsWith('opentoken_admin_')).join('; ');
  assert.notEqual(noRecent,root);
  assert.equal((await publish(current.version,publicPolicy,noRecent)).status,403);
  const opened=await publish(current.version,publicPolicy);
  assert.equal(opened.status,200,JSON.stringify(opened.data));
  assert.equal((await publish(current.version,publicPolicy)).status,409);
  assert.deepEqual((await availability()).data,{enabled:true});
  assert.equal((await signup('one@outside.test')).data.error.code,'registration_domain');
  assert.equal((await signup('one@sub.example.test')).data.error.code,'registration_domain');
  assert.equal((await invite('one@outside.test')).data.error.code,'invite_domain');
  assert.equal(totalInvites(),executed);
  assert.deepEqual((await signup('owner@example.test')).data,{accepted:true});
  assert.equal(totalInvites(),executed);

  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL});
    try{
      for(const width of [1360,390]){
        const page=await browser.newPage({viewport:{width,height:900}});
        try{
          await page.goto(base+'/login');
          await page.getByRole('button',{name:'注册账号',exact:true}).click();
          await page.getByRole('heading',{name:'注册 OpenToken'}).waitFor();
          assert.ok(await page.locator('body').evaluate(body=>body.scrollWidth<=innerWidth));
          await page.getByLabel('邮箱',{exact:true}).fill('one@outside.test');
          await page.getByRole('button',{name:'发送验证邮件'}).click();
          await page.getByText('此邮箱域名暂不开放注册。',{exact:true}).waitFor();
          await page.getByRole('button',{name:'返回登录'}).click();
          await page.getByRole('heading',{name:'登录控制台'}).waitFor();
        }finally{await page.close();}
      }
    }finally{await browser.close();}
  }

  const self='new-reg@example.test';
  const requested=await signup(' New-Reg@Example.Test ');
  assert.equal(requested.status,202,JSON.stringify(requested.data));
  assert.deepEqual(requested.data,{accepted:true});
  assert.equal(inviteCalls.get(self),1);
  assert.equal((await signup(self)).data.error.code,'registration_limit');
  assert.equal((await login(self,password)).status,401);
  assert.equal((await activate(self)).status,200);
  assert.equal((await login(self,password)).status,200);
  assert.equal((await activate(self)).status,401);

  const fallback=await invite('failed-reg@example.test');
  assert.equal(fallback.status,201);
  assert.equal(fallback.data.mail,'failed');
  assert.equal(fallback.data.link,base+'/invite#token_hash='+registrationHashes.get('failed-reg@example.test'));
  assert.equal((await publish(opened.data.version,settings('invite',['example.test'],true))).status,200);
  assert.deepEqual((await availability()).data,{enabled:false});
  assert.equal((await signup('someone@example.test')).data.error.code,'registration_closed');
  const inviteEmail='notify-reg@example.test';
  const issued=await invite(inviteEmail);
  assert.equal(issued.status,201,JSON.stringify(issued.data));
  assert.equal(issued.data.mail,'sent');
  assert.equal(issued.data.link,base+'/invite#token_hash='+registrationHashes.get(inviteEmail));
  assert.equal(inviteCalls.get(inviteEmail),1);

  const constrained=await publish(opened.data.version+1,settings('invite',['new-domain.test'],true));
  assert.equal(constrained.status,200);
  assert.equal((await login('pilot-a@example.test')).status,200);
  assert.equal((await login(self,password)).status,200);
  const renewedRoot=await loginCookie('owner@example.test');
  assert.equal((await request(path,{sessionOverride:renewedRoot})).data.canWrite,true);
  assert.equal((await activate(inviteEmail)).status,200);
  assert.equal((await login(inviteEmail,password)).status,200);
  const audit=await request('/api/admin/operation-logs?action=registration.publish',{sessionOverride:root});
  assert.ok(audit.data.items.some(item=>item.details?.revision===constrained.data.version));
  assert.doesNotMatch(JSON.stringify(audit.data),/token_hash|fixture-registration-password|re_fixture_test_only|new-reg@example/);
  assert.equal((await publish(constrained.data.version,settings('invite',[],false),renewedRoot)).status,200);
});

test('console settings publish safe content and menus without changing route authorization',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const signed=async email=>{
    const response=await request('/api/session/login',loginPayload(email));
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  };
  const root=await signed('owner@example.test');
  const operator=await signed('staff@example.test');
  const user=await signed('pilot-a@example.test');
  const path='/api/admin/console-settings';
  const read=sessionOverride=>request(path,{sessionOverride});
  const initial=(await read(root)).data;
  assert.equal(initial.canWrite,true);
  assert.equal((await read(operator)).data.canWrite,false);
  assert.equal((await read(user)).status,403);
  assert.equal((await request(path,{session:false})).status,401);
  const change=structuredClone(initial.settings);
  change.faq=[{question:'Fixture FAQ',answer:'Literal <b>not HTML</b>'}];
  change.maintenance='Fixture maintenance notice';
  change.top=change.top.map(row=>row.id==='faq'?{...row,visible:true}:row);
  change.side=change.side.map(row=>row.id==='usage'?{...row,visible:false}:row);
  change.side.unshift(change.side.splice(change.side.findIndex(row=>row.id==='status'),1)[0]);
  change.lines=change.lines.map(item=>item.id==='direct'?{...item,label:'Fixture direct route'}:item);
  const publish=(settings,version=initial.version,sessionOverride=root)=>request(path,{method:'POST',sessionOverride,
    body:{settings,expectedVersion:version,reason:'Console fixture settings'}});
  assert.equal((await publish(change,initial.version,operator)).status,403);
  const older=root.split('; ').filter(c=>!c.startsWith('opentoken_admin_')).join('; ');
  assert.equal((await publish(change,initial.version,older)).status,403);
  assert.equal((await publish({...change,lines:change.lines.map(row=>row.id==='direct'?{...row,url:'https://other.example/v1'}:row)})).status,400);
  assert.equal((await publish({...change,side:change.side.map(row=>row.id==='security'?{...row,visible:false}:row)})).status,400);
  assert.equal((await publish({...change,faq:[{question:'Fixture',answer:'mg_'+('a'.repeat(43))}]})).status,400);
  const saved=await publish(change);
  assert.equal(saved.status,200,JSON.stringify(saved.data));
  assert.equal((await publish(change)).status,409);
  const publicFaq=await fetch(base+'/faq');
  assert.equal(publicFaq.status,200);
  assert.match(await publicFaq.text(),/Fixture FAQ/);
  assert.equal((await fetch(base+'/status')).status,200);
  assert.equal((await fetch(base+'/api-lines',{redirect:'manual'})).status,307);
  assert.equal((await fetch(base+'/usage',{headers:{cookie:user}})).status,200);
  assert.equal((await fetch(base+'/admin/settings',{headers:{cookie:user}})).status,404);
  const audit=await request('/api/admin/operation-logs?action=console.publish',{sessionOverride:root});
  assert.ok(audit.data.items.some(item=>item.details.revision===saved.data.version));
  assert.doesNotMatch(JSON.stringify(audit.data),/Fixture FAQ|Fixture maintenance/);

  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL});
    try{
      for(const width of [1360,390]){
        const ctx=await browser.newContext({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
        try{
          const headers={origin:base};
          assert.equal((await ctx.request.post(base+'/api/session/login',{headers,data:{email:'pilot-a@example.test',password:'fixture-test-password'}})).status(),200);
          const page=await ctx.newPage();
          await page.goto(base+'/dashboard');
          const sidebar=page.locator('nav[aria-label="控制台"]');
          if(width===390){
            await page.getByText('顶部链接',{exact:true}).click();
            await page.locator('.site-links-mobile').getByRole('link',{name:'常见问题',exact:true}).waitFor();
          }else await page.locator('.site-links').getByRole('link',{name:'常见问题',exact:true}).waitFor();
          assert.equal(await sidebar.locator('a[href="/usage"]').count(),0);
          assert.equal(await sidebar.locator('a').first().getAttribute('href'),'/status');
          await page.goto(base+'/faq');
          await page.getByText('Fixture FAQ',{exact:true}).click();
          await page.getByText('Literal <b>not HTML</b>',{exact:true}).waitFor();
          assert.equal(await page.locator('main b').count(),0);
          await page.goto(base+'/status');
          await page.getByText('Fixture maintenance notice',{exact:true}).waitFor();
          await page.getByText('平台健康检查正常',{exact:true}).waitFor();
          await page.goto(base+'/api-lines');
          await page.getByText('Fixture direct route',{exact:true}).waitFor();
          await page.getByText(base+'/v1',{exact:true}).waitFor();
          await page.getByText(browserIngress?'http://127.0.0.1:'+browserIngress.address().port+'/v1':'可信 Worker 入口',{exact:true}).waitFor();
          assert.ok(await page.locator('body').evaluate(body=>body.scrollWidth<=innerWidth));
        }finally{await ctx.close();}
      }
    }finally{await browser.close();}
  }
  assert.equal((await publish(initial.settings,saved.data.version)).status,200);
});

test('site brand publish renders a local raster logo, home, footer and plain-text policies in both themes',async()=>{
  await changeAdminRole(owner,'system_admin','initial_setup');
  await changeAdminRole(staff,'operator');
  const signIn=async email=>{
    const response=await request('/api/session/login',loginPayload(email));
    assert.equal(response.status,200);
    return response.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  };
  const root=await signIn('owner@example.test');
  const operator=await signIn('staff@example.test');
  const member=await signIn('pilot-a@example.test');
  const endpoint='/api/admin/site-brand';
  const read=sessionOverride=>request(endpoint,{sessionOverride});
  const initial=(await read(root)).data;
  assert.deepEqual([initial.canWrite,initial.version,initial.hasLogo],[true,0,false]);
  assert.equal((await read(operator)).data.canWrite,false);
  assert.equal((await read(member)).status,403);
  assert.equal((await request(endpoint,{session:false})).status,401);
  const settings={name:'Harbor Fixture',homeTitle:'Fixture model catalog',homeIntro:'Fixture homepage text',footer:'Fixture site footer',
    terms:'Fixture terms <b>as text</b>\n\nSecond terms paragraph',privacy:'Fixture privacy policy'};
  const publish=(version,settings,logo,sessionOverride=root)=>request(endpoint,{method:'POST',sessionOverride,
    body:{expectedVersion:version,settings,logo,reason:'Site appearance fixture'}});
  const removed={action:'remove'};
  const oldRoot=root.split('; ').filter(value=>!value.startsWith('opentoken_admin_')).join('; ');
  assert.equal((await publish(0,settings,removed,operator)).status,403);
  assert.equal((await publish(0,settings,removed,oldRoot)).status,403);
  const fake=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
  assert.equal((await publish(0,settings,{action:'replace',data:fake})).data.error.code,'site_brand_logo');
  assert.equal((await publish(0,{...settings,footer:'mg_'+'x'.repeat(43)},removed)).data.error.code,'site_brand_secret');
  const {default:sharp}=await import('sharp');
  const data=(await sharp({create:{width:72,height:40,channels:4,background:'#2563eb'}}).png().toBuffer()).toString('base64');
  const created=await publish(0,settings,{action:'replace',data});
  assert.equal(created.status,200,JSON.stringify(created.data));
  assert.equal((await publish(0,settings,removed)).status,409);
  const logo=await fetch(base+'/brand-logo?v=1');
  assert.equal(logo.status,200);
  assert.equal(logo.headers.get('content-type'),'image/webp');
  assert.equal(logo.headers.get('x-content-type-options'),'nosniff');
  const image=await sharp(Buffer.from(await logo.arrayBuffer())).metadata();
  assert.deepEqual([image.format,image.width,image.height],['webp',72,40]);
  assert.match(await (await fetch(base+'/terms')).text(),/Fixture terms &lt;b&gt;as text&lt;\/b&gt;/);
  assert.equal((await fetch(base+'/privacy')).status,200);
  assert.match(await (await fetch(base+'/login')).text(),/Harbor Fixture/);
  assert.match(await (await fetch(base+'/admin/settings',{headers:{cookie:root}})).text(),/Harbor Fixture/);
  const audit=(await request('/api/admin/operation-logs?action=brand.publish',{sessionOverride:root})).data.items;
  assert.equal(audit[0].details.revision,1);
  assert.doesNotMatch(JSON.stringify(audit),/Fixture terms|Harbor Fixture/);

  if(process.env.OPENTOKEN_PLAYWRIGHT_MODULE){
    const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL});
    try{
      for(const width of [1360,390]){
        const context=await browser.newContext({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
        try{
          const page=await context.newPage();
          await page.goto(base);
          for(const theme of ['light','dark']){
            if(theme==='dark')await page.getByRole('button',{name:'切换至石墨模式'}).click();
            await page.getByRole('heading',{name:settings.homeTitle,exact:true}).waitFor();
            await page.getByText(settings.homeIntro,{exact:true}).waitFor();
            assert.match(await page.title(),/Fixture model catalog · Harbor Fixture/);
            const brand=page.getByRole('link',{name:'Harbor Fixture 大模型广场',exact:true});
            await brand.locator('img').waitFor();
            await page.waitForFunction(()=>document.querySelector('.site-brand img')?.naturalWidth>0);
            const footer=page.locator('footer.site-footer');
            await footer.getByText(settings.footer,{exact:true}).waitFor();
            await footer.getByRole('link',{name:'用户协议',exact:true}).click();
            await page.getByText('Fixture terms <b>as text</b>',{exact:true}).waitFor();
            assert.equal(await page.locator('article b').count(),0);
            await page.locator('footer.site-footer').getByRole('link',{name:'隐私政策',exact:true}).click();
            await page.getByText(settings.privacy,{exact:true}).waitFor();
            assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
            assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            await page.goto(base);
          }
        }finally{await context.close();}
      }
    }finally{await browser.close();}
  }
  assert.equal((await publish(1,{...settings,homeIntro:'Updated text'},{action:'keep'})).status,200);
  assert.equal((await fetch(base+'/brand-logo?v=2')).status,200);
  assert.equal((await publish(2,initial.settings,removed)).status,200);
  assert.equal((await fetch(base+'/brand-logo')).status,404);
  assert.equal((await fetch(base+'/terms')).status,404);
  assert.equal((await fetch(base+'/privacy')).status,404);
});
