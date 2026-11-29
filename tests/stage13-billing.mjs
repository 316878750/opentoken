import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

async function read(page,base,path) {
  const response=await page.request.get(base+path,{maxRedirects:0});
  assert.equal(response.status(),200,path.split('?')[0]);
  return response.json();
}

export async function rehearseKeyAndBilling(page,base,name) {
  assert.equal(new URL(base).hostname,'127.0.0.1');
  const get=path=>read(page,base,path);
  await page.goto(base+'/keys');
  await page.getByRole('button',{name:'创建密钥',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('名称',{exact:true}).fill(name);
  await dialog.getByLabel('累计额度').fill('1');
  await dialog.getByLabel('每分钟请求上限').fill('1');
  const groupId=await dialog.locator('select[name="groupId"]').inputValue();
  await dialog.getByRole('button',{name:'创建',exact:true}).click();
  const secret=await dialog.getByLabel('完整密钥').inputValue();
  assert.ok(/^mg_[A-Za-z0-9_-]{43}$/.test(secret));
  await dialog.getByLabel('我已保存密钥').check();
  await dialog.getByRole('button',{name:'查看调用示例'}).click();
  const row=page.getByRole('row').filter({hasText:name});
  await row.getByRole('link',{name:'使用此密钥'}).click();
  const selection=new URL(page.url()).searchParams;
  const keyId=selection.get('keyId'),model=selection.get('model');
  assert.ok(keyId);assert.equal(model,'mock-text');assert.equal(selection.get('groupId'),groupId);
  await page.reload();
  await page.getByLabel('PowerShell 调用示例').waitFor();
  assert.equal(await page.getByLabel('使用密钥').inputValue(),keyId);
  assert.equal(await page.getByLabel('调用模型').inputValue(),model);
  const endpoint=base+'/v1/chat/completions';
  assert.ok((await page.getByLabel('PowerShell 调用示例').innerText()).includes(endpoint));
  await row.getByText(secret.slice(0,12),{exact:false}).first().waitFor();
  assert.ok(!(await page.content()).includes(secret));

  const send=nonce=>page.request.post(endpoint,{headers:{authorization:'Bearer '+secret,'idempotency-key':nonce},
    data:{model,messages:[{role:'user',content:'Local stage 13 rehearsal'}],max_completion_tokens:128},maxRedirects:0});
  async function snapshot(){
    const account=await get('/api/dashboard');
    const {items:[key]}=await get('/api/keys?q='+encodeURIComponent(name));
    return {balance:account.balanceMicros,held:account.heldMicros,rpm:account.requestsLastMinute,
      keyHeld:key.heldMicros,spent:key.spentMicros,remaining:key.remainingMicros,
      requests:(await get('/api/usage')).items.map(x=>x.id),
      debits:(await get('/api/wallet/entries?kind=usage')).items.map(x=>[x.requestId,x.deltaMicros])};
  }
  async function rejectWithoutCharge(status,code){
    const before=await snapshot(),response=await send(randomUUID());
    assert.equal(response.status(),status);assert.equal((await response.json()).error.code,code);
    assert.deepEqual(await snapshot(),before);
  }
  await rejectWithoutCharge(402,'key_budget_exceeded');
  await row.getByRole('button',{name:'编辑'}).click();
  await dialog.getByLabel('累计额度').fill('4');
  await dialog.getByRole('button',{name:'保存',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await row.getByRole('button',{name:'额度详情'}).click();
  const quota=row.locator('dl');
  await quota.getByText('USD 4.00',{exact:true}).first().waitFor();
  const nonce=randomUUID(),pending=send(nonce);
  try {
    await quota.getByText('USD 2.00',{exact:true}).first().waitFor({timeout:20000});
    assert.deepEqual(await quota.locator('dd').allTextContents(),['USD 4.00','USD 0.00','USD 2.00','USD 2.00']);
    const account=await get('/api/dashboard');
    assert.deepEqual([account.balanceMicros,account.heldMicros],['10000000','2000000']);
  } finally {await pending;}
  const response=await pending,id=response.headers()['x-request-id'];
  assert.equal(response.status(),200);assert.ok(id);assert.equal((await response.json()).id,id);
  const duplicate=await send(nonce);
  assert.equal(duplicate.status(),409);assert.equal((await duplicate.json()).error.request_id,id);
  assert.deepEqual(await snapshot(),{balance:'9250000',held:'0',rpm:1,keyHeld:'0',spent:'750000',
    remaining:'3250000',requests:[id],debits:[[id,'-750000']]});
  await rejectWithoutCharge(429,'rate_limit');
  await quota.getByText('USD 3.25',{exact:true}).waitFor();
  assert.deepEqual(await quota.locator('dd').allTextContents(),['USD 4.00','USD 0.75','USD 0.00','USD 3.25']);
  await page.goto(base+'/dashboard');
  const limits=page.getByRole('region',{name:'账号限额与用量'});
  await limits.waitFor();
  assert.deepEqual(await limits.locator('dd').allTextContents(),['1','未配置','1','未配置','1']);
  await page.goto(base+'/redeem');
  const billLink=page.getByRole('table',{name:'钱包流水'}).getByRole('link',{name:id,exact:true});
  await billLink.click();
  const bill=page.locator('details.request-row[open]');
  await bill.getByText(id,{exact:true}).waitFor();
  assert.deepEqual(await bill.locator('dl.settlement dd').allTextContents(),['USD 2.00','USD 0.75','USD 1.25']);
  return {id,prefix:secret.slice(0,12)};
}

export async function verifyPersonalBills(page,base,own,other) {
  const get=path=>read(page,base,path);
  assert.deepEqual((await get('/api/keys')).items.map(k=>k.prefix),[own.prefix]);
  assert.deepEqual((await get('/api/usage')).items.map(r=>r.id),[own.id]);
  assert.deepEqual((await get('/api/wallet/entries?kind=usage')).items.map(r=>[r.requestId,r.deltaMicros]),[[own.id,'-750000']]);
  assert.deepEqual((await get('/api/usage?request_id='+other.id)).items,[]);
  await page.goto(base+'/usage?request_id='+other.id);
  await page.getByText('没有找到这笔请求。',{exact:false}).waitFor();
  assert.equal(await page.locator('details.request-row').count(),0);
}
