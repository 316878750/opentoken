'use client';

import {useState} from 'react';
import {ListPager} from '../list-controls';
import type {Channel,ChannelData} from './channel-manager';

const types = {'':'全部',compatible:'OpenAI 兼容',official:'官方 OpenAI'};
const columns=['ID','名称','分组','类型','状态','响应时间','优先级','权重'] as const;
const state=(c:Channel)=>c.enabled?'已启用':c.autoDisabledAt?'自动禁用':c.active?'已停用':'草稿';
const current=(c:Channel)=>c.active??c.draft;
const defaults={text:'',model:'',group:'',status:'',type:'',tag:''};

export function ChannelList({data,refresh,open,edit,busy,bulk}:{
  data:ChannelData;refresh:()=>void;open:(id:string,section:string)=>void;
  edit:(channel?:Channel,copy?:boolean)=>void;busy:boolean;
  bulk:(action:'test'|'enable'|'disable',ids:string[])=>void;
}) {
  const [filters,setFilters]=useState(defaults);
  const [page,setPage]=useState(1);
  const [size,setSize]=useState(10);
  const [sort,setSort]=useState(false);
  const [dense,setDense]=useState(false);
  const [config,setConfig]=useState(false);
  const [hidden,setHidden]=useState<string[]>([]);
  const [selected,setSelected]=useState<string[]>([]);
  const filter=(next:Partial<typeof defaults>)=>{setPage(1);setFilters({...filters,...next});};
  const groups=[...new Set(data.items.flatMap(c=>[c.active,c.draft].flatMap(v=>v?.bindings.map(b=>b.group)??[])))];
  const tagCounts=data.tags??[];
  const rows=data.items.filter(c=>{
    if(filters.status && filters.status!==state(c))return false;
    const version=current(c);
    if(filters.type && filters.type!==version?.type)return false;
    if(filters.tag && (version?.tag??'').trim()!==filters.tag)return false;
    return [c.active,c.draft].some(v=>v && [c.id,v.name,v.tag,v.endpoint,v.credentialRef].join(' ').toLowerCase().includes(filters.text.toLowerCase().trim()) &&
      ((!filters.group && !filters.model.trim()) || ((!filters.group || v.selection?.groups.includes(filters.group)) && [v.testModel?.upstreamModel,...(v.selection?.models??[])].some(id=>id?.toLowerCase().includes(filters.model.trim().toLowerCase()))) || v.bindings.some(b=>(!filters.group || b.group===filters.group) &&
        [b.model,b.upstreamModel].join(' ').toLowerCase().includes(filters.model.trim().toLowerCase()))));
  });
  if(sort)rows.sort((a,b)=>a.id.localeCompare(b.id));
  const last=Math.max(1,Math.ceil(rows.length/size)), at=Math.min(page,last);
  const visible=columns.filter(col=>data.canWrite || !['优先级','权重'].includes(col));
  const pageIds=rows.slice((at-1)*size,at*size).map(c=>c.id);
  const picked=selected.filter(id=>rows.some(c=>c.id===id));
  const allPicked=pageIds.length>0 && pageIds.every(id=>picked.includes(id));
  const toggle=(id:string)=>setSelected(current=>current.includes(id)?current.filter(x=>x!==id):[...current,id]);
  const toggleAll=()=>setSelected(allPicked?picked.filter(id=>!pageIds.includes(id)):[...new Set([...picked,...pageIds])]);

  return <>
    <div className="admin-tabs">{Object.entries(types).map(([type,label])=><button key={type}
      aria-pressed={filters.type===type} onClick={()=>filter({type})}>{label}<small>{data.items.filter(c=>!type || current(c)?.type===type).length}</small></button>)}</div>
    <div className="tool-row">
      <button aria-pressed={dense} onClick={()=>setDense(!dense)}>{dense?'自适应列表':'紧凑列表'}</button>
      <label><input type="checkbox" checked={sort} onChange={()=>{setSort(!sort);setPage(1);}}/>使用 ID 排序</label>
      <label className="push">状态筛选<select value={filters.status} onChange={e=>filter({status:e.target.value})}>
        <option value="">全部</option>{['已启用','自动禁用','已停用','草稿'].map(s=><option key={s}>{s}</option>)}</select></label>
    </div>
    <div className="tool-row">
      {data.canWrite && <button className="primary" disabled={busy} onClick={()=>edit()}>添加渠道</button>}
      <button disabled={busy} onClick={refresh}>刷新</button>
      <button aria-expanded={config} onClick={()=>setConfig(!config)}>列设置</button>
      <input type="search" className="push" aria-label="渠道关键词" value={filters.text} onChange={e=>filter({text:e.target.value})} placeholder="渠道 ID、名称、密钥引用、API 地址"/>
      <input type="search" aria-label="模型关键字" value={filters.model} onChange={e=>filter({model:e.target.value})} placeholder="模型关键字"/>
      <select aria-label="选择分组" value={filters.group} onChange={e=>filter({group:e.target.value})}><option value="">选择分组</option>
        {groups.map(group=><option key={group}>{group}</option>)}</select>
      <select aria-label="选择标签" value={filters.tag} onChange={e=>filter({tag:e.target.value})}><option value="">全部标签</option>
        {tagCounts.map(item=><option key={item.tag} value={item.tag}>{item.tag}（{item.count}）</option>)}</select>
      <button onClick={()=>filter(defaults)}>重置</button>
    </div>
    {!!tagCounts.length && <div className="tool-row" aria-label="标签聚合">
      <span className="muted">标签聚合</span>
      {tagCounts.map(item=><button className="tag" key={item.tag} aria-pressed={filters.tag===item.tag}
        onClick={()=>filter({tag:filters.tag===item.tag?'':item.tag})}>{item.tag} <small>{item.count}</small></button>)}
      {filters.tag && <button onClick={()=>filter({tag:''})}>清除标签</button>}
    </div>}
    {config && <div className="tool-row">{visible.map(col=><label key={col}>
      <input type="checkbox" checked={!hidden.includes(col)} disabled={col==='名称'} onChange={e=>setHidden(e.target.checked?hidden.filter(x=>x!==col):[...hidden,col])}/>{col}
    </label>)}<button onClick={()=>setHidden([])}>恢复默认</button></div>}
    {data.canWrite && pageIds.length>0 && <div className="tool-row"><label><input type="checkbox" checked={allPicked} onChange={toggleAll}/>全选当前页</label></div>}
    {data.canWrite && picked.length>0 && <div className="tool-row" role="group" aria-label="批量操作">
      <span role="status">已选 {picked.length} 个渠道</span>
      <button disabled={busy} onClick={()=>bulk('test',picked)}>批量测试</button>
      <button disabled={busy} onClick={()=>bulk('enable',picked)}>批量启用</button>
      <button disabled={busy} onClick={()=>bulk('disable',picked)}>批量停用</button>
      <button disabled={busy} onClick={()=>setSelected([])}>取消选择</button>
    </div>}
    {!rows.length?<p className="list-empty">{data.items.length?'没有符合条件的渠道，请重置筛选。':'暂无后台渠道。添加渠道后可先测试，再决定是否启用。'}</p>:
    <div className="table-wrap"><table className={'phone-records '+(dense?'compact':'')} aria-label="渠道列表">
      <thead><tr>{data.canWrite && <th scope="col">选择</th>}
        {visible.filter(c=>!hidden.includes(c)).map(col=><th key={col}>{col}</th>)}<th>操作</th></tr></thead>
      <tbody>{rows.slice((at-1)*size,at*size).map(c=>{
        const version=current(c)!;
        const draft=c.draft && c.active && c.draft.id!==c.active.id;
        const result=version.probes.find(p=>p.binding===0)??version.probes[0];
        const cells={
          ID:<code title={c.id}>{c.id.slice(0,8)}</code>,
          名称:<><strong>{version.name}</strong>{version.tag && <span className="tag">{version.tag}</span>}{draft && <div className="muted">另有草稿 · {c.draft?.name}</div>}</>,
          分组:[...new Set(version.bindings.map(b=>b.group))].map(g=><button className="tag" key={g} onClick={()=>filter({group:g})}>{g}</button>),
          类型:<span className="tag off">{version.type==='official'?'官方 OpenAI':'OpenAI 兼容'}</span>,
          状态:<span className={'tag '+(c.enabled?'ok':'off')}>{state(c)}</span>,
          响应时间:!result?'未测试':result.status==='pending'?'测试中':result.status!=='passed'?'未通过':result.elapsedMs+' ms',
          优先级:version.policy?.priority,权重:version.policy?.weight,
        };
        return <tr key={c.id}>{data.canWrite && <td data-label="选择"><input type="checkbox" aria-label={'选择 '+version.name} checked={picked.includes(c.id)} onChange={()=>toggle(c.id)}/></td>}
          {visible.filter(col=>!hidden.includes(col)).map(col=><td key={col} data-label={col} className={col==='名称'?'record-wide':''}>{cells[col]}</td>)}
          <td data-label="操作" className="record-wide">{data.canWrite && <>
            <button onClick={()=>open(c.id,'test')}>测试</button>
            <button onClick={()=>open(c.id,c.enabled?'disable':'publish')}>{c.enabled?'禁用':'启用'}</button>
            {c.autoDisabledAt&&<button onClick={()=>open(c.id,'disable')}>改为手动停用</button>}
            {c.enabled && draft && <button onClick={()=>open(c.id,'publish')}>切换版本</button>}
            <button onClick={()=>edit(c)}>编辑</button>
            <button onClick={()=>edit(c,true)}>复制</button>
          </>}<button onClick={()=>open(c.id,'detail')}>详情</button></td>
        </tr>;
      })}</tbody></table></div>}
    <div className="tool-row">共 {rows.length} 条
      <select aria-label="每页条数" value={size} onChange={e=>{setPage(1);setSize(Number(e.target.value));}}>
        {[10,20,50,100].map(n=><option key={n} value={n}>每页 {n} 条</option>)}
      </select>
      <ListPager page={at} onPrevious={at>1?()=>setPage(at-1):undefined} onNext={at<last?()=>setPage(at+1):undefined}/>
    </div>
    {data.canWrite && <p className="muted">响应时间取首个绑定最近的测试。优先级与权重对已发布渠道即时生效：同一模型与分组在最高可用优先级内按权重分流，自动切换候选渠道不参与常规分流。</p>}
    {!!data.legacy?.length && <details open><summary>环境路由 · {data.legacy.length}</summary>
      {data.legacy.map(item=><div className="tool-row" key={item.model+':'+item.group}>
        <code>{item.model}</code><span className="tag">{item.group}</span>
        {{managed:'后台已接管',ready:'环境配置 · 费率一致',mismatch:'环境配置 · 模型或费率有差异'}[item.status]}
        <span className="muted">{item.credentialRegistered?'已登记同一密钥引用':'待登记匹配的密钥引用'}</span>
      </div>)}</details>}
  </>;
}
