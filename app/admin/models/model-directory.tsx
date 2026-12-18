'use client';

import {useState} from 'react';
import {ApiError,useData} from '../../console';
import {ActionFeedback,ListPager} from '../list-controls';
import {Drawer} from '../drawer';
import {DisplayEditor,defaults,writeEntry,type Mode} from './display-editor';
import type {Entry} from '@/lib/admin-directory';
import type {AdminModelCatalog} from '@/lib/admin-models';
import {lookupDisplay} from '@/lib/market-catalog';

export function ModelDirectory({data,timeZone,pricing,error}:{data?:AdminModelCatalog;timeZone:string;pricing:(code:string)=>void;error?:string|null}){
  const directory=useData<{items:Entry[]}>('/api/admin/directory');
  const entries=directory.data?.items??[];
  const vendors=entries.filter(e=>e.kind==='vendor');
  const [copied,copy]=useState('');
  const [copiedEndpoint,copyEndpoint]=useState('');
  const [tab,choose]=useState(''),[search,query]=useState(''),[vendor,filter]=useState('');
  const [compact,toggle]=useState(false),[page,go]=useState(1),[order,sort]=useState('');
  const [mode,set]=useState<Mode|null>(null),[tools,show]=useState(''),[busy,wait]=useState(false);
  const [notice,tell]=useState(''),[problem,fail]=useState(''),[hint,hide]=useState(true);
  const [selected,check]=useState<string[]>([]);
  const runtime=data?.models??[];
  const profiles=entries.filter(e=>e.kind==='model');
  const names=Array.from(new Set([...runtime.map(m=>m.code),...profiles.map(e=>e.name)]));
  const rows=names.map(name=>{
    const live=runtime.find(m=>m.code===name);
    const item=profiles.find(e=>e.name===name);
    const display=(item??lookupDisplay(name,profiles))?.body;
    return {name,item,live,display};
  });
  const matches=rows.filter(r=>(!tab||r.display?.vendor===tab)&&r.name.toLowerCase().includes(search.toLowerCase().trim())
    &&(r.display?.vendor??'').toLowerCase().includes(vendor.toLowerCase().trim()));
  if(order)matches.sort((a,b)=>(order.startsWith('home')?Number(b.display?.featured??true)-Number(a.display?.featured??true):
    (b.display?.weight??0)-(a.display?.weight??0))*(order.endsWith('-')?-1:1));
  const current=Math.min(page,Math.max(1,Math.ceil(matches.length/10)));
  const editable=data?.canWrite;
  const sync=rows.filter(r=>r.live&&(!r.item||r.item.body.sync));
  const date=(s?:string)=>s?new Date(s).toLocaleString('zh-CN',{timeZone}):'—';
  function open(next:Mode){set(next);show('');tell('');fail('');}
  function reset(){query('');filter('');choose('');go(1);sort('');check([]);}
  async function action(work:()=>Promise<unknown>){
    if(busy)return;
    wait(true);fail('');tell('');
    try{await work();tell('模型展示配置已保存。');show('');check([]);}
    catch(e){fail(e instanceof ApiError?e.message:'保存结果待确认，请刷新核对。');}
    finally{wait(false);directory.refresh();}
  }
  const headings=['图标','模型名称','匹配类型','参与同步','是否显示首页','排序权重','描述','供应商','标签','模型类型','输入','输出','上下文','最大输入Token长度','最大输出Token长度','最大思考内容Token长度','规格','发布日期','端点','已绑定渠道','可用分组','计费类型','创建时间','更新时间'];
  return <section className="panel">
    <h1>模型管理</h1>
    {hint&&<div className="tip">此处配置模型广场的展示资料。实际调用与路由请前往 <a href="/admin/channels">渠道管理</a>，基础费率在「定价与分组」维护。
      <button aria-label="关闭提示" onClick={()=>hide(false)}>×</button></div>}
    <div className="vendor-tabs">
      <button aria-pressed={!tab} onClick={()=>{choose('');go(1);}}>全部 <small>{rows.length}</small></button>
      {vendors.map(v=><button key={v.name} aria-pressed={tab===v.name} onClick={()=>{choose(v.name);go(1);}}>{v.name}
        <small>{rows.filter(r=>r.display?.vendor===v.name).length}</small></button>)}
      {editable&&<><button onClick={()=>open({kind:'vendor'})}>＋ 新增供应商</button>
        {tab&&<button onClick={()=>show('vendor')}>操作</button>}</>}
    </div>
    <div className="tool-row">
      {editable&&<><button className="primary directory-add" onClick={()=>open({kind:'model'})}>添加模型</button>
        <button onClick={()=>show('unconfigured')}>未配置模型</button>
        <button onClick={()=>show('sync')}>同步</button>
        <button onClick={()=>show('preset')}>预填组管理</button></>}
      <button onClick={()=>pricing('')}>定价与分组</button>
      <button className="push" aria-pressed={compact} onClick={()=>toggle(!compact)}>紧凑列表</button>
    </div>
    <form className="filters directory-query" onSubmit={e=>{e.preventDefault();go(1);}} onReset={reset}>
      <input aria-label="模型名称" placeholder="搜索模型名称" value={search} onChange={e=>{query(e.target.value);go(1);}}/>
      <input aria-label="搜索供应商" placeholder="搜索供应商" value={vendor} onChange={e=>{filter(e.target.value);go(1);}}/>
      <button>查询</button><button type="reset">重置</button>
    </form>
    <ActionFeedback busy={busy} error={error||directory.error||problem} message={notice}/>
    <div className="table-wrap"><table aria-label="模型管理列表" className={'phone-records directory-table '+(compact?'compact':'')}>
      <thead><tr>{headings.map(h=><th key={h}>{h==='是否显示首页'||h==='排序权重'?<button onClick={()=>{
        const key=h==='是否显示首页'?'home':'weight';sort(order===key?key+'-':key);go(1);
      }}>{h} ⇅</button>:h}</th>)}<th>操作</th></tr></thead>
      <tbody>{matches.slice(current*10-10,current*10).map(({name,item,display:d,live})=>{
        const cells=[d?.icon||'—',<span key="model"><strong>{name}</strong> <button title="复制模型名称" aria-label={'复制 '+name} onClick={async()=>{
          try{await navigator.clipboard.writeText(name);copy(name);}catch{fail('无法复制，请手动选取名称。');}
        }}>{copied===name?'已复制':'⧉'}</button></span>,d?.match??'精确',d?.sync===false?'否':'是',d?.featured===false?'否':'是',d?.weight??0,
          d?.description,d?.vendor,d?.tags,d?.types,d?.input,d?.output,d?.context||live?.maxContextTokens,d?.maxInput,d?.maxOutput||live?.maxOutputTokens,
          d?.maxReasoning,d?.spec,d?.released,
          Object.keys(d?.endpoints??{}).length?<span key="endpoints" className="endpoint-list">{Object.entries(d!.endpoints).map(([epName,ep])=>
            <span key={epName} className="endpoint-item">{epName} · {ep.method} <code>{ep.path}</code>
              <button type="button" title="复制端点地址" aria-label={'复制 '+name+' 的 '+epName+' 端点地址'} onClick={async()=>{
                try{await navigator.clipboard.writeText(ep.path);copyEndpoint(name+'|'+epName);}catch{fail('无法复制，请手动选取端点地址。');}
              }}>{copiedEndpoint===name+'|'+epName?'已复制':'⧉'}</button></span>)}</span>:undefined,
          live?.bindings.reduce((n,b)=>n+b.channels,0),
          live?.rates.filter(r=>!r.closedAt).map(r=>r.group).join('、'),live?.rates.length?'按量':'未定价',date(item?.createdAt),date(item?.updatedAt)];
        return <tr key={name}>{cells.map((c,i)=><td className={c==null||c===''?'empty-field':undefined} data-label={headings[i]} key={headings[i]}>{c==null||c===''?'—':c}</td>)}
          <td data-label="操作" className="record-wide">
            {editable&&<>
              <button disabled={busy} onClick={()=>action(()=>writeEntry('model',name,{...defaults(),featured:true,...d,match:item?.body.match??'精确',enabled:d?.enabled===false},item))}>{d?.enabled===false?'启用':'禁用'}</button>
              <button onClick={()=>open({kind:'model',item,name})}>编辑</button>
              {item&&<button className="danger" onClick={()=>open({kind:'model',item,remove:true})}>删除</button>}
            </>}
            <button onClick={()=>pricing(live?name:'')}>{live?'定价':'分组'}</button>
          </td></tr>;
      })}</tbody>
    </table></div>
    {!matches.length&&directory.data&&<p className="list-empty">暂无模型</p>}
    <ListPager page={current} count={matches.slice(current*10-10,current*10).length} onNext={current*10<matches.length?()=>go(current+1):undefined}
      onPrevious={current>1?()=>go(current-1):undefined}/>
    {mode&&<DisplayEditor mode={mode} entries={entries} close={()=>set(null)} done={()=>{set(null);reset();directory.refresh();tell('已保存，展示配置不会修改渠道。');}}/>}
    {tools&&<Drawer directory title={tools==='sync'?'同步预览':tools==='unconfigured'?'未配置模型':tools==='preset'?'预填组管理':'供应商管理'} onClose={()=>show('')} busy={busy}>
      <section className="panel">
        {tools==='preset'&&<button onClick={()=>open({kind:'preset'})}>新增预填组</button>}
        {entries.filter(e=>e.kind===tools).map(e=><div key={e.name} className="tool-row"><strong>{e.name}</strong>
          <button className="push" onClick={()=>open({kind:e.kind,item:e})}>编辑</button>
          <button onClick={()=>open({kind:e.kind,item:e,remove:true})}>删除</button></div>)}
        {tools==='unconfigured'&&<>{rows.filter(r=>!r.display).map(r=><div key={r.name} className="tool-row">{r.name}
          <button className="push" onClick={()=>open({kind:'model',name:r.name})}>添加模型</button></div>)}
          {!rows.some(r=>!r.display)&&<p>所有本地模型均有匹配资料。</p>}</>}
        {tools==='sync'&&<>
          <p>从本地计费目录同步上下文与最大输出长度。选择要新增或覆盖的记录，保留其他资料。未连接外部官方模型库。</p>
          {sync.map(r=><label key={r.name}><input type="checkbox" checked={selected.includes(r.name)} onChange={e=>
            check(e.target.checked?[...selected,r.name]:selected.filter(n=>n!==r.name))}/>{r.name} · {r.item?'覆盖':'新增'} · {r.live?.maxContextTokens} / {r.live?.maxOutputTokens}</label>)}
          <ActionFeedback busy={busy} error={problem}/>
          <div className="actions"><button className="primary" disabled={!selected.length||busy} onClick={()=>action(async()=>{
            for(const r of sync.filter(r=>selected.includes(r.name)))await writeEntry('model',r.name,{...defaults(),featured:true,...r.display,
              match:r.item?.body.match??'精确',context:String(r.live!.maxContextTokens),maxOutput:String(r.live!.maxOutputTokens)},r.item);
          })}>确认同步</button></div></>}
      </section>
    </Drawer>}
  </section>;
}
