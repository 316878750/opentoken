import assert from 'node:assert/strict';

// Only the isolated integration fixture provides this account and supplier.
export async function verifyChannelForm(base,chromium,width) {
  assert.equal(new URL(base).hostname,'127.0.0.1');
  const browser=await chromium.launch({channel:process.env.OPENTOKEN_CHROME_CHANNEL||undefined});
  try {
    const mobile=width===390;
    const ctx=await browser.newContext({viewport:{width,height:mobile?844:900},isMobile:mobile,hasTouch:mobile});
    const page=await ctx.newPage();
    await page.goto(base+'/admin/channels');await page.getByLabel('邮箱').fill('owner@example.test');
    await page.getByLabel('密码',{exact:true}).fill('fixture-test-password');
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('button',{name:'新增渠道'}).click();
    const form=page.locator('form').filter({has:page.getByRole('heading',{name:'新增渠道'})});
    const name='Browser channel '+width;
    await form.getByLabel('名称',{exact:true}).fill(name);
    await form.getByRole('button',{name:'登记新地址和 Key'}).click();
    await form.getByLabel('供应商 API 地址').fill('https://managed-provider.example/v1');
    await form.getByLabel('供应商 Key').fill('test-provider-blue');
    await form.getByRole('button',{name:'登记并选择'}).click();
    await form.getByLabel('供应商 Key').waitFor({state:'detached'});
    assert.ok((await form.getByLabel('已登记密钥').inputValue()).startsWith('db-'));
    await form.getByRole('button',{name:'获取上游模型列表'}).click();
    await form.getByLabel('上游模型列表').selectOption('vendor/managed');
    await form.getByRole('button',{name:'添加绑定'}).click();
    await form.getByLabel('对外模型与分组').selectOption('managed-chat:pilot');
    assert.equal(await form.getByLabel('供应商模型 ID').inputValue(),'vendor/managed');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'channel editor overflow');
    await form.getByRole('button',{name:'保存草稿'}).click();
    const detail=page.getByRole('heading',{name,exact:true}).locator('..');
    await detail.getByRole('button',{name:'测试绑定',exact:true}).click();
    await detail.getByText(/managed-chat · pilot · 通过/).waitFor();
    assert.equal(await detail.getByRole('button',{name:'启用该草稿版本'}).isEnabled(),true);
    assert.ok(!(await page.content()).includes('test-provider-blue'));
  } finally {await browser.close();}
}
