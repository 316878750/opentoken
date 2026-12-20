import assert from 'node:assert/strict';

export async function withStage14Viewports(origin,check) {
  const {chromium}=await import(process.env.OPENTOKEN_PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL});
  try {
    for (const width of [1360,390]) {
      const sessions=[];
      const signIn=async email=>{
        const session=await browser.newContext({viewport:{width,height:844},isMobile:width===390,hasTouch:width===390});
        sessions.push(session);
        const login=await session.request.post(origin+'/api/session/login',
          {headers:{origin},data:{email,password:'fixture-test-password'}});
        assert.equal(login.status(),200,email);
        return session;
      };
      const pageChecks=[];
      const openPage=async session=>{
        const page=await session.newPage();
        page.setDefaultTimeout(10000);
        const exceptions=[];
        const unexpectedFailures=[];
        page.on('pageerror',error=>exceptions.push(error.message));
        page.on('response',response=>{
          if(response.url().startsWith(origin+'/') && response.status()>=500) {
            unexpectedFailures.push(response.status()+' '+new URL(response.url()).pathname);
          }
        });
        pageChecks.push({exceptions,unexpectedFailures});
        return page;
      };
      try {
        await check({signIn,openPage,width});
        for(const {exceptions,unexpectedFailures} of pageChecks) {
          assert.deepEqual(exceptions,[]);
          assert.deepEqual(unexpectedFailures,[]);
        }
      } catch(error) {
        throw new Error('Chrome viewport '+width+': '+error.message,{cause:error});
      } finally {
        await Promise.all(sessions.map(session=>session.close()));
      }
    }
  } finally {
    await browser.close();
  }
}

const go=async(page,url,status=200)=>assert.equal((await page.goto(url)).status(),status,url);

