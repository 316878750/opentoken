import assert from 'node:assert/strict';

// Only the isolated integration fixture provides this account and supplier.
export async function verifyChannelForm(base,chromium,width,originalVersion) {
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
    const batch=drawer.getByLabel('批量创建');
    assert.equal(await batch.evaluate(box=>box.offsetWidth>=16),true);
    await batch.check();
    await drawer.getByLabel('批量密钥').waitFor();
    await batch.uncheck();
    await form.getByLabel('名称',{exact:true}).fill(name);
    await form.getByLabel('供应商 API 地址').fill('https://managed-provider.example/v1');
    await form.getByLabel('供应商 Key').fill('test-provider-blue');
    await form.getByLabel('组织').fill('org-fixture');
    await button('获取模型列表',form).click();
    await form.getByLabel('供应商 Key').waitFor({state:'detached'});
    assert.ok((await form.getByLabel('已登记密钥').inputValue()).startsWith('db-'));
    await form.getByText(/已获取 1 个上游模型/).waitFor();
    if(mobile){
      await button('填入相关模型',form).click();
    }else{
      await form.getByRole('combobox',{name:'模型',exact:true}).click();
      await form.getByRole('option',{name:'managed-chat',exact:true}).click();
    }
    await form.getByText('查看实际绑定').click();
    await form.getByText('managed-chat · pilot → vendor/managed').waitFor();
    await form.getByRole('button',{name:/高级设置/}).click();
    await checkLayout('advanced settings');
    await form.getByLabel('渠道标签').fill('ui');
    await form.getByRole('button',{name:/高级设置/}).click();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'channel editor overflow');
    await form.getByRole('button',{name:'提交'}).click();
    const detail=page.getByRole('heading',{name,exact:true}).locator('..');
    await detail.getByRole('button',{name:'测试绑定',exact:true}).click();
    await page.getByRole('button',{name:'确认测试',exact:true}).click();
    await detail.getByText(/managed-chat · pilot · 通过/).waitFor();
    await detail.getByRole('button',{name:'启停与回退',exact:true}).click();
    await detail.getByText(/共同服务此组合/).waitFor();
    assert.equal(await button('启用该草稿版本',detail).isEnabled(),true);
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
    await button('移除模型 managed-chat',drawer).click();
    await drawer.getByLabel('自定义模型名称').fill('managed-chat,value-chat');
    await button('填入',drawer).click();
    await drawer.getByRole('combobox',{name:'分组',exact:true}).click();
    await drawer.getByRole('option',{name:'value',exact:true}).click();
    await drawer.getByRole('combobox',{name:'模型',exact:true}).focus();
    await button('手动编辑',drawer).click();
    const json=page.getByLabel('模型重定向 JSON');
    await json.fill('{"unknown":"invalid"}');
    await button('应用到草稿').click();
    await page.getByText(/请使用 JSON 对象/).waitFor();
    await json.fill('{"value-chat":"vendor/managed"}');
    await button('应用到草稿').click();
    await json.waitFor({state:'detached'});
    assert.equal(await drawer.getByLabel('供应商模型 ID').last().inputValue(),'vendor/managed');
    await button('提交',drawer).click();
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
    await drawer.getByLabel('回退版本').selectOption(originalVersion);
    await drawer.getByText('回退影响范围').waitFor();
    await drawer.getByLabel('变更原因').fill('隔离验收回退');
    await button('回退',drawer).click();
    await drawer.getByText('渠道已回退。').waitFor();
    await drawer.getByLabel('回退版本').waitFor();
    await page.keyboard.press('Escape');
    await drawer.waitFor({state:'detached'});
    if(!mobile){
      await button('添加渠道').click();
      await drawer.getByLabel('名称',{exact:true}).fill('Direct registration test');
      await drawer.getByLabel('供应商 API 地址').fill('https://managed-provider.example/v1');
      await drawer.getByLabel('供应商 Key').fill('test-provider-blue');
      await drawer.getByLabel(/默认测试模型/).fill('vendor/missing');
      await button('提交',drawer).click();
      await drawer.getByRole('heading',{name:'Direct registration test'}).waitFor();
      await drawer.getByText(/请在编辑草稿中添加/).waitFor();
      await button('测试默认模型 · vendor/missing',drawer).click();
      await button('确认测试').click();
      await drawer.getByText(/HTTP 404/).waitFor();
      assert.ok(!(await page.content()).includes('test-provider-blue'));
      await page.keyboard.press('Escape');await drawer.waitFor({state:'detached'});
    }
    if(mobile)await button('菜单').click();
    else {await button('收起侧边栏').click();await button('展开侧边栏').click();}
    await page.getByRole('link',{name:'模型管理',exact:true}).click();
    await page.getByLabel('模型名称').fill('managed-chat');
    await page.getByText('managed-chat',{exact:true}).first().waitFor();
    await button('添加模型').click();
    await drawer.getByLabel('模型名称',{exact:true}).waitFor();
    await checkLayout('model form');
    await button('取消',drawer).click();
    await button('＋ 新增供应商').click();
    await drawer.getByLabel('供应商名称').fill('QA-'+width);
    await button('提交',drawer).click();
    await page.getByRole('button',{name:new RegExp('QA-'+width)}).waitFor();
    await page.getByLabel('模型名称',{exact:true}).fill('managed-chat');
    const modelRow=page.locator('tbody tr').filter({hasText:'managed-chat'}).first();
    await button('编辑',modelRow).click();
    await drawer.getByRole('combobox',{name:'供应商',exact:true}).selectOption('QA-'+width);
    await drawer.getByLabel('描述').fill('test-display-'+width);
    await button('填入模板',drawer).click();
    await button('手动编辑',drawer).click();
    assert.match(await drawer.getByLabel('端点 JSON').inputValue(),/chat/);
    await button('提交',drawer).click();
    await page.getByText('test-display-'+width,{exact:true}).waitFor();
    await page.getByPlaceholder('搜索供应商').fill('QA-'+width);
    await checkLayout('model list');
    await button('删除',modelRow).click();
    await button('确认删除',drawer).click();
    await drawer.waitFor({state:'detached'});
    for(const [path,title] of [['monitor','渠道状态'],['model-discount','模型折扣'],['invoices','发票管理'],['users','用户管理'],
      ['login-logs','登录日志'],['operation-logs','操作日志'],['settings','系统设置'],['','兑换码管理']]){
      await page.goto(base+'/admin'+(path?'/'+path:''));
      await page.getByRole('heading',{name:title,exact:true}).waitFor();
      if(path==='users'){
        await button('添加用户').click();
        await drawer.getByLabel('收件邮箱').waitFor();
        await button('取消',drawer).click();
        await page.getByLabel('用户搜索').fill('member@example.test');
        await button('查询').click();
        const member=page.locator('tbody tr').filter({hasText:'member@example.test'});
        await button('提升',member).click();
        await drawer.getByRole('heading',{name:'提升用户'}).waitFor();
        await button('取消',drawer).click();
        await page.getByLabel('用户搜索').fill('owner@example.test');
        await button('查询').click();
        const own=page.locator('tbody tr').filter({hasText:'owner@example.test'});
        await button('编辑',own).click();
        await drawer.getByLabel('用户名').fill('owner-'+width);
        await drawer.getByLabel('显示名称').fill('Preview '+width);
        await button('提交',drawer).click();
        await own.getByText('owner-'+width,{exact:true}).waitFor();
        await button('编辑',own).click();
      }
      if(path.endsWith('-logs'))await button('查看详情').first().click();
      if(path==='settings'){
        await button('分组与模型定价设置').click();
        await page.getByText('模型计费编辑器').waitFor();
        await checkLayout('price editor');
        await button('分组相关设置').click();
        await button('用户分组').click();
        await page.getByLabel('用户搜索').waitFor();
        await checkLayout('pricing members');
        await button('特殊倍率与可用分组').click();await button('添加分组规则').click();
        await checkLayout('group rules');
        await button('未设置价格模型').click();await checkLayout('unpriced models');
        await button('上游倍率同步').click();
        await page.getByLabel('供应商报价 JSON').fill('[{"model":"sample","inputUsd":"2","cachedUsd":"1","outputUsd":"5"}]');
        await button('对比报价').click();await page.getByText('未登记',{exact:true}).waitFor();
        await checkLayout('quote differences');
        await button('工具调用定价').click();await button('添加工具').click();
        await page.getByLabel('工具标识').fill('search');await page.getByLabel('价格（美元／千次）').fill('4');
        await page.getByLabel('试算工具').fill('search');
        await page.getByText('$4 / 千次 · 默认').waitFor();await checkLayout('tool pricing');
        await button('保存工具价格').click();await drawer.getByLabel('变更原因').waitFor();
        await checkLayout('price confirmation');await button('取消',drawer).click();
        await button('额度限制').click();await page.getByLabel(/运营单码上限/).waitFor();
        await button('设置版本').click();await page.locator('summary').first().waitFor();
      }
      if(path==='model-discount'){
        await page.getByText('暂无模型折扣').waitFor();
        await button('添加模型折扣').click();
        const dialog=page.getByRole('dialog',{name:'模型折扣设置'});
        await dialog.getByLabel('选择用户').selectOption('30000000-0000-4000-8000-000000000006');
        await dialog.getByRole('combobox',{name:'模型',exact:true}).selectOption('mock-text');
        await dialog.getByLabel('倍率').fill('0.42');
        await button('保存',dialog).click();
        const table=page.getByRole('table',{name:'模型折扣列表'});
        await table.getByText('0.42x').waitFor();
        await checkLayout('personal discount table');
        await button('编辑',table).click();
        await dialog.getByLabel('倍率').fill('0.37');
        await button('保存',dialog).click();
        await table.getByText('0.37x').waitFor();
        await button('删除',table).click();
        await button('确认',dialog).click();
        await page.getByText('暂无模型折扣').waitFor();
      }
      if(path==='invoices')await page.getByText(/正式开票/).waitFor();
      if(path==='monitor'){
        await page.getByRole('table',{name:'渠道健康度'}).waitFor();
        await page.getByLabel('时间范围').selectOption('15');
        await page.getByText(/自动刷新倒计时/).waitFor();
        await checkLayout('channel monitor');
      }
      if(!path)await button('签发兑换码').click();
      if(!path || path==='users' || path.endsWith('-logs'))await drawer.waitFor();
      await checkLayout(path);
    }
    await page.goto(base+'/');
    await page.locator('.market-card').first().waitFor();
    await checkLayout('public cards');
    await button('列表视图').click();
    await page.locator('[data-view=list]').waitFor();
    await button('模拟模型').click();
    const cards=page.locator('.market-card');
    await cards.filter({hasText:'mock-text'}).waitFor();
    assert.equal(await cards.count(),1);
    await button('加入对比',cards).click();
    await button('重置').click();
    await button('卡片视图').click();
    await page.getByLabel('已选模型',{exact:true}).waitFor();
    await checkLayout('retained comparison');
    await button('切换至石墨模式').click();
    await page.goto(base+'/dashboard');
    await page.getByTestId('available').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await checkLayout('user dashboard');
    if(mobile)await button('菜单').click();
    else {
      await button('收起侧边栏').click();
      await page.reload();
      await button('展开侧边栏').click();
    }
    await page.getByRole('navigation',{name:'控制台',exact:true}).getByRole('link',{name:'管理员后台'}).click();
    await button('签发兑换码').waitFor();
    await button('切换至浅色模式').click();
    await page.reload();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  } finally {await browser.close();}
}
