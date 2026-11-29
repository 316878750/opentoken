import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import worker from '../ingress/worker.mjs';

// Exercise the shipped Worker. Its origin transport is pinned to the isolated app.
function startIngress(t,base,server) {
  assert.equal(new URL(base).hostname,'127.0.0.1');
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(target,init)=>{
    const url=new URL(target);
    assert.equal(url.origin,'https://opentoken-pilot.onrender.com');
    return localFetch(base+url.pathname,{...init,duplex:'half'});
  });
  server.on('request',async(req,res)=>{
    try {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const headers=new Headers({'cf-connecting-ip':req.socket.remoteAddress});
      for (const name of ['authorization','content-type','idempotency-key']) {
        if (req.headers[name]) headers.set(name,req.headers[name]);
      }
      const incoming=new Request('https://edge.example.test'+req.url,{method:req.method,headers,body:Buffer.concat(chunks)});
      const result=await worker.fetch(Object.assign(incoming,{cf:{colo:'TEST'}}),{KEY_IP_INGRESS_SECRET:'aa'.repeat(32)});
      res.writeHead(result.status,Object.fromEntries(result.headers));
      res.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  return 'http://127.0.0.1:'+server.address().port;
}

async function selectAndCreate(page,base,edge,email,password) {
  const response=await page.goto(base+'/');
  const html=await response.text();
  for (const privateField of ['用量分组','multiplierBps','groupId']) assert.ok(!html.includes(privateField));
  assert.equal((await page.request.get(base+'/api/catalog')).status(),401);
  const filterToggle=page.locator('summary').filter({hasText:'筛选模型'});
  const streaming=page.getByRole('checkbox',{name:'支持流式'});
  const mobile=page.viewportSize().width===390;
  await streaming.waitFor({state:mobile?'hidden':'visible'});
  if (mobile) await filterToggle.click();
  await streaming.check();
  assert.match(await filterToggle.innerText(),/已选 1 项/);
  await filterToggle.click();
  await streaming.waitFor({state:'hidden'});
  assert.equal(await page.getByRole('heading',{name:'value-chat',exact:true}).count(),0);
  await page.getByLabel('搜索模型').fill('no-such-model');
  await page.getByRole('button',{name:'清除筛选'}).click();
  await page.getByRole('heading',{name:'value-chat',exact:true}).waitFor();
  for (const id of ['mock-text','value-chat']) {
    const card=page.getByRole('article').filter({has:page.getByRole('heading',{name:id,exact:true})});
    await card.getByRole('button',{name:'加入对比'}).click();
  }
  const comparison=page.getByRole('table',{name:'模型标准价与能力对比'});
  assert.equal(await comparison.locator('thead th').count(),3);
  await comparison.getByRole('link',{name:'接入 mock-text',exact:true}).click();
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  const groups=page.getByRole('table',{name:'模型分组比价'});
  await groups.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('model'),'mock-text');
  const row=name=>groups.getByRole('row').filter({hasText:name});
  for (const [name,prices] of [['试点分组',['1872.00','500.00','1000.00']],['用量分组',['936.00','250.00','500.00']]]) {
    for (const [index,label] of ['输入','缓存读取','输出'].entries()) {
      assert.equal(await row(name).locator('td[data-label="'+label+'"]').innerText(),'USD '+prices[index]);
    }
  }
  await row('试点分组').getByRole('link',{name:'接入此模型'}).click();
  const groupId=new URL(page.url()).searchParams.get('groupId');
  await page.getByRole('button',{name:'创建密钥',exact:true}).click();
  const dialog=page.getByRole('dialog');
  assert.ok(groupId);
  assert.equal(await dialog.locator('select[name="groupId"]').inputValue(),groupId);
  await dialog.getByLabel('名称',{exact:true}).fill('Stage 12 rehearsal');
  await dialog.getByLabel('累计额度').fill('4');
  await dialog.getByLabel('允许的 IP').fill('127.0.0.1/32');
  await dialog.getByLabel('到期时间').fill(new Date(Date.now()+86400000).toISOString().slice(0,16));
  await dialog.getByRole('button',{name:'创建',exact:true}).click();
  const secret=await dialog.getByLabel('完整密钥').inputValue();
  assert.ok(/^mg_[A-Za-z0-9_-]{43}$/.test(secret));
  await dialog.getByLabel('我已保存密钥').check();
  await dialog.getByRole('button',{name:'查看调用示例'}).click();
  assert.ok((await page.getByLabel('PowerShell 调用示例').innerText()).includes('mock-text'));
  const plain=await page.request.post(base+'/api/keys',{headers:{origin:base},
    data:{name:'Unrestricted comparison',groupId,rpm:10}});
  assert.equal(plain.status(),201);
  await page.reload();
  const plainRow=page.getByRole('row').filter({hasText:'Unrestricted comparison'});
  await plainRow.getByRole('link',{name:'使用此密钥'}).click();
  assert.ok((await page.getByLabel('PowerShell 调用示例').innerText()).includes(base+'/v1/chat/completions'));
  const key=page.getByRole('table',{name:'密钥列表'}).getByRole('row').filter({hasText:secret.slice(0,12)});
  await key.getByText('1 项 IP 限制').waitFor();
  assert.ok(!(await page.content()).includes(secret));
  await key.getByRole('link',{name:'使用此密钥'}).click();
  const selected=new URL(page.url()).searchParams;
  assert.ok(selected.get('keyId'));
  assert.equal(selected.get('groupId'),groupId);
  assert.equal(selected.get('model'),'mock-text');
  const modelChoice=page.getByLabel(/^调用模型/);
  await modelChoice.waitFor();
  const alternate=await modelChoice.locator('option').evaluateAll(options=>options.find(option=>option.value!=='mock-text')?.value);
  assert.ok(alternate,'fixture has two models in the selected group');
  for (const model of [alternate,'mock-text']) {
    await modelChoice.selectOption(model);
    await page.waitForURL(url=>url.searchParams.get('model')===model);
    await page.reload();
    assert.equal(await modelChoice.inputValue(),model);
    assert.equal(new URL(page.url()).searchParams.get('keyId'),selected.get('keyId'));
  }
  assert.ok((await page.getByLabel('PowerShell 调用示例').innerText()).includes(edge+'/v1/chat/completions'));
  await page.getByText('导入 CC Switch',{exact:true}).click();
  const input=page.getByLabel('已保存的密钥');
  assert.equal(await input.getAttribute('type'),'password');
  await input.fill('mg_'+'x'.repeat(43));
  await page.getByRole('button',{name:'在 CC Switch 中导入'}).click();
  await page.getByText('请输入与所选前缀匹配的完整密钥。').waitFor();
  await page.getByText('导入 CC Switch',{exact:true}).click();
  await input.waitFor({state:'detached'});
  await page.getByRole('button',{name:'导入 CC Switch',exact:true}).click();
  assert.equal(await input.inputValue(),'');
  await page.getByRole('link',{name:'查看接入帮助与查账说明'}).click();
  assert.ok((await page.getByLabel('cURL 调用示例').innerText()).includes(edge+'/v1/chat/completions'));
  await page.getByRole('link',{name:'创建或选择该分组密钥'}).click();
  assert.equal(new URL(page.url()).searchParams.get('keyId'),selected.get('keyId'));
  assert.ok(!(await page.content()).includes(secret));
  return {secret,key};
}

async function verifyCalls(page,base,edge,secret,key) {
  const get=async path=>{
    const response=await page.request.get(base+path);
    assert.equal(response.status(),200,path);
    return response.json();
  };
  async function snapshot() {
    const dashboard=await get('/api/dashboard');
    const {items:[row]}=await get('/api/keys?q='+secret.slice(0,12));
    return {balance:dashboard.balanceMicros,held:dashboard.heldMicros,spent:row.spentMicros,keyHeld:row.heldMicros,
      usage:(await get('/api/usage')).items.length,entries:(await get('/api/wallet/entries?kind=usage')).items.length};
  }
  const call=(idempotency,stream=false)=>page.request.post(edge+'/v1/chat/completions',{
    headers:{authorization:'Bearer '+secret,'idempotency-key':idempotency},
    data:{model:'mock-text',messages:[{role:'user',content:'A local demo'}],max_completion_tokens:128,stream}});
  const before=await snapshot();
  assert.deepEqual(before,{balance:'10000000',held:'0',spent:'0',keyHeld:'0',usage:0,entries:0});
  await key.getByRole('button',{name:'额度详情'}).click();
  const quota=key.locator('dl');
  assert.deepEqual(await quota.locator('dd').allTextContents(),['USD 4.00','USD 0.00','USD 0.00','USD 4.00']);
  const nonce=crypto.randomUUID();
  const pending=call(nonce);
  let held;
  const deadline=Date.now()+5000;
  do {
    held=await get('/api/dashboard');
    if (held.heldMicros==='2000000') break;
    await sleep(80);
  } while (Date.now()<deadline);
  assert.deepEqual([held.balanceMicros,held.heldMicros,held.availableMicros],['10000000','2000000','8000000']);
  await quota.locator('dt').filter({hasText:'在途预占'}).locator('+ dd').filter({hasText:/^USD 2\.00$/}).waitFor();
  assert.deepEqual(await quota.locator('dd').allTextContents(),['USD 4.00','USD 0.00','USD 2.00','USD 2.00']);
  const duplicate=await call(nonce);
  assert.equal(duplicate.status(),409);
  const result=await pending;
  assert.equal(result.status(),200);
  const completion=await result.json();
  const id=result.headers()['x-request-id'];
  assert.ok(id && id===completion.id);
  const {error}=await duplicate.json();
  assert.deepEqual([error.code,error.request_id],['duplicate_request',id]);
  const settled=await snapshot();
  await quota.getByText('USD 3.25',{exact:true}).waitFor();
  assert.deepEqual(await quota.locator('dd').allTextContents(),['USD 4.00','USD 0.75','USD 0.00','USD 3.25']);
  assert.deepEqual(settled,{balance:'9250000',held:'0',spent:'750000',keyHeld:'0',usage:1,entries:1});
  const {items:[bill]}=await get('/api/usage?request_id='+id);
  assert.deepEqual([bill.id,bill.status,bill.reservedMicros,bill.chargedMicros,bill.releasedMicros,bill.ledgerDeltaMicros],
    [id,'settled','2000000','750000','1250000','-750000']);
  assert.equal(bill.inputTokens+bill.outputTokens,completion.usage.total_tokens);
  assert.deepEqual((await get('/api/wallet/entries?kind=usage')).items.map(r=>[r.requestId,r.deltaMicros]),[[id,'-750000']]);

  await key.getByRole('button',{name:'编辑'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('允许的 IP').fill('192.0.2.1');
  await dialog.getByRole('button',{name:'保存',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  for (const stream of [false,true]) {
    const rejected=await call(crypto.randomUUID(),stream);
    assert.equal(rejected.status(),403);
    assert.equal((await rejected.json()).error.code,'key_ip_denied');
    assert.deepEqual(await snapshot(),settled);
  }
  return {id,bill,get};
}

async function verifyReports(page,base,{id,bill}) {
  await page.goto(base+'/dashboard');
  const limits=page.getByRole('region',{name:'账号限额与用量'});
  await limits.waitFor();
  assert.deepEqual(await limits.locator('dd').allTextContents(),['1','未配置','2','未配置','2']);
  const panel=page.getByRole('region',{name:'用量趋势'});
  const [hourly]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname==='/api/usage-trend' && new URL(r.url()).searchParams.get('granularity')==='hour'),
    panel.getByLabel('统计粒度').selectOption('hour'),
  ]);
  const tz=(await panel.getByText('按请求创建时间归入',{exact:false}).innerText()).match(/归入 (\S+) 的日期/)[1];
  const day=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:tz}).format(new Date(bill.createdAt));
  await panel.getByLabel('查看日期').selectOption(day);
  await panel.getByText('查看按小时明细').click();
  const bucketRow=panel.locator('tbody tr').filter({has:page.locator('td[data-label="请求数"]',{hasText:/^1$/})});
  await bucketRow.waitFor();
  const {buckets}=await hourly.json();
  const busy=buckets.filter(b=>b.requests);
  assert.equal(busy.length,1);
  const [b]=busy;
  assert.ok(Date.parse(b.start)<=Date.parse(bill.createdAt) && Date.parse(bill.createdAt)<Date.parse(b.end));
  const elapsed=Date.parse(b.end)-Date.parse(b.start);
  const tokens=bill.inputTokens+bill.outputTokens;
  // PostgreSQL computes rates at microsecond precision; JSON dates truncate to milliseconds.
  const endPrecision=b===buckets.at(-1)?1:0;
  for (const [rate,count] of [[b.rpm,1],[b.tpm,tokens]]) {
    assert.ok(rate>=count*60000/(elapsed+endPrecision)-1e-12 && rate<=count*60000/elapsed+1e-12);
  }
  assert.deepEqual([b.requests,b.tokens,b.chargedMicros,b.timedRequests,b.averageMs],[1,String(tokens),'750000',1,bill.durationMs]);
  const format=n=>n.toLocaleString('zh-CN',{maximumSignificantDigits:4});
  for (const [label,value] of Object.entries({'计费 Token':String(tokens),'实际扣费':'USD 0.75','RPM':format(b.rpm),'TPM':format(b.tpm),'平均响应时间':format(b.averageMs)+' ms'})) {
    assert.equal(await bucketRow.locator('td[data-label="'+label+'"]').innerText(),value);
  }
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole('table',{name:'最近请求'}).getByRole('link',{name:id,exact:true}).click();
  const detail=page.locator('details.request-row[open]');
  await detail.getByText(id,{exact:true}).waitFor();
  assert.deepEqual(await detail.locator('dl.settlement dd').allTextContents(),['USD 2.00','USD 0.75','USD 1.25']);
  await detail.getByText('账本已入账，扣除 USD 0.75').waitFor();
}

