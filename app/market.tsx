'use client';

import {useEffect,useState} from 'react';
import {useRouter} from 'next/navigation';
import {maxPriceMicros,pricedModels,priceFields,priceLabels,type MarketModel,type PriceField} from '@/lib/market-catalog';
import {catalogPrice,pricingPath} from '@/lib/catalog-display';

const emptyLimits={input:'',cached:'',output:''};
function priceText(range:MarketModel[PriceField]){
  const low=catalogPrice(range.low,10000);
  return range.high===range.low?low:low+' – '+catalogPrice(range.high,10000);
}

function Comparison({models,remove}:{models:MarketModel[];remove:(id:string)=>void}){
  return <section className="market-comparison" aria-label="已选模型">
    <h2>模型对比 <small>{models.length} / 3</small></h2>
    <div className="market-picks">{models.map(m=><button key={m.model} onClick={()=>remove(m.model)} aria-label={'移除 '+m.model}>{m.model} ×</button>)}</div>
    {models.length===1?<p>再选择一个模型即可并排比较。</p>:
      <div className="compare-scroll" tabIndex={0} role="region" aria-label="横向浏览模型对比">
        <table aria-label="模型标准价与能力对比"><thead><tr><th scope="col">对比项</th>{models.map(m=><th scope="col" key={m.model}>{m.model}</th>)}</tr></thead>
          <tbody>{priceFields.map(f=><tr key={f}><th scope="row">{priceLabels[f]}标准价</th>{models.map(m=><td key={m.model}>{priceText(m[f])}</td>)}</tr>)}
            <tr><th scope="row">上下文 Token</th>{models.map(m=><td key={m.model}>{m.maxContextTokens.toLocaleString('zh-CN')}</td>)}</tr>
            <tr><th scope="row">最大输出 Token</th>{models.map(m=><td key={m.model}>{m.maxOutputTokens.toLocaleString('zh-CN')}</td>)}</tr>
            <tr><th scope="row">流式输出</th>{models.map(m=><td key={m.model}>{m.streaming?'支持':'不支持'}</td>)}</tr>
            <tr><th scope="row">接入</th>{models.map(m=><td key={m.model}><a href={pricingPath(m.model)} aria-label={'接入 '+m.model}>查看分组报价</a></td>)}</tr>
          </tbody></table>
      </div>}
  </section>;
}

export function Market({models}:{models:MarketModel[]|null}) {
  const router=useRouter();
  const [query,setQuery]=useState('');
  const [streaming,setStreaming]=useState(false);
  const [copyNotice,setCopyNotice]=useState('');
  const [limits,setLimits]=useState(emptyLimits);
  const [sort,setSort]=useState('');
  const [ids,setIds]=useState<string[]>([]);
  const [selectionNotice,setSelectionNotice]=useState('');
  useEffect(()=>{
    const refresh=()=>{if(document.visibilityState==='visible')router.refresh();};
    const timer=window.setInterval(refresh,30000);
    document.addEventListener('visibilitychange',refresh);
    window.addEventListener('focus',refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',refresh);window.removeEventListener('focus',refresh);};
  },[router]);
  useEffect(()=>{
    if(!models)return;
    const missing=ids.filter(id=>!models.some(m=>m.model===id));
    if(missing.length){
      setIds(current=>current.filter(id=>!missing.includes(id)));
      setSelectionNotice('已从对比中移除下架模型：'+missing.join('、'));
    }
  },[models,ids]);
  const selected=ids.flatMap(id=>models?.find(m=>m.model===id)??[]);
  const [field,direction]=sort.split('-');
  const matches=models?.filter(r=>r.model.toLowerCase().includes(query.trim().toLowerCase()) && (!streaming || r.streaming))??[];
  const shown=pricedModels(matches,limits,priceFields.find(f=>f===field)??'',direction==='desc');
  const invalid=priceFields.some(f=>maxPriceMicros(limits[f])===undefined);
  function clearFilters(){setQuery('');setStreaming(false);setLimits(emptyLimits);setSort('');}
  function toggle(id:string){
    setSelectionNotice('');
    setIds(current=>current.includes(id)?current.filter(item=>item!==id):current.length<3?[...current,id]:current);
  }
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
        <fieldset className="market-price-tools"><legend>标准价格 · 美元 / 百万 Token</legend>
          <p id="market-price-rule">可组合设置上限，含边界值。区间报价按最高价筛选和排序。</p>
          <div>{priceFields.map(f=><label key={f}>{priceLabels[f]}价上限<input inputMode="decimal" placeholder="不限" maxLength={28}
            aria-describedby="market-price-rule" aria-invalid={maxPriceMicros(limits[f])===undefined} value={limits[f]} onChange={e=>setLimits({...limits,[f]:e.target.value})}/></label>)}
            <label>排序<select value={sort} onChange={e=>setSort(e.target.value)}><option value="">默认顺序</option>
              {priceFields.map(f=><optgroup label={priceLabels[f]} key={f}><option value={f+'-asc'}>{priceLabels[f]}价从低到高</option><option value={f+'-desc'}>{priceLabels[f]}价从高到低</option></optgroup>)}</select></label>
          </div>{invalid && <p role="alert">请输入非负金额，最多六位小数。</p>}
        </fieldset>
        {selected.length>0 && <Comparison models={selected} remove={toggle}/>}
        {selectionNotice && <p role="status">{selectionNotice}</p>}
        {models===null?<p role="alert">模型目录暂时无法读取。 <button onClick={()=>router.refresh()}>重试</button></p>:
          <><div className="market-summary"><strong>{shown.length} 个模型</strong><span>标准价格 · 美元 / 百万 Token</span></div>
            {!shown.length?<p className="panel">{models.length?'没有符合条件的模型。':'暂无已上架的可用模型。'} {models.length>0 && <button onClick={clearFilters}>清除筛选</button>}</p>:
            <div className="market-grid">{shown.map(r=><article className="market-card" key={r.model}>
              <div className="market-cap"><span>{r.mock?'模拟模型':'API 模型'}</span><span>{r.streaming?'支持流式':'非流式'}</span></div>
              <h2>{r.model}</h2><button className="market-copy" onClick={()=>copy(r.model)} aria-label={'复制 '+r.model+' 的模型 ID'}>复制 ID</button>
              <p className="market-limits">上下文 {r.maxContextTokens.toLocaleString('zh-CN')} · 最大输出 {r.maxOutputTokens.toLocaleString('zh-CN')} Token</p>
              <dl>{priceFields.map(f=><div key={f}><dt>{priceLabels[f]}</dt><dd>{priceText(r[f])}</dd></div>)}</dl>
              <button className="market-compare-button" aria-pressed={ids.includes(r.model)} disabled={!ids.includes(r.model)&&selected.length>=3} onClick={()=>toggle(r.model)}>{ids.includes(r.model)?'已加入对比':'加入对比'}</button>
              <a className="market-link" href={pricingPath(r.model)}>查看分组报价与接入 <span aria-hidden="true">→</span></a>
            </article>)}</div>}
          </>}
        <p role="status" className="muted">{copyNotice}</p>
      </section>
    </main></div>;
}
