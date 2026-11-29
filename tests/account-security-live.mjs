// Run against a disposable loopback GoTrue and an empty gateway database (see replica/progress.md).
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHmac} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from 'pg';
import {migrate,seed} from '../scripts/database.mjs';
import {rehearseKeyAndBilling,verifyPersonalBills} from './stage13-billing.mjs';

const fullRehearsal=process.argv.includes('--stage13');

const pgUrl=new URL(process.env.OPENTOKEN_INTEGRATION_TEST_DATABASE_URL);
const authUrl=new URL(process.env.OPENTOKEN_TEST_GOTRUE_URL);
assert.ok(pgUrl.protocol==='postgresql:'&&pgUrl.hostname==='127.0.0.1'&&pgUrl.username==='postgres'&&
  !pgUrl.password&&pgUrl.port&&!pgUrl.search&&/^\/opentoken_test_security(?:_[0-9]+)?$/.test(pgUrl.pathname));
assert.ok(authUrl.protocol==='http:'&&authUrl.hostname==='127.0.0.1'&&authUrl.port&&!authUrl.username&&!authUrl.password&&authUrl.pathname==='/');
const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
const pg=new Client({connectionString:pgUrl.toString()});
const secrets=new Set();
const save=value=>{secrets.add(value);return value;};
const pass=()=>save(randomBytes(22).toString('base64url'));
const user=()=>({email:randomUUID()+'@example.test',password:pass()});
// Generate codes separately from the application's verification library.
function totp(seed,step){
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits=[...seed].map(c=>alphabet.indexOf(c).toString(2).padStart(5,'0')).join('');
  const bytes=Buffer.from(bits.match(/.{8}/g).map(s=>parseInt(s,2)));
  const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
  const sum=createHmac('sha1',bytes).update(counter).digest(),offset=sum.at(-1)&15;
  return save(String((sum.readUInt32BE(offset)&0x7fffffff)%1e6).padStart(6,'0'));
}
const tick=()=>Math.floor(Date.now()/30000);
async function fresh(seed,last){
  while(tick()<=last)await sleep(300);
  const step=tick();return {step,code:totp(seed,step)};
}
let proxy,server,browser,phase='local setup';
await pg.connect();
try{
 const dbGuard=await pg.query("SELECT to_regnamespace('gateway') AS existing");
 assert.equal(dbGuard.rows[0].existing,null,'use a fresh disposable database');
 await migrate(pg);await migrate(pg);
 // The standalone GoTrue image serves /user and /token at the root. Supabase serves them under /auth/v1.
 proxy=createServer(async(req,res)=>{
   try{
     if(!req.url.startsWith('/auth/v1/')){res.writeHead(404).end();return;}
     const chunks=[];for await(const chunk of req)chunks.push(chunk);
     const headers=new Headers();for(const h of ['authorization','content-type','apikey','x-supabase-api-version'])if(req.headers[h])headers.set(h,req.headers[h]);
     const upstream=await fetch(authUrl.origin+req.url.slice(8),{method:req.method,headers,body:chunks.length?Buffer.concat(chunks):undefined,redirect:'error'});
     res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')||'application/json'});
     res.end(Buffer.from(await upstream.arrayBuffer()));
   }catch{res.writeHead(502).end();}
 });proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
 const anonymous='isolated-anon',authOrigin='http://127.0.0.1:'+proxy.address().port;
 const a=user(),b=user();
 for(const u of [a,b]){
   const r=await fetch(authUrl.origin+'/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(u)});
   assert.equal(r.status,200,'local signup');const j=await r.json();u.id=j.user.id;
   if(fullRehearsal)await seed(pg,u.email,[]);
 }
 pgUrl.username='opentoken_app';
 server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','0'],{
   windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,SUPABASE_URL:authOrigin,SUPABASE_PUBLISHABLE_KEY:anonymous,
    GATEWAY_SECRET:randomBytes(32).toString('hex'),DATABASE_URL:pgUrl.toString(),APP_ORIGIN:'',ENABLE_OPENAI:'0',
    DEMO_DELAY_MS:'12000',NEXT_TELEMETRY_DISABLED:'1'}});
 let log='',base;server.stdout.on('data',x=>{log+=x;base??=log.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1];});
 for(let i=0;i<100&&!base;i++)await sleep(100);assert.ok(base);
 browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL||undefined});
 const context=width=>browser.newContext({viewport:{width,height:850},isMobile:width<500,hasTouch:width<500});
 const alice=await context(1280),bob=await context(390);
 const get=(c,p)=>c.request.get(base+p,{maxRedirects:0});
 const post=(c,p,data)=>c.request.post(base+p,{data,headers:{origin:base},maxRedirects:0});
 const login=(c,u,extra={})=>post(c,'/api/session/login',{email:u.email,password:u.password,...extra});
 const change=(c,u,action,extra={})=>post(c,'/api/security',{action,password:u.password,...extra});
 const ok=async r=>{assert.equal(r.status(),200);return r.json();};
 const blocked=async c=>{assert.equal((await get(c,'/api/dashboard')).status(),401);assert.equal((await get(c,'/security')).status(),307);};
 await ok(await login(alice,a));await ok(await login(bob,b));
 const pa=await alice.newPage(),pb=await bob.newPage();
 let bills;
 if(fullRehearsal){
   phase='key onboarding, billing and rate limits';
   for(const c of [alice,bob])assert.equal((await get(c,'/api/admin/session')).status(),403);
   bills=await Promise.all([rehearseKeyAndBilling(pa,base,'desktop QA'),rehearseKeyAndBilling(pb,base,'mobile QA')]);
   assert.notEqual(bills[0].id,bills[1].id);
   await Promise.all([verifyPersonalBills(pa,base,...bills),verifyPersonalBills(pb,base,bills[1],bills[0])]);
   console.log('Both key guides, budget/RPM denials, single debits and owner-scoped bills passed.');
 }
 phase='password change';
 assert.equal((await change(alice,a,'password',{password:pass(),newPassword:pass()})).status(),403);
 async function changePassword(c,u,p){
   const stale=await browser.newContext({storageState:await c.storageState()});
   const old=u.password,newPass=pass();
   await p.goto(base+'/security');
   const pf=p.locator('form').filter({has:p.getByLabel('确认新密码')});
   await pf.getByLabel('当前密码').fill(old);await pf.getByLabel(/^新密码/).fill(newPass);await pf.getByLabel('确认新密码').fill(newPass);
   await pf.getByRole('button').click();await p.waitForURL('**/login?redirect=/security');
   await blocked(stale);await stale.close();assert.equal((await login(c,u)).status(),401);
   u.password=newPass;await ok(await login(c,u));return old;
 }
 const old=await changePassword(alice,a,pa);
 assert.equal((await get(bob,'/api/dashboard')).status(),200);
 if(fullRehearsal)await changePassword(bob,b,pb);
 phase='enroll and challenge';
 assert.equal((await change(alice,a,'prepare',{password:old})).status(),403);
 async function enroll(c,u,p){
   await p.goto(base+'/security');const f=p.locator('form').filter({has:p.getByRole('button',{name:'开始绑定验证器'})});
   await f.getByLabel('当前密码').fill(u.password);await f.getByRole('button').click();
   const seed=save(await p.getByLabel('设置密钥').inputValue()),recovery=save(await p.getByLabel('一次性恢复码').inputValue());
   const step=tick(),first=totp(seed,step);
   const validCodes=[-1,0,1].map(n=>totp(seed,step+n));
   const wrong=['000000','111111','222222','333333'].find(n=>!validCodes.includes(n));
   assert.equal((await change(c,u,'enable',{code:wrong})).status(),403);
   const form=p.locator('form').filter({has:p.getByLabel('设置密钥')});
   await form.getByRole('checkbox').check();await form.getByLabel('当前密码').fill(u.password);await form.getByLabel('验证器验证码').fill(first);
   await form.getByRole('button',{name:'确认绑定并重新登录'}).click();await p.waitForURL('**/login?redirect=/security');
   await blocked(c);return {seed,recovery,first,step};
 }
 const one=await enroll(alice,a,pa),two=await enroll(bob,b,pb);
 const stored=(await pg.query('SELECT encrypted_seed,recovery_digest FROM gateway.account_security WHERE user_id=$1',[a.id])).rows[0];
 assert.ok(!stored.encrypted_seed.includes(Buffer.from(one.seed)) && !stored.recovery_digest.includes(Buffer.from(one.recovery)));
 assert.equal((await ok(await login(alice,a))).challenge,true);await blocked(alice);
 assert.equal((await login(alice,a,{code:one.first})).status(),403);
 assert.equal((await login(alice,a,{recovery:two.recovery})).status(),403);
 assert.equal((await login(bob,b,{recovery:one.recovery})).status(),403);
 const second=await fresh(one.seed,one.step);
 const race=await context(1280);
 const responses=await Promise.all([login(alice,a,{code:second.code}),login(race,a,{code:second.code})]);
 assert.deepEqual(responses.map(r=>r.status()).sort(),[200,403]);const winner=responses[0].ok()?alice:race;
 assert.equal((await ok(await get(winner,'/api/security'))).enabled,true);
 assert.equal((await change(winner,a,'password',{newPassword:pass(),code:second.code})).status(),403);
 assert.equal((await change(winner,a,'disable',{password:old,code:second.code})).status(),403);
 assert.equal((await change(winner,a,'disable',{code:second.code})).status(),403);
 phase='mobile challenge and recovery';
 async function recover(c,u,p,factor){
   const previous=await browser.newContext();
   const next=await fresh(factor.seed,factor.step);
   await ok(await login(previous,u,{code:next.code}));
   assert.equal((await get(previous,'/api/dashboard')).status(),200);
   await p.goto(base+'/login?redirect=/security');
   await p.getByLabel('邮箱').fill(u.email);await p.getByLabel('密码',{exact:true}).fill(u.password);
   await p.getByRole('button',{name:'登录',exact:true}).click();
   await p.getByRole('button',{name:'丢失验证器？使用恢复码'}).click();await p.getByLabel('一次性恢复码').fill(factor.recovery);
   await p.getByRole('button',{name:'使用恢复码解除验证器'}).click();await p.getByRole('status').getByText(/恢复码已失效/).waitFor();
   await blocked(previous);await previous.close();await blocked(c);
   assert.equal((await login(c,u,{recovery:factor.recovery})).status(),403);await ok(await login(c,u));
 }
 await recover(bob,b,pb,two);
 assert.equal((await ok(await get(bob,'/api/security'))).enabled,false);assert.equal((await ok(await get(winner,'/api/security'))).enabled,true);
 phase='desktop verification and normal removal';
 const desktop=await context(1280),page=await desktop.newPage();await page.goto(base+'/login?redirect=/security');
 await page.getByLabel('邮箱').fill(a.email);await page.getByLabel('密码',{exact:true}).fill(a.password);
 await page.getByRole('button',{name:'登录',exact:true}).click();await page.getByLabel('验证器验证码').waitFor();
 const next=await fresh(one.seed,second.step);await page.getByLabel('验证器验证码').fill(next.code);
 await page.getByRole('button',{name:'验证登录',exact:true}).click();await page.waitForURL('**/security');
 const removal=page.locator('form').filter({has:page.getByRole('button',{name:'解除验证器并重新登录'})});
 await removal.getByLabel('当前密码').fill(a.password);const final=await fresh(one.seed,next.step);
 await removal.getByLabel('验证器验证码').fill(final.code);await removal.getByRole('button').click();
 await page.waitForURL('**/login?redirect=/security');await blocked(winner);await ok(await login(alice,a));
 assert.equal((await ok(await get(alice,'/api/security'))).enabled,false);
 if(fullRehearsal){
   phase='desktop recovery and post-recovery account isolation';
   const replacement=await enroll(alice,a,pa);
   await recover(alice,a,pa,replacement);
   await Promise.all([verifyPersonalBills(pa,base,...bills),verifyPersonalBills(pb,base,bills[1],bills[0])]);
   console.log('Both changed passwords and recovered factors; stale sessions denied and original bills still isolated.');
 }
 const events=(await pg.query('SELECT * FROM gateway.security_events')).rows;
 for(const action of ['password','prepare','enable','disable','recover','challenge'])assert.ok(events.some(e=>e.action===action&&e.outcome==='success'),action);
 assert.ok(events.some(e=>e.user_id===a.id&&e.action==='recover'&&e.outcome==='denied'));
 const logs=[events];for(const table of ['gateway.login_events','gateway.admin_audit_events','auth.audit_log_entries'])logs.push((await pg.query('SELECT * FROM '+table)).rows);
 const encoded=JSON.stringify(logs);
 for(const s of secrets){assert.ok(!encoded.includes('"'+s+'"'),'credential found in audit');if(s.length>6)assert.ok(!encoded.includes(s),'sensitive substring found');}
 console.log('Real GoTrue password change, invalidation, two ordinary accounts, TOTP enrollment, concurrent single-use, recovery, removal and audit passed.');
}catch(e){console.error('Failed phase:',phase);throw e;}
finally{await browser?.close();server?.kill();proxy?.closeAllConnections();proxy?.close();await pg.end();}
