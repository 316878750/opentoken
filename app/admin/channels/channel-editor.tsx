'use client';

import {useRef,useState,type FormEvent} from 'react';
import {api,ApiError} from '../../console';
import {Drawer} from '../drawer';
import {Advanced} from './channel-advanced';
import type {ChannelData,Draft} from './channel-manager';
import './editor.css';

export type Credential={ref:string;type:string;endpoint:string;available:boolean};
type Route=Draft['bindings'][number];
type Props={data:ChannelData;editing:string;initial:Draft;close:()=>void;refresh:()=>void;saved:(id:string,message:string)=>void};
const path='/api/admin/channels';
const valid=/^[A-Za-z0-9][\w./:@-]{0,127}$/;
const unique=(items:string[])=>[...new Set(items)];
const split=(s:string)=>unique(s.trim().split(/[,，\s]+/).filter(Boolean));
const officialEndpoint='https://api.openai.com/v1';
const send=<T,>(url:string,input:object)=>api<T>(path+url,{method:'POST',body:JSON.stringify(input),signal:AbortSignal.timeout(30000)});

function Tags({title,values,options,placeholder,change}:{title:string;values:string[];options:string[];placeholder:string;change:(v:string[])=>void}){
  const [query,search]=useState('');
  const [show,open]=useState(false);
  const matches=options.filter(id=>id.toLowerCase().includes(query.toLowerCase()));
  function toggle(id:string){
    change(values.includes(id)?values.filter(x=>x!==id):[...values,id]);search('');
  }
  return <div className="tag-picker" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))open(false);}}
    onKeyDown={e=>{if(e.key==='Escape' && show){e.preventDefault();open(false);}}}>
    <div className="tag-input">{values.map(id=><button type="button" key={id} aria-label={'移除'+title+' '+id} onClick={()=>toggle(id)}>{id} ×</button>)}
      <input aria-label={title} role="combobox" aria-expanded={show} aria-controls={title+'-choices'} value={query}
        onFocus={()=>open(true)} onClick={()=>open(true)} onChange={e=>{search(e.target.value);open(true);}}
        placeholder={values.length?'搜索…':placeholder} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();if(matches.length)toggle(matches[0]);}}}/>
      <button type="button" aria-label={'展开'+title} onClick={()=>open(!show)}>⌄</button>
    </div>
    {show && <div role="listbox" aria-multiselectable="true" id={title+'-choices'}>
      {matches.map(id=><button type="button" key={id} role="option" aria-selected={values.includes(id)} onClick={()=>toggle(id)}>{id}{values.includes(id)?' ✓':''}</button>)}
      {!matches.length && <small>暂无匹配项</small>}
    </div>}
  </div>;
}

