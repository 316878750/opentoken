'use client';

import {useEffect,useState} from 'react';
import type {ConsoleSettings} from '@/lib/console-settings';
import {useSiteBrand} from './site-brand';
import {Glyph,SiteBar} from './workbench';
import {useRouter} from 'next/navigation';
import {maxPriceMicros,pricedModels,priceFields,priceLabels,type MarketModel,type PriceField} from '@/lib/market-catalog';
import {catalogPrice,pricingPath} from '@/lib/catalog-display';
import {displayEndpointUrl} from '@/lib/display-endpoints';

const emptyLimits={input:'',cached:'',output:''};
function priceText(range:MarketModel[PriceField]){
  const low=catalogPrice(range.low,10000);
  return range.high===range.low?low:low+' – '+catalogPrice(range.high,10000);
}

function ModelMark({model}:{model:MarketModel}){
  const id=Array.from(model.model).reduce((n,c)=>n+c.codePointAt(0)!,0);
  const paths=[
    'M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
    'M4 12q8-20 16 0T4 12m8-8q20 8 0 16T12 4',
    'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10M7 5l9 5',
    'M2 13h4l3-9 5 16 3-9 2 2h3'
  ];
  return <span className="model-mark" data-tone={model.mock?'mock':id%3}><Glyph path={paths[model.mock?3:id%3]}/></span>;
}