export async function checkChannelBill(origin,requestId) {
  await withStage14Viewports(origin,async({signIn,openPage})=>{
    const [admin,customer]=await Promise.all([signIn('owner@example.test'),signIn('channel@example.test')]);
    const monitor=await openPage(admin);
    await go(monitor,origin+'/admin/monitor');
    await monitor.getByRole('heading',{name:'全站请求性能',exact:true}).waitFor();
    const channels=monitor.getByRole('table',{name:'渠道健康度'});
    for(const channel of ['Routing primary','Routing standby']) {
      await channels.getByRole('row').filter({hasText:channel}).waitFor();
    }
    const bill=await openPage(customer);
    await go(bill,origin+'/redeem');
    const wallet=bill.getByRole('table',{name:'钱包流水'});
    await wallet.getByRole('link',{name:requestId,exact:true}).click();
    assert.equal(new URL(bill.url()).searchParams.get('request_id'),requestId);
    const request=bill.locator('#bill-'+requestId);
    for(const label of ['请求预占','实际扣费','释放预占']) {
      await request.getByText(label,{exact:true}).waitFor();
    }
    await request.getByText(/^账本已入账，扣除 /).waitFor();
    for(const page of [monitor,bill]) {
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
  });
}

export async function checkQuotaBill(origin,billId) {
  await withStage14Viewports(origin,async({signIn,openPage})=>{
    const [first,second]=await Promise.all([signIn('quota-one@example.test'),signIn('quota-two@example.test')]);
    const owner=await openPage(first);
    await go(owner,origin+'/dashboard');
    const limit=owner.getByText('账号并发上限',{exact:true});
    await limit.waitFor();
    assert.equal(await limit.locator('xpath=following-sibling::dd').innerText(),'1');
    const path=origin+'/usage?request_id='+billId;
    await go(owner,path);
    const bill=owner.locator('#bill-'+billId);
    await bill.getByText(/^账本已入账，扣除 /).waitFor();
    const other=await openPage(second);
    await go(other,path);
    await other.getByText(/^没有找到这笔请求。/).waitFor();
    assert.equal(await other.locator('#bill-'+billId).count(),0);
  });
}

export async function checkSettingsAndPermissions(origin,original) {
  const settings=origin+'/admin/settings';
  const settingsApi=origin+'/api/admin/settings';
  await withStage14Viewports(origin,async({signIn,openPage,width})=>{
    const [admin,operator,auditor,ordinary]=await Promise.all([
      signIn('owner@example.test'),signIn('staff@example.test'),
      signIn('auditor@example.test'),signIn('member@example.test'),
    ]);
    const editor=await openPage(admin);
    const competing=await openPage(admin);
    const readOnly=await openPage(operator);
    const audit=await openPage(auditor);
    const customer=await openPage(ordinary);
    await Promise.all([go(editor,settings),go(competing,settings),go(readOnly,settings),
      go(audit,origin+'/admin/operation-logs'),go(customer,origin+'/dashboard')]);
    assert.equal(await readOnly.getByRole('button',{name:'发布设置',exact:true}).count(),0);
    await readOnly.getByRole('button',{name:'速率限制设置'}).click();
    assert.equal((await operator.request.get(origin+'/api/admin/quota')).status(),200);
    await go(readOnly,origin+'/admin/monitor');
    await readOnly.getByRole('heading',{name:'全站请求性能',exact:true}).waitFor();
    assert.equal((await operator.request.get(origin+'/api/admin/monitor/billing-alerts')).status(),403);
    await go(audit,settings,404);
    await go(audit,origin+'/admin/channels',404);
    await go(customer,origin+'/admin/monitor',404);
    await go(customer,settings,404);
    assert.equal((await ordinary.request.get(origin+'/api/admin/quota')).status(),403);
    const readSettings=async()=> (await admin.request.get(settingsApi)).json();
    const before=(await readSettings()).current;
    assert.deepEqual(before,{...original,version:before.version});
    const edit=async(page,value)=>{
      await page.getByLabel('站点公告').fill(value);
      await page.getByLabel('变更原因').fill('14.10 isolated viewport '+width);
    };
    const publish=async page=>{
      const response=page.waitForResponse(response=>response.url()===settingsApi && response.request().method()==='POST');
      await page.getByRole('button',{name:'发布设置',exact:true}).click();
      return response;
    };
    const announcement='14.10 隔离验收公告 '+width;
    await edit(editor,announcement);
    await edit(competing,'过期页面中的草稿');
    const published=await publish(editor);
    assert.equal(published.status(),200);
    const conflict=await publish(competing);
    assert.equal(conflict.status(),409);
    await competing.getByText('设置版本已更新，请重新加载再编辑。',{exact:true}).waitFor();
    assert.deepEqual((await readSettings()).current,{...before,version:before.version+1,announcement});
    await go(customer,origin+'/dashboard');
    await customer.getByText(announcement,{exact:true}).waitFor();

    await editor.getByText('当前版本 '+(before.version+1),{exact:true}).waitFor();
    await editor.getByRole('button',{name:'设置版本',exact:true}).click();
    const previous=editor.locator('details').filter({has:editor.getByText('版本 '+before.version,{exact:true})});
    await previous.getByText('版本 '+before.version,{exact:true}).click();
    await previous.getByRole('button',{name:'选择此版本回退'}).click();
    await editor.getByLabel('变更原因').fill('14.10 restore '+width);
    const restored=editor.waitForResponse(response=>response.url()===settingsApi && response.request().method()==='POST');
    await editor.getByRole('button',{name:'确认回退到版本 '+before.version,exact:true}).click();
    const rollback=await restored;
    assert.equal(rollback.status(),200);
    assert.deepEqual((await readSettings()).current,{...before,version:before.version+2});
    for(const [response,action] of [[published,'settings.publish'],[rollback,'settings.rollback']]) {
      const requestId=response.headers()['x-request-id'];
      assert.ok(requestId);
      const trace=await auditor.request.get(origin+'/api/admin/operation-logs?requestId='+requestId);
      assert.equal(trace.status(),200);
      assert.equal((await trace.json()).items[0].action,action);
    }
    await go(customer,origin+'/dashboard');
    assert.equal(await customer.getByText(announcement,{exact:true}).count(),0);
    assert.ok(await editor.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  });
}
