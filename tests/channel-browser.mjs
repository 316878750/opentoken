import assert from 'node:assert/strict';

// Only the isolated integration fixture provides this account and supplier.
export async function verifyChannelForm(base,chromium,width) {
  assert.equal(new URL(base).hostname,'127.0.0.1');
  const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL||undefined});
  try {
    const mobile=width===390;
    const ctx=await browser.newContext({viewport:{width,height:mobile?844:900},isMobile:mobile,hasTouch:mobile});
    const page=await ctx.newPage();
    page.setDefaultTimeout(12000);
    const button=(name,root=page)=>root.getByRole('button',{name,exact:true});
    const drawer=page.locator('dialog.admin-drawer[open]');
    const checkLayout=async label=>{
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
        [...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)),label+' overflow '+width);
    };
    await page.goto(base+'/admin/channels');await page.getByLabel('邮箱').fill('owner@example.test');
    await page.getByLabel('密码',{exact:true}).fill('fixture-test-password');
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('button',{name:'添加渠道'}).click();
    const form=page.locator('form').filter({has:page.getByRole('heading',{name:'核心配置'})});
    const name='Browser channel '+width;
    await checkLayout('add channel');
    await form.getByLabel('名称',{exact:true}).fill(name);
    await form.getByLabel('供应商 API 地址').fill('https://managed-provider.example/v1');
    await form.getByLabel('供应商 Key').fill('test-provider-blue');
    await form.getByRole('button',{name:'登记并获取模型列表'}).click();
    await form.getByLabel('供应商 Key').waitFor({state:'detached'});
    assert.ok((await form.getByLabel('已登记密钥').inputValue()).startsWith('db-'));
    await form.getByLabel('上游模型列表').selectOption('vendor/managed');
    if(mobile){
      await button('填入上游同名模型',form).click();
      assert.equal(await form.getByLabel('对外模型与分组').inputValue(),'managed-chat:pilot');
    }else{
      await button('添加绑定',form).click();
      await form.getByLabel('对外模型与分组').selectOption('managed-chat:pilot');
    }
    assert.equal(await form.getByLabel('供应商模型 ID').inputValue(),'vendor/managed');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'channel editor overflow');
    await form.getByRole('button',{name:'保存草稿'}).click();
    const detail=page.getByRole('heading',{name,exact:true}).locator('..');
    await detail.getByRole('button',{name:'测试绑定',exact:true}).click();
    await page.getByRole('button',{name:'确认测试',exact:true}).click();
    await detail.getByText(/managed-chat · pilot · 通过/).waitFor();
    await detail.getByRole('button',{name:'启停与回退',exact:true}).click();
    await detail.getByText(/无法直接接管/).waitFor();
    assert.equal(await button('启用该草稿版本',detail).isEnabled(),false);
    assert.ok(!(await page.content()).includes('test-provider-blue'));
    await checkLayout('channel publishing');
    await page.keyboard.press('Escape');
    await drawer.waitFor({state:'detached'});
    await page.getByLabel('渠道关键词').fill(name);
    await page.getByLabel('模型关键字').fill('vendor/managed');
    await page.getByLabel('选择分组').selectOption('pilot');
    const row=page.locator('tbody tr').filter({hasText:name});
    await row.waitFor();await checkLayout('channel row');
    await button('列设置').click();
    await page.getByLabel('响应时间',{exact:true}).uncheck();
    assert.equal(await row.locator('[data-label="响应时间"]').count(),0);
    await button('恢复默认').click();
    await button('复制',row).click();
    assert.equal(await drawer.getByLabel('名称',{exact:true}).inputValue(),name+' 副本');
    assert.equal(await drawer.getByLabel('供应商 Key').count(),0);
    await button('移除绑定',drawer).click();
    await drawer.getByLabel('筛选可绑定项').fill('managed-chat');
    await button('填入所选范围',drawer).click();
    assert.equal(await drawer.getByLabel('供应商模型 ID').first().inputValue(),'vendor/managed');
    await drawer.getByLabel('筛选可绑定项').fill('value-chat');
    await button('填入所选范围',drawer).click();
    await button('手动编辑映射',drawer).click();
    const json=page.getByLabel('模型重定向 JSON');
    await json.fill('{"unknown":"invalid"}');
    await button('应用到草稿').click();
    await page.getByText(/请使用 JSON 对象/).waitFor();
    await json.fill('{"value-chat":"vendor/managed"}');
    await button('应用到草稿').click();
    await json.waitFor({state:'detached'});
    assert.equal(await drawer.getByLabel('供应商模型 ID').last().inputValue(),'vendor/managed');
    await button('保存草稿',drawer).click();
    await button('批量测试',drawer).click();
    await page.getByText(/最多发送 2 笔/).waitFor();
    await button('开始批量测试').click();
    await page.getByText(/测试完成，通过 2 \/ 2/).waitFor();
    await page.keyboard.press('Escape');
    await drawer.waitFor({state:'detached'});
    await page.getByLabel('渠道关键词').fill(name);
    await page.locator('tbody tr').filter({hasText:name+' 副本'}).waitFor();
    await button('编辑',page.locator('tbody tr').filter({has:page.getByText(name,{exact:true})})).click();
    assert.equal(await drawer.getByLabel('名称',{exact:true}).inputValue(),name);
    await page.keyboard.press('Escape');
    await page.getByLabel('渠道关键词').fill('none-'+crypto.randomUUID());
    await page.getByText(/没有符合条件的渠道/).waitFor();
    await button('重置').click();
    await button('列设置').click();
    await checkLayout('channel filters');
    // The isolated fixture leaves Primary on its first version, with its second version tested.
    const primary=page.locator('tbody tr').filter({has:page.getByText('Primary',{exact:true})});
    await button('禁用',primary).click();
    await button('确认禁用',drawer).waitFor();
    assert.equal(await button('启用该草稿版本',drawer).count(),0);
    await button('取消',drawer).click();
    await button('切换版本',primary).click();
    await drawer.getByLabel('变更原因').fill('隔离验收切换');
    await button('启用该草稿版本',drawer).click();
    await drawer.getByText('渠道已启用。').waitFor();
    await drawer.getByLabel('回退版本').selectOption({index:1});
    await drawer.getByText('回退影响范围').waitFor();
    await drawer.getByLabel('变更原因').fill('隔离验收回退');
    await button('回退',drawer).click();
    await drawer.getByText('渠道已回退。').waitFor();
    await page.keyboard.press('Escape');
    await drawer.waitFor({state:'detached'});
    if(!mobile){
      await button('添加渠道').click();
      await drawer.getByLabel('名称',{exact:true}).fill('Direct registration test');
      await drawer.getByLabel('供应商 API 地址').fill('https://managed-provider.example/v1');
      await drawer.getByLabel('供应商 Key').fill('test-provider-blue');
      await drawer.getByLabel(/默认测试模型/).fill('vendor/managed');
      await button('登记并保存草稿',drawer).click();
      await drawer.getByRole('heading',{name:'Direct registration test'}).waitFor();
      await drawer.getByText(/请在编辑草稿中添加/).waitFor();
      assert.ok(!(await page.content()).includes('test-provider-blue'));
      await page.keyboard.press('Escape');await drawer.waitFor({state:'detached'});
    }
    if(mobile)await button('菜单').click();
    else {await button('收起侧边栏').click();await button('展开侧边栏').click();}
    await page.getByRole('link',{name:'模型管理',exact:true}).click();
    await page.getByLabel('模型名称').fill('managed-chat');
    await page.getByText('managed-chat',{exact:true}).first().waitFor();
    await button('新增模型').click();
    await drawer.getByLabel('代号').waitFor();
    await checkLayout('model form');
    await button('取消',drawer).click();
    for(const [path,title] of [['model-discount','模型折扣'],['invoices','发票管理'],['users','用户管理'],
      ['login-logs','登录日志'],['operation-logs','操作日志'],['settings','系统设置'],['','兑换码管理']]){
      await page.goto(base+'/admin'+(path?'/'+path:''));
      await page.getByRole('heading',{name:title,exact:true}).waitFor();
      if(path==='users')await button('变更角色').first().click();
      if(path.endsWith('-logs'))await button('查看详情').first().click();
      if(path==='settings'){
        await button('额度限制').click();await page.getByLabel(/运营单码上限/).waitFor();
        await button('设置版本').click();await page.locator('summary').first().waitFor();
      }
      if(path==='model-discount')await page.getByRole('table',{name:'模型折扣列表'}).waitFor();
      if(path==='invoices')await page.getByText(/正式开票/).waitFor();
      if(!path)await button('签发兑换码').click();
      if(!path || path==='users' || path.endsWith('-logs'))await drawer.waitFor();
      await checkLayout(path);
    }
  } finally {await browser.close();}
}