function ContextWindows({models}: {models: MarketModel[]}) {
  const rows = models.filter(model => !model.mock && model.maxContextTokens > 0)
    .sort((a,b) => b.maxContextTokens - a.maxContextTokens)
    .slice(0,3);
  if (!rows.length) return null;
  const largestWindow = rows[0].maxContextTokens;
  return <figure className="context-windows">
    <figcaption>上下文窗口 <span>Token · 容量前 {rows.length} 项</span></figcaption>
    <dl>{rows.map(model=><div key={model.model}>
      <dt>{model.model}</dt>
      <dd>
        <span className="window-track" aria-hidden="true">
          <i style={{width: (100 * model.maxContextTokens / largestWindow) + '%'}}/>
        </span>
        <b>{model.maxContextTokens.toLocaleString('zh-CN')}</b>
      </dd>
    </div>)}</dl>
  </figure>;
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

export function Market({models,origin='',top}:{models:MarketModel[]|null;origin?:string;top?:ConsoleSettings['top']}) {
  const router=useRouter();
  const [query,setQuery]=useState('');
  const [view,setView]=useState<'grid'|'list'>('grid');
  const [category,setCategory]=useState<'全部'|'API 模型'|'模拟模型'>('全部');
  const [streaming,setStreaming]=useState(false);
  const [copyNotice,setCopyNotice]=useState('');
  const [endpointCopy,setEndpointCopy]=useState('');
  const [limits,setLimits]=useState(emptyLimits);
  const [sort,setSort]=useState('');
  const [ids,setIds]=useState<string[]>([]);
  const [selectionNotice,setSelectionNotice]=useState('');
  const [filtersOpen,setFiltersOpen]=useState(true);
  useEffect(()=>{
    const wide = window.matchMedia('(min-width: 52rem)');
    const sync = () => setFiltersOpen(wide.matches);
    sync();
    wide.addEventListener('change',sync);
    return () => wide.removeEventListener('change',sync);
  },[]);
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
  const matches=models?.filter(r=>(category==='全部'||r.mock===(category==='模拟模型'))&&[r.model,r.display?.tags,r.display?.vendor,r.display?.description].join(' ').toLowerCase().includes(query.trim().toLowerCase()) && (!streaming || r.streaming))??[];
  const shown=pricedModels(matches,limits,priceFields.find(f=>f===field)??'',direction==='desc');
  const invalid=priceFields.some(f=>maxPriceMicros(limits[f])===undefined);
  const activeFilterCount=Number(streaming)+priceFields.filter(f=>limits[f].trim()!=='').length;
  function clearFilters(){setCategory('全部');setQuery('');setStreaming(false);setLimits(emptyLimits);setSort('');}
  function toggle(id:string){
    setSelectionNotice('');
    setIds(current=>current.includes(id)?current.filter(item=>item!==id):current.length<3?[...current,id]:current);
  }
  async function copy(model:string){
    try{await navigator.clipboard.writeText(model);setCopyNotice('已复制 '+model);}
    catch{setCopyNotice('请选中模型 ID 后手动复制。');}
  }
  async function copyEndpoint(model:string,name:string,url:string){
    try{await navigator.clipboard.writeText(url);setEndpointCopy(model+'|'+name);setCopyNotice('已复制 '+name+' 接入地址 '+url);}
    catch{setCopyNotice('请选中接入地址后手动复制。');}
  }
  const brand=useSiteBrand();
  return <div className="market">
    <SiteBar area="market" top={top}/>
    <main className="market-main">
      <div className="market-intro"><div><h1>{brand.homeTitle}</h1>{brand.homeIntro&&<p className="site-copy">{brand.homeIntro}</p>}</div>
        {models && <ContextWindows models={models}/>}</div>
      <section aria-label="公开模型目录">
        <div className="market-layout">
        <div className="market-tools">
          <div className="tool-heading"><strong>筛选条件</strong><button type="button" onClick={clearFilters}>重置</button></div>
          <label className="model-search"><span>搜索模型</span><Glyph path="M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0m-2 5 6 6"/><input type="search" placeholder="模型名称、ID 或供应商" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <details className="market-filters" open={filtersOpen} onToggle={event=>setFiltersOpen(event.currentTarget.open)}>
          <summary>筛选模型{activeFilterCount>0 && <span> · 已选 {activeFilterCount} 项</span>}</summary>
          <label className="check"><input type="checkbox" checked={streaming} onChange={e=>setStreaming(e.target.checked)}/>支持流式</label>
        <fieldset className="market-price-tools"><legend>标准价格上限</legend>
          <p id="market-price-rule">美元 / 百万 Token。区间报价按最高价筛选和排序，含上限。</p>
          <div>{priceFields.map(f=><label key={f}>{priceLabels[f]}价上限<input inputMode="decimal" placeholder="不限" maxLength={28}
            aria-describedby="market-price-rule" aria-invalid={maxPriceMicros(limits[f])===undefined} value={limits[f]} onChange={e=>setLimits({...limits,[f]:e.target.value})}/></label>)}
          </div>{invalid && <p role="alert">请输入非负金额，最多六位小数。</p>}
        </fieldset></details></div>
        <div className="market-results">
        <div className="category-row">
            <div className="model-categories" role="group" aria-label="模型类型">
              {(['全部','API 模型','模拟模型'] as const).map(c=><button key={c} aria-pressed={category===c} onClick={()=>setCategory(c)}>{c}</button>)}
            </div>
            <div className="view-modes" role="group" aria-label="切换展示方式">
              <button aria-label="卡片视图" title="卡片视图" onClick={()=>setView('grid')} aria-pressed={view==='grid'}><Glyph path="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/></button>
              <button aria-label="列表视图" title="列表视图" onClick={()=>setView('list')} aria-pressed={view==='list'}><Glyph path="M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13"/></button>
            </div>
          </div>
          <div className="market-summary"><div><strong>{models===null?'模型目录':shown.length+' 个模型'}</strong><span>标准价格 · 美元 / 百万 Token</span></div>
            <label>排序<select value={sort} onChange={e=>setSort(e.target.value)}><option value="">默认顺序</option>
              {priceFields.map(f=><optgroup label={priceLabels[f]} key={f}><option value={f+'-asc'}>{priceLabels[f]}价从低到高</option><option value={f+'-desc'}>{priceLabels[f]}价从高到低</option></optgroup>)}</select></label>
          </div>
        {selected.length>0 && <Comparison models={selected} remove={toggle}/>}
        {selectionNotice && <p role="status">{selectionNotice}</p>}
        {models===null?<p role="alert">模型目录暂时无法读取。 <button onClick={()=>router.refresh()}>重试</button></p>:
          <>
            {!shown.length?<p className="panel">{models.length?'没有符合条件的模型。':'暂无已上架的可用模型。'} {models.length>0 && <button onClick={clearFilters}>清除筛选</button>}</p>:
            <div className="market-grid" data-view={view}>{shown.map(r=><article className="market-card" key={r.model}>
              <div className="model-identity"><div className="model-title"><ModelMark model={r}/><h2>{r.model}</h2></div>
              <div className="market-cap"><span>{r.mock?'模拟模型':'API 模型'}</span><span data-stream={r.streaming}>{r.streaming?'支持流式':'非流式'}</span></div>

              {r.display&&<><p className="market-limits">{[r.display.vendor,r.display.tags,r.display.offer].filter(Boolean).join(' · ')}</p>
                {r.display.description&&<p>{r.display.description}</p>}
                <details><summary>模型资料</summary>
                  {[r.display.provider,r.display.types,r.display.input,r.display.output,r.display.spec,r.display.released].filter(Boolean).join(' · ')}
                  {Object.entries(r.display.endpoints).map(([name,ep])=>{
                    const url=displayEndpointUrl(origin,ep.path);
                    return <p key={name} className="market-endpoint">{name} · {ep.method} <code>{url}</code>
                      <button type="button" className="endpoint-copy" aria-label={'复制 '+r.model+' 的 '+name+' 接入地址'} onClick={()=>copyEndpoint(r.model,name,url)}>{endpointCopy===r.model+'|'+name?'已复制':'复制'}</button></p>;
                  })}
                </details></>}
              <p className="market-limits">上下文 {r.maxContextTokens.toLocaleString('zh-CN')} · 最大输出 {r.maxOutputTokens.toLocaleString('zh-CN')} Token</p>
              </div><dl>{priceFields.map(f=><div key={f}><dt>{priceLabels[f]}</dt><dd>{priceText(r[f])}</dd></div>)}</dl>
              <div className="model-actions"><button className="market-copy" onClick={()=>copy(r.model)} aria-label={'复制 '+r.model+' 的模型 ID'} title="复制模型 ID"><Glyph path="M8 8h12v13H8zM15 5V3H4v13h1"/></button>
              <button className="market-compare-button" aria-pressed={ids.includes(r.model)} disabled={!ids.includes(r.model)&&selected.length>=3} onClick={()=>toggle(r.model)}>{ids.includes(r.model)?'已加入对比':'加入对比'}</button>
              <a className="market-link" href={pricingPath(r.model)}>查看分组报价与接入 <span aria-hidden="true">→</span></a></div>
            </article>)}</div>}
          </>}
        <p role="status" className="muted">{copyNotice}</p>
        </div></div>
      </section>
    </main></div>;
}
