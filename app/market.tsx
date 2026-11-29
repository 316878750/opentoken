'use client';

import {useEffect,useState} from 'react';
import {useRouter} from 'next/navigation';
import type {MarketModel} from '@/lib/market-catalog';
import {pricingPath} from '@/lib/catalog-display';

export function Market({models}:{models:MarketModel[]|null}) {
  const router=useRouter();
  const [query,setQuery]=useState('');
  const [streaming,setStreaming]=useState(false);
  const [copyNotice,setCopyNotice]=useState('');
  useEffect(()=>{
    const refresh=()=>{if(document.visibilityState==='visible')router.refresh();};
    const timer=window.setInterval(refresh,30000);
    document.addEventListener('visibilitychange',refresh);
    window.addEventListener('focus',refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',refresh);window.removeEventListener('focus',refresh);};
  },[router]);
  const shown=models?.filter(r=>r.model.toLowerCase().includes(query.trim().toLowerCase()) && (!streaming || r.streaming))??[];
  async function copy(model:string){
    try{await navigator.clipboard.writeText(model);setCopyNotice('已复制 '+model);}
    catch{setCopyNotice('请选中模型 ID 后手动复制。');}
  }
  return <div className="market">
    <header className="market-header"><a href="/" className="market-brand">OpenToken</a><a href="/dashboard">进入控制台 ↗</a></header>
    <main className="market-main">
      <div className="market-intro"><h1>大模型广场</h1><p>探索可接入的模型，比较能力和标准价格。登录后可查看分组报价并获取调用示例。</p></div>
      <section aria-label="公开模型目录">
        <div className="market-tools"><label>搜索模型<input type="search" placeholder="输入模型名称或 ID" value={query} onChange={e=>setQuery(e.target.value)}/></label>
          <label className="check"><input type="checkbox" checked={streaming} onChange={e=>setStreaming(e.target.checked)}/>支持流式</label></div>
        {models===null?<p role="alert">模型目录暂时无法读取。 <button onClick={()=>router.refresh()}>重试</button></p>:
          <><div className="market-summary"><strong>{shown.length} 个模型</strong><span>标准价格 · 美元 / 百万 Token</span></div>
            {!shown.length?<p className="panel">{models.length?'没有符合条件的模型。':'暂无已上架的可用模型。'} {models.length>0 && <button onClick={()=>{setQuery('');setStreaming(false);}}>清除筛选</button>}</p>:
            <div className="market-grid">{shown.map(r=><article className="market-card" key={r.model}>
              <div className="market-cap"><span>{r.mock?'模拟模型':'API 模型'}</span><span>{r.streaming?'支持流式':'非流式'}</span></div>
              <h2>{r.model}</h2><button className="market-copy" onClick={()=>copy(r.model)} aria-label={'复制 '+r.model+' 的模型 ID'}>复制 ID</button>
              <p className="market-limits">上下文 {r.maxContextTokens.toLocaleString('zh-CN')} · 最大输出 {r.maxOutputTokens.toLocaleString('zh-CN')} Token</p>
              <dl>{[['输入',r.input],['缓存读取',r.cached],['输出',r.output]].map(([label,price])=><div key={label}><dt>{label}</dt><dd>{price}</dd></div>)}</dl>
              <a className="market-link" href={pricingPath(r.model)}>查看分组报价与接入 <span aria-hidden="true">→</span></a>
            </article>)}</div>}
          </>}
        <p role="status" className="muted">{copyNotice}</p>
      </section>
    </main></div>;
}