export function ChannelEditor({data,editing,initial,close,refresh,saved}:Props){
  const options=data.options??[];
  const enabledGroups=data.groups??unique(options.map(o=>o.group));
  const availableGroups=unique([...enabledGroups,...(initial.selection?.groups??[]),...initial.bindings.map(b=>b.group)]);
  const catalog=unique(options.filter(o=>availableGroups.includes(o.group)).map(o=>o.model));
  const [draft,set]=useState(initial);
  const [models,setModels]=useState(initial.selection?.models??unique(initial.bindings.map(b=>b.model)));
  const [groups,setGroups]=useState(initial.selection?.groups??(initial.bindings.length?unique(initial.bindings.map(b=>b.group)):availableGroups.includes('pilot')?['pilot']:availableGroups.slice(0,1)));
  const [pairs,map]=useState<[string,string][]>(Object.entries(initial.selection?.redirects??Object.fromEntries(initial.bindings.filter(b=>
    b.upstreamModel!==options.find(o=>o.model===b.model&&o.group===b.group)?.upstreamModel).map(b=>[b.model+':'+b.group,b.upstreamModel]))));
  const [manual,edit]=useState<string|null>(null);
  const [testField,setField]=useState(initial.testModel?.tokenField);
  const [expected,expect]=useState(initial.testModel?.responseModel??'');
  const [test,testWith]=useState(initial.selection?.defaultModel??initial.testModel?.upstreamModel??'');
  const [custom,write]=useState('');
  const [discovered,receive]=useState<string[]>([]);
  const [params,setParams]=useState(initial.parameters?JSON.stringify(initial.parameters,null,2):'');
  const [headers,setHeaders]=useState(initial.headers?JSON.stringify(initial.headers,null,2):'');
  const [advanced,expand]=useState(false);
  const [more,showMore]=useState(false);
  const [direct,register]=useState(!initial.credentialRef);
  const [added,remember]=useState<Credential>();
  const [type,choose]=useState<'auto'|'compatible'|'official'>('auto');
  const [address,locate]=useState('');
  const [batch,multiple]=useState(false);
  const key=useRef<HTMLInputElement>(null),keys=useRef<HTMLTextAreaElement>(null);
  const operation=useRef('');
  const [busy,wait]=useState(false),[error,fail]=useState(''),[notice,info]=useState('');
  const credentials=added?[added,...(data.credentials??[]).filter(c=>c.ref!==added.ref)]:data.credentials??[];
  const selected=credentials.find(c=>c.ref===draft.credentialRef);
  const baseUrl=address.trim();
  const official=direct?type==='official'||(type==='auto'&&(!baseUrl||/^https:\/\/api\.openai\.com(?:\/v1(?:\/chat\/completions)?)?\/*$/i.test(baseUrl))):selected?.type==='official';
  const org=draft.organization?.trim()||undefined;
  const tokenField=official?'max_completion_tokens':'max_tokens';
  const redirects=new Map(pairs);
  const known=(id:string)=>options.find(o=>o.model===id)??options.find(o=>o.upstreamModel===id);
  const [excluded,exclude]=useState(()=>initial.bindings.length?options.filter(o=>models.includes(o.model)&&groups.includes(o.group)&&
    !initial.bindings.some(b=>b.model===o.model&&b.group===o.group)).map(o=>o.model+':'+o.group):[]);
  const combinations=options.filter(o=>models.includes(o.model)&&groups.includes(o.group));
  function makeBindings(selectedModels:string[],mapping:Map<string,string>) {
    const result:Route[]=[];
    for(const id of selectedModels)for(const group of groups){
      const row=options.find(o=>o.model===id&&o.group===group);
      if(!row||excluded.includes(id+':'+group))continue;
      const previous=draft.bindings.find(b=>b.model===id&&b.group===group);
      result.push({streaming:false,tokenField,...previous,...row,upstreamModel:mapping.get(id+':'+group)??mapping.get(id)??row.upstreamModel});
    }
    return result;
  }
  const bindings=makeBindings(models,redirects);
  const unpriced=models.filter(id=>!bindings.some(b=>b.model===id));
  function add(ids:string[]){
    const normalized=ids.map(id=>known(id)?.model??id);
    if(ids.some(id=>!valid.test(id)) || unique([...models,...normalized]).length>100){fail('请检查模型名称，最多选择 100 个模型。');return;}
    setModels(unique([...models,...normalized]));write('');fail('');
  }
  function parseMap(value:string,allowed=models,allowedGroups=groups):[string,string][]{
    const obj=JSON.parse(value);
    if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error();
    const entries=Object.entries(obj);
    if(entries.some(([k,v])=>!allowed.some(id=>k===id||allowedGroups.some(g=>k===id+':'+g))||typeof v!=='string'||!valid.test(v)))throw Error();
    return entries as [string,string][];
  }
  function apply(){
    try{map(parseMap(manual??'{}'));edit(null);fail('');}
    catch{fail('请使用 JSON 对象，键为已选模型或模型:分组，值为供应商模型 ID。');}
  }
  async function paste(){
    try{
      const c=JSON.parse(await navigator.clipboard.readText());
      if(!c||typeof c.name!=='string'||(c.type!==undefined && ![1,'openai','compatible','official'].includes(c.type)))throw Error();
      const ids=Array.isArray(c.models)?c.models:split(c.models??'');
      if(ids.length>100||ids.some((v:unknown)=>typeof v!=='string'||!valid.test(v)))throw Error();
      const g=split(c.group??'');
      if(g.some(id=>!availableGroups.includes(id)))throw Error();
      const entries=parseMap(typeof c.model_mapping==='string'?c.model_mapping||'{}':JSON.stringify(c.model_mapping??{}),ids,g.length?g:groups);
      const url=c.base_url??'';
      if(typeof url!=='string'||(url && new URL(url).protocol!=='https:'))throw Error();
      set({...draft,name:c.name.slice(0,80),organization:typeof c.openai_organization==='string'?c.openai_organization:undefined,credentialRef:'',bindings:[]});
      exclude([]);setHeaders('');setParams('');expect('');setField(undefined);register(true);multiple(false);choose(c.type==='official'?'official':c.type==='compatible'?'compatible':'auto');locate(url);
      if(key.current)key.current.value='';
      operation.current='';receive([]);setModels(unique(ids));if(g.length)setGroups(g);
      map(entries);edit(null);testWith(typeof c.test_model==='string'?c.test_model:'');
      fail('');info('已导入基础配置和映射，请核对地址并手动输入密钥。');
    }catch{fail('无法导入。请复制 OpenAI 渠道 JSON，确认名称、模型、映射与本地分组。');}
  }
  function reset(){fail('');info('');operation.current='';receive([]);}
  function problem(e:unknown,action:string){
    fail(e instanceof ApiError?action+'：'+e.message+(e.requestId?'（请求编号 '+e.requestId+'）':''):
      action+'未确认，请刷新列表核对后重试。');
  }
  async function credential(secret:string){
    if(!direct)return selected!;
    operation.current ||=crypto.randomUUID();
    const entry=await send<Credential>('/credentials',{type:official?'official':'compatible',operationId:operation.current,apiKey:secret,baseUrl:official?'':baseUrl});
    operation.current='';
    if(!batch){
      if(key.current)key.current.value='';
      remember(entry);register(false);set({...draft,credentialRef:entry.ref});refresh();
    }
    return entry;
  }
  function ready(){
    fail('');info('');
    if(org&&!/^org-[\w-]{1,100}$/.test(org)){fail('请核对组织 ID，应以 org- 开头。');return false;}
    if(direct?!(batch?keys:key).current?.value.trim():!selected?.available){
      fail(direct?'请输入供应商密钥。':'请选择可用的已登记密钥。');return false;
    }
    if(direct&&!official){
      try{
        const url=new URL(baseUrl);
        if(url.protocol!=='https:'||url.username||url.password||url.port||url.search||url.hash||
          url.hostname==='api.openai.com'||/\/(models|responses)\/*$/i.test(url.pathname))throw Error();
      }catch{fail('请填写供应商的公网 HTTPS API 地址，可保留 /v1，不能填写模型列表地址或查询参数。');return false;}
    }
    return true;
  }
  async function fetchModels(){
    if(busy||!ready())return;
    wait(true);
    try{
      receive([]);
      const entry=await credential(key.current?.value.trim()??'');
      const result=await send<{models:string[]}>('/discover',{credentialRef:entry.ref,organization:org});
      receive(result.models);info('已获取 '+result.models.length+' 个上游模型，展开模型选择或点「填入相关模型」。');
    }catch(e){problem(e,'获取模型列表');}finally{wait(false);}
  }
  async function submit(e:FormEvent){
    e.preventDefault();
    if(busy||!ready())return;
    const customIds=split(custom);
    const selectedModels=unique([...models,...customIds.map(id=>known(id)?.model??id)]);
    if(customIds.some(id=>!valid.test(id))||selectedModels.length>100){fail('请核对自定义模型 ID，最多选择 100 个模型。');return;}
    if(!selectedModels.length&&!test.trim()){fail('请选择模型或填写默认测试模型。');return;}
    let mapping:Map<string,string>;
    try{
      const entries=parseMap(manual??JSON.stringify(Object.fromEntries(pairs)),selectedModels);
      if(manual===null&&entries.length!==pairs.length)throw Error();
      mapping=new Map(entries);
    }
    catch{fail('请核对重定向，每个键需对应已选模型或模型:分组，且不可重复。');return;}
    const selectedBindings=makeBindings(selectedModels,mapping);
    if(selectedBindings.length>20){fail('每个渠道最多绑定 20 个已定价组合，请减少模型或分组。');return;}
    let parameters,overrides;
    try{
      parameters=params.trim()?JSON.parse(params):undefined;
      overrides=headers.trim()?JSON.parse(headers):undefined;
      if([parameters,overrides].some(v=>v!==undefined&&(!v||typeof v!=='object'||Array.isArray(v))))throw Error();
      if(Object.keys(parameters??{}).some(k=>!['temperature','top_p','presence_penalty','frequency_penalty','seed'].includes(k))||
        Object.keys(overrides??{}).some(k=>!['OpenAI-Project','X-Title'].includes(k)))throw Error();
    }catch{fail('请核对高级设置中的 JSON 格式和支持的字段。');return;}
    const model=test.trim()||selectedModels[0];
    const route=selectedBindings.find(b=>b.model===model||b.upstreamModel===model);
    const upstreamModel=route?.upstreamModel??mapping.get(model)??model;
    if(!valid.test(model)||!valid.test(upstreamModel)||(!route&&expected.trim()&&!valid.test(expected.trim()))){fail('请核对默认测试模型和预期返回模型 ID。');return;}
    const testModel=route?undefined:{upstreamModel,tokenField:testField??tokenField,streaming:initial.testModel?.streaming??false,
      responseModel:expected.trim()||undefined};
    const secrets=batch?(keys.current?.value??'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean):[key.current?.value.trim()??''];
    if(direct&&secrets.some(secret=>!/^[\x21-\x7e]{1,4096}$/.test(secret))){fail('请只填写密钥本身，去掉 Bearer、空格和换行。');return;}
    if(secrets.length>10||unique(secrets).length!==secrets.length){fail('每次最多 10 个不同的密钥。');return;}
    wait(true);
    let done=0,last='',action='登记供应商密钥';
    try{
      for(const secret of secrets){
        action='登记供应商密钥';
        const entry=await credential(secret);
        action='保存渠道草稿';
        const input:Draft={...draft,organization:org,parameters,headers:overrides,autoDisable:draft.autoDisable??true,
          name:batch?draft.name.trim().slice(0,75)+' '+(done+1):draft.name.trim(),credentialRef:entry.ref,bindings:selectedBindings,testModel,
          selection:{models:selectedModels,groups,defaultModel:test.trim()||undefined,redirects:Object.fromEntries(mapping)}};
        const result=await send<{id:string}>(editing?'/'+editing+'/versions':'',input);
        last=result.id;done++;
        if(batch&&keys.current)keys.current.value=secrets.slice(done).join('\n');
      }
      saved(last,'已保存 '+done+' 个渠道草稿。测试通过后可手动启用已定价的绑定。');
    }catch(e){problem(e,action);if(batch){info('已完成 '+done+' 个，已停止。请核对列表后再提交剩余密钥。');refresh();}}
    finally{wait(false);}
  }
  const choices=unique([...discovered.map(id=>known(id)?.model??id),...catalog]);
  const template=()=>Object.fromEntries(models.map(id=>[id,known(id)?.upstreamModel??id]));
  return <Drawer title={editing?'编辑渠道':'创建新的渠道'} badge={editing?'编辑':'新建'} busy={busy} onClose={close}
    tools={<button className="paste-config" type="button" disabled={busy} onClick={paste}>从剪贴板粘贴配置</button>}>
    <form className={'channel-create'+(advanced?' wide':'')} onSubmit={submit}>
      <div className="channel-columns">
      <fieldset className="channel-core" disabled={busy}>
        <div className="core-heading">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
            <rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M6 7.5h3M6 16.5h3"/></svg>
          <div><h2>核心配置</h2><small>创建渠道所需的基本信息</small></div>
        </div>
        <label><b>类型</b><select aria-label="供应商类型" disabled={!direct} value={direct?type:selected?.type??'compatible'} onChange={e=>{reset();choose(e.target.value as typeof type);}}>
          <option value="auto">OpenAI</option><option value="compatible">OpenAI 兼容接口</option><option value="official">OpenAI 官方</option></select></label>
        <label><b>名称</b><input aria-label="名称" required placeholder="请为渠道命名" maxLength={80} value={draft.name} onChange={e=>set({...draft,name:e.target.value})}/></label>
        <div>
          <div className="line"><b>密钥</b>
            {direct&&!editing&&<label><input type="checkbox" checked={batch} onChange={e=>{reset();multiple(e.target.checked);}}/>批量创建</label>}
            <button type="button" className="link" onClick={()=>{reset();multiple(false);register(!direct);}}>{direct?'选择已有密钥':'登记新地址和 Key'}</button></div>
          {direct?(batch?<textarea ref={keys} aria-label="批量密钥" rows={4} autoComplete="off" spellCheck={false} onChange={reset}
            placeholder="每行一个密钥，分别创建草稿，最多 10 个"/>:
            <input ref={key} aria-label="供应商 Key" type="password" autoComplete="new-password" maxLength={4096} spellCheck={false} onChange={reset}
              placeholder="请输入渠道对应的鉴权密钥"/>):
            <select aria-label="已登记密钥" value={draft.credentialRef} onChange={e=>{reset();set({...draft,credentialRef:e.target.value});}}>
              <option value="">请选择</option>{credentials.map(c=><option key={c.ref} value={c.ref} disabled={!c.available}>{new URL(c.endpoint).host} · {c.ref}</option>)}
            </select>}
          <small>{direct?'获取模型或提交时加密登记，关闭草稿仍保留引用。':'已登记密钥仅显示引用。'}</small>
        </div>
        <label>组织<input value={draft.organization??''} onChange={e=>{receive([]);set({...draft,organization:e.target.value});}} placeholder="请输入组织 org-xxx"/>
          <small>可选，留空使用默认组织。</small></label>
        <label>API 地址<input aria-label="供应商 API 地址" type="url" disabled={!direct||type==='official'} value={!direct?selected?.endpoint??'':type==='official'?officialEndpoint:address}
          onChange={e=>{reset();locate(e.target.value);}} placeholder="https://api.example.com"/>
          <small>{direct?'OpenAI 可留空使用官方地址。兼容接口请填公网 HTTPS 地址，根地址会自动补 /v1。':'实际请求地址'}</small></label>
        <div><b>模型</b>
          <Tags title="模型" values={models} options={choices} placeholder="请选择该渠道所支持的模型" change={setModels}/>
          <div className="line">
            <button type="button" className="link" onClick={()=>add(discovered.length?discovered:catalog)}>填入相关模型</button>
            <button type="button" className="link" disabled={batch} onClick={fetchModels}>获取模型列表</button>
            <button type="button" className="link" aria-expanded={more} onClick={()=>showMore(!more)}>更多 ⌄</button>
          </div>
          {more&&<div className="line"><button type="button" onClick={()=>{setModels([]);map([]);edit(null);}}>清空模型</button>
            <button type="button" onClick={()=>add(discovered.filter(id=>known(id)))}>填入上游同名模型</button>
            <button type="button" onClick={refresh}>刷新可绑定项</button>
            <a href="/admin/models" target="_blank" rel="noreferrer">管理模型与费率 ↗</a></div>}
          {notice&&<p role="status">{notice}</p>}
        </div>
        <div>自定义模型名称<div className="line"><input aria-label="自定义模型名称" placeholder="输入自定义模型名称" value={custom} onChange={e=>write(e.target.value)}
          onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();add(split(custom));}}}/>
          <button type="button" onClick={()=>add(split(custom))}>填入</button></div></div>
        <div>分组<Tags title="分组" values={groups} options={availableGroups} placeholder="请选择分组" change={setGroups}/>
          <small>{bindings.length} 个已定价组合可绑定{unpriced.length?'，仅测试 · '+unpriced.join('、'):''}</small>
          {!!combinations.length&&<details><summary>查看实际绑定</summary>{combinations.map(b=>{
            const id=b.model+':'+b.group;
            const route=bindings.find(r=>r.model===b.model&&r.group===b.group);
            return <label key={id}><input type="checkbox" checked={!!route} onChange={()=>exclude(route?[...excluded,id]:excluded.filter(x=>x!==id))}/>
              {b.model} · {b.group} → {route?.upstreamModel??b.upstreamModel}</label>;
          })}</details>}
        </div>
        <div><div className="line">模型重定向
          <button type="button" aria-pressed={manual===null} onClick={()=>{if(manual!==null)apply();}}>可视化</button>
          <button type="button" aria-pressed={manual!==null} onClick={()=>edit(JSON.stringify(Object.fromEntries(pairs),null,2))}>手动编辑</button>
          <button type="button" className="link" onClick={()=>manual!==null?edit(JSON.stringify(template(),null,2)):map(Object.entries(template()))}>填入模板</button>
        </div>
        {manual===null?<div className="map-box">
          {!pairs.length&&<small>暂无数据，点击下方按钮添加键值对</small>}
          {pairs.map(([from,to],i)=><div key={i} className="line">
            <input aria-label="请求模型名称" list="selected-models" value={from} placeholder="请求模型" onChange={e=>map(pairs.map((p,j)=>i===j?[e.target.value,to]:p))}/>→
            <input aria-label="供应商模型 ID" list="provider-models" value={to} placeholder="替换模型" onChange={e=>map(pairs.map((p,j)=>i===j?[from,e.target.value]:p))}/>
            <button type="button" aria-label="删除键值对" onClick={()=>map(pairs.filter((_,j)=>i!==j))}>×</button>
          </div>)}
          <button type="button" className="link" onClick={()=>map([...pairs,[models.find(m=>!redirects.has(m))??'','']])}>＋ 添加键值对</button>
        </div>:<>
          <textarea aria-label="模型重定向 JSON" rows={6} value={manual} spellCheck={false} onChange={e=>edit(e.target.value)}/>
          <button type="button" onClick={apply}>应用到草稿</button><button type="button" onClick={()=>{edit(null);fail('');}}>取消编辑</button>
        </>}
        <small>键为请求中的模型名称，值为要替换的模型名称。可用「模型:分组」单独指定。</small></div>
        <label><input type="checkbox" role="switch" checked={draft.autoDisable??true} onChange={e=>set({...draft,autoDisable:e.target.checked,autoRecover:e.target.checked?draft.autoRecover:false})}/>是否自动禁用</label>
        <small>当前版本的请求或绑定测试收到鉴权拒绝时禁用渠道。其他异常沿用故障切换冷却。</small>
        <label><input type="checkbox" role="switch" disabled={draft.autoDisable===false} checked={draft.autoRecover??false}
          onChange={e=>set({...draft,autoRecover:e.target.checked})}/>巡检通过后自动恢复</label>
        <small>仅恢复自动禁用的版本。当前费率的全部绑定均须在禁用后通过测试。手动停用后由管理员重新启用。</small>
        <label>上游超时（秒）<input type="number" min={1} max={25} step={1} placeholder="默认 25"
          value={draft.timeoutSeconds??''} onChange={e=>set({...draft,timeoutSeconds:e.target.value===''?undefined:e.target.valueAsNumber})}/></label>
        <small>适用于每次绑定测试及流式或非流式调用，从发送请求到响应结束。</small>
        <label>默认测试模型<input list="provider-models" value={test} placeholder="不填则为模型列表第一个" onChange={e=>{testWith(e.target.value);expect('');}}/></label>
        <datalist id="selected-models">{models.map(m=><option key={m}>{m}</option>)}</datalist>
        <datalist id="provider-models">{unique([...discovered,...models]).map(m=><option key={m}>{m}</option>)}</datalist>
        <button type="button" aria-expanded={advanced} onClick={()=>expand(!advanced)}>高级设置 {advanced?'‹':'›'}</button>
      </fieldset>
      {advanced&&<fieldset disabled={busy} className="channel-advanced"><Advanced data={data} draft={{...draft,bindings}} editing={editing} setDraft={set}/>
        {!bindings.some(b=>b.model===(test.trim()||models[0])||b.upstreamModel===(test.trim()||models[0]))&&<fieldset>
          <legend>独立测试模型</legend>
          <label>预期返回模型 ID<input placeholder="留空使用请求模型" value={expected} onChange={e=>expect(e.target.value)}/></label>
          <label>测试输出上限字段<select value={testField??tokenField} onChange={e=>setField(e.target.value==='max_tokens'?'max_tokens':'max_completion_tokens')}>
            <option>max_tokens</option><option>max_completion_tokens</option></select></label>
        </fieldset>}
        <h3>参数覆盖</h3>
        <label>请求参数 JSON<textarea rows={4} spellCheck={false} value={params} placeholder={'{"temperature": 0.7}'} onChange={e=>setParams(e.target.value)}/></label>
        <small>支持 temperature、top_p、presence_penalty、frequency_penalty 和 seed。模型、输出上限和流式计量由网关控制。</small>
        <h3>请求头覆盖</h3>
        <label>请求头 JSON<textarea rows={3} spellCheck={false} value={headers} placeholder={'{"OpenAI-Project": "proj_example"}'} onChange={e=>setHeaders(e.target.value)}/></label>
        <small>仅支持 OpenAI-Project 和 X-Title。请勿填写密钥。以上覆盖用于连接测试和生效后的调用。</small>
      </fieldset>}
      </div>
      <footer>{error&&<p className="error" role="alert">{error}</p>}
        <small>仅保存草稿，不会立即启用</small>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={busy}>{busy?'处理中…':'提交'}</button>
      </footer>
    </form>
  </Drawer>;
}