export async function runRehearsal(t,{base,browserIngress,chromium,emails,password}) {
  const edge=startIngress(t,base,browserIngress);
  const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL || undefined});
  t.after(()=>browser.close());
  const accounts=[];
  for (const [index,width] of [1280,390].entries()) {
    const mobile=width===390;
    const ctx=await browser.newContext({viewport:{width,height:mobile?844:900},hasTouch:mobile,isMobile:mobile,timezoneId:'UTC'});
    const page=await ctx.newPage();
    page.setDefaultTimeout(15000);
    const {secret,key}=await selectAndCreate(page,base,edge,emails[index],password);
    const report=await verifyCalls(page,base,edge,secret,key);
    await verifyReports(page,base,report);
    accounts.push({page,...report});
  }
  for (const [index,{page,id,get}] of accounts.entries()) {
    const other=accounts[1-index].id;
    assert.notEqual(id,other);
    await page.getByLabel('按 OpenToken 请求 ID 查询').fill(other);
    await page.getByRole('button',{name:'查询请求'}).click();
    await page.getByText('没有找到这笔请求。',{exact:false}).waitFor();
    assert.equal(await page.locator('details.request-row').count(),0);
    assert.deepEqual((await get('/api/usage?request_id='+other)).items,[]);
    await page.goto(base+'/redeem');
    const wallet=page.getByRole('table',{name:'钱包流水'});
    await wallet.getByRole('link',{name:id,exact:true}).waitFor();
    assert.equal(await wallet.getByRole('link',{name:other,exact:true}).count(),0);
    assert.deepEqual((await get('/api/wallet/entries?kind=usage')).items.map(r=>r.requestId),[id]);
    await wallet.getByRole('link',{name:id,exact:true}).click();
    await page.locator('details.request-row[open]').getByText(id,{exact:true}).waitFor();
  }
}
