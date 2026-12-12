'use client';

import {Drawer} from '../drawer';
import {ChannelList} from './channel-list';
import { useEffect,useRef,useState, type FormEvent } from 'react';
import {CredentialEditor,type Credential} from './credential-editor';
import { api, ApiError, useData } from '../../console';
import { ActionFeedback } from '../list-controls';

const endpoint = '/api/admin/channels';
const statusLabels:Record<string,string> = {pending:'测试中',passed:'通过',auth_failed:'鉴权失败',model_unavailable:'模型不可用',
  timeout:'超时',upstream_unavailable:'上游不可用',unverified:'结果待确认'};
type Pair = {model:string;group:string};
type TestModel = {upstreamModel:string;responseModel?:string;streaming:boolean;tokenField:'max_tokens'|'max_completion_tokens'};
type Binding = Pair & TestModel;
type Policy = {priority:number;weight:number;automaticFailover:boolean;standbyChannelId?:string;failoverThreshold?:number;
  failoverCooldownSeconds?:number;autoPublishModels:string[];autoPublishGroup?:string;discoveryIntervalMinutes?:number};
type Draft = {name:string;credentialRef:string;notes?:string;bindings:Binding[];policy:Policy;testModel?:TestModel};
type Version = {id:string;name:string;type:string;bindings:(Pair & Partial<TestModel>)[];probes:{binding:number;status:string;elapsedMs:number|null}[];
  publishedAt:string|null;endpoint?:string|null;credentialAvailable?:boolean;credentialRef?:string;policy?:Policy;testModel?:TestModel};
export type Channel = {id:string;enabled:boolean;active:Version|null;draft:Version|null;history:Version[]};
export type ChannelData = {items:Channel[];canWrite:boolean;options?:(Pair & {upstreamModel:string})[];credentials?:Credential[];
  legacy?:(Pair & {status:'managed'|'ready'|'mismatch';credentialRegistered:boolean})[]};

function emptyBinding():Binding { return {model:'',group:'',upstreamModel:'',streaming:false,tokenField:'max_tokens'}; }
function emptyDraft():Draft {
  return {name:'',credentialRef:'',bindings:[],policy:{priority:0,weight:100,automaticFailover:false,autoPublishModels:[]}};
}
const tested = (version:Version,index:number)=>version.probes.find(probe=>probe.binding===index);

export function ChannelManager({timeZone}:{timeZone:string}) {
  const channels = useData<ChannelData>(endpoint);
  const data = channels.error ? undefined : channels.data;
  const [section,setSection]=useState('detail');
  const [match,setMatch]=useState('');
  const [mapping,setMapping]=useState<string|null>(null);
  const [mappingError,setMappingError]=useState('');
  const [batch,setBatch]=useState<Version|null>(null);
  const [progress,setProgress]=useState('');
  const stop=useRef(false);
  useEffect(()=>{
    const cancel=()=>{stop.current=true;};
    window.addEventListener('pagehide',cancel);
    return ()=>{cancel();window.removeEventListener('pagehide',cancel);};
  },[]);
  const [checking,setChecking]=useState<{version:string;index:number;streaming:boolean;model?:string;endpoint?:string|null}|null>(null);
  const [selectedId,setSelected] = useState('');
  const [editing,setEditing] = useState<string|null>(null);
  const register=useRef<(()=>Promise<Credential|undefined>)|null>(null);
  const [registering,setRegistering]=useState(false);
  const [added,setAdded]=useState<Credential|null>(null);
  const [discovery,setDiscovery]=useState<{ref:string;models:string[]}|null>(null);
  const [draft,setDraft] = useState<Draft>(emptyDraft);
  const [reason,setReason] = useState('');
  const [rollbackId,setRollbackId] = useState('');
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const selected = data?.items.find(item=>item.id===selectedId);
  const credentials=data?.credentials??[];
  const availableCredentials=added && !credentials.some(c=>c.ref===added.ref)?[added,...credentials]:credentials;
  const chosenCredential = availableCredentials.find(item=>item.ref===draft.credentialRef);
  const currentDraft = selected?.draft;
  const otherPublished = selected?.active?.id!==currentDraft?.id ? selected?.active : null;
  const rollbackVersion = selected?.history.find(version=>version.id===rollbackId);
  function view(id:string,mode:string){
    setMapping(null);setBatch(null);setProgress('');
    setSelected(id);setSection(mode);setEditing(null);setChecking(null);
    setReason('');setRollbackId('');setNotice('');setError('');
  }
  function close(){view('','detail');}
  function askProbe(v:Version,index:number){
    const candidate=index===-1?v.testModel:v.bindings[index];
    setChecking({version:v.id,index,streaming:!!candidate?.streaming,model:candidate?.upstreamModel,endpoint:v.endpoint});
    setNotice('');setError('');
  }
  function selectCredential(ref:string) {
    setDiscovery(null);setError('');setNotice('');
    setDraft(old=>({...old,credentialRef:ref}));
  }
  async function readModels(ref=draft.credentialRef){
    const result=await post<{models:string[]}>('/discover',{credentialRef:ref});
    if(result){setDiscovery({ref,models:result.models});setNotice('已读取 '+result.models.length+' 个上游模型。');}
  }

  function openDraft(channel?:Channel,copy=false) {
    const previous = channel?.draft as (Version & Draft)|null|undefined;
    view(copy?'':channel?.id??'','detail');
    setEditing(copy?'':channel?.id??'');
    setRegistering(!channel);setMatch('');setDiscovery(null);setReason('');setRollbackId('');
    setDraft(previous ? {name:copy?previous.name.slice(0,75)+' 副本':previous.name,credentialRef:previous.credentialRef,bindings:previous.bindings,
      policy:previous.policy,notes:previous.notes,testModel:previous.testModel} : {...emptyDraft(),
        credentialRef:availableCredentials.filter(c=>c.available).length===1?availableCredentials.find(c=>c.available)!.ref:''});
    setError(''); setNotice('');
  }

  function applyMapping(){
    try {
      const entries:unknown=JSON.parse(mapping??'');
      if(!entries || Array.isArray(entries) || typeof entries!=='object')throw new Error();
      const changes=Object.entries(entries);
      if(!changes.length || changes.some(([name,value])=>typeof value!=='string' || !/^[A-Za-z0-9][\w./:@-]{0,127}$/.test(value) ||
        !draft.bindings.some(b=>name===b.model || name===b.model+':'+b.group)))throw new Error();
      const byName=new Map(changes);
      setDraft({...draft,bindings:draft.bindings.map(b=>({...b,
        upstreamModel:byName.get(b.model+':'+b.group)??byName.get(b.model)??b.upstreamModel}))});
      setMapping(null);
    } catch {
      setMappingError('请使用 JSON 对象，只为已绑定的模型或模型:分组填写有效的上游 ID。');
    }
  }

  function updateBinding(index:number,patch:Partial<Binding>) {
    setDraft(old=>({...old,bindings:old.bindings.map((value,position)=>position===index?{...value,...patch}:value)}));
  }

  async function post<T>(path:string,input:object):Promise<T|undefined> {
    setBusy(true); setError(''); setNotice('');
    try { return await api<T>(endpoint+path,{method:'POST',body:JSON.stringify(input),signal:AbortSignal.timeout(65000)}); }
    catch (failure) { setError(failure instanceof ApiError ? failure.message : '操作结果暂未确认，请刷新核对。'); }
    finally { setBusy(false); channels.refresh(); }
  }

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(busy)return;
    if(!draft.bindings.length && !draft.testModel){setError('请填写独立测试模型 ID，或添加至少一条模型与分组绑定。');return;}
    if(new Set(draft.bindings.map(b=>b.model+':'+b.group)).size!==draft.bindings.length){
      setError('同一模型和分组只能绑定一次。');return;
    }
    const ref=registering?(await register.current?.())?.ref:draft.credentialRef;
    if(!ref)return;
    const input = {...draft,credentialRef:ref,policy:{...draft.policy},bindings:draft.bindings.map(row=>({...row,
      responseModel:row.responseModel?.trim()||undefined}))};
    const result = await post<{id:string}>(editing ? '/'+editing+'/versions' : '',input);
    if (result) { view(result.id,'test'); setNotice('渠道草稿已保存。请测试绑定，全部通过后填写变更原因并启用。'); }
  }

  async function probe(versionId:string,binding:number) {
    setChecking(null);
    const result = await post<{status:string;elapsedMs:number}>('/'+selectedId+'/test',{versionId,binding});
    if (result) {
      const report = `连接测试${statusLabels[result.status]} · ${result.elapsedMs} ms`;
      if (result.status==='passed') setNotice(report);
      else setError(report);
    }
  }

  async function probeAll(version:Version) {
    setBatch(null);stop.current=false;setBusy(true);setNotice('');setError('');
    let passed=0;
    try {
      for(const [binding,item] of version.bindings.entries()){
        if(stop.current)break;
        setProgress('测试 '+(binding+1)+' / '+version.bindings.length+' · '+item.model+' · '+item.group);
        const result=await api<{status:string}>(endpoint+'/'+selectedId+'/test',{method:'POST',
          body:JSON.stringify({versionId:version.id,binding}),signal:AbortSignal.timeout(65000)});
        if(result.status!=='passed'){
          setError(item.model+' · '+item.group+' '+(statusLabels[result.status]??'未通过')+'，已停止。');return;
        }
        passed++;
      }
      setNotice((stop.current?'已停止':'测试完成')+'，通过 '+passed+' / '+version.bindings.length+'。');
    }catch(e){setError(e instanceof ApiError?e.message:'结果待确认，已停止。请刷新核对后再操作。');}
    finally{setProgress('');setBusy(false);channels.refresh();}
  }

  async function change(action:'enable'|'disable'|'rollback',versionId?:string) {
    if (reason.trim().length<3) { setError('请填写至少三个字的变更原因。'); return; }
    const result = await post<{enabled:boolean}>('/'+selectedId+'/'+action,{versionId,reason:reason.trim()});
    if (result) { setReason(''); setRollbackId(''); if(action==='disable')setSection('detail'); setNotice({enable:'渠道已启用。',disable:'渠道已停用。',rollback:'渠道已回退。'}[action]); }
  }

  const policy = draft.policy;
  const defaults:TestModel={upstreamModel:'',streaming:false,tokenField:chosenCredential?.type==='official'?'max_completion_tokens':'max_tokens'};
  const choices=(data?.options??[]).filter(p=>[p.model,p.group,p.upstreamModel].join(' ').toLowerCase().includes(match.trim().toLowerCase()));
  function addPairs(pairs:typeof choices) {
    const fresh=pairs.filter(p=>!draft.bindings.some(b=>b.model===p.model && b.group===p.group));
    if(draft.bindings.length+fresh.length>20){setError('一个渠道最多绑定 20 个组合，请缩小筛选范围。');return;}
    setError('');
    setDraft({...draft,bindings:[...draft.bindings,...fresh.map(p=>({...defaults,...p,upstreamModel:p.upstreamModel||p.model}))]});
  }
  const conflict=(pair:Pair)=>data?.items.find(c=>c.enabled && c.id!==selectedId && c.active?.bindings.some(b=>pair.model===b.model && pair.group===b.group));
  const submitReady=currentDraft?.credentialAvailable && currentDraft.bindings.length>0 &&
    !currentDraft.bindings.some(conflict) && currentDraft.bindings.every((_,index)=>tested(currentDraft,index)?.status==='passed');
  const affected=(version:Version)=>version.bindings.map(b=>{
    const same=(p:Pair)=>p.model===b.model && p.group===b.group;
    const other=conflict(b);
    const legacy=data?.legacy?.find(same);
    return <li key={b.model+':'+b.group}>{b.model} · {b.group} → {b.upstreamModel} · {b.streaming?'支持流式':'仅非流式'}
      {other && <p className="error">已由 {other.active?.name} 提供服务，无法直接接管。</p>}
      {legacy && legacy.status!=='managed' && <p className="tip">启用会接管环境路由，停用后不会自动恢复原配置。{!b.streaming && '现有流式调用可能中断。'}</p>}
    </li>;
  });
  return <>
    <section className="panel">
      <h1>渠道管理</h1>
      {data && <ChannelList data={data} open={view} edit={openDraft} busy={busy} refresh={channels.refresh}/>}
      {channels.error && <p className="error" role="alert">{channels.error}</p>}
      {!data && !channels.error && <p role="status">正在读取渠道…</p>}
    </section>
    {editing!==null && data?.canWrite && <Drawer title={editing?'编辑渠道':'创建新的渠道'} busy={busy} onClose={close}>
    <form className="panel" onSubmit={save}>
      <h2>核心配置</h2>
      <label>名称<input required placeholder="请为渠道命名" maxLength={80} value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
      {!registering && <div className="filters">
        <label>已登记密钥<select required disabled={busy || registering} value={draft.credentialRef} onChange={e=>selectCredential(e.target.value)}>
          <option value="">请选择</option>{availableCredentials.map(item=><option key={item.ref} disabled={!item.available} value={item.ref}>
            {item.ref} · {item.type==='official'?'官方 OpenAI':'OpenAI 兼容'} · {new URL(item.endpoint).host}{!item.available?'（缺少 Key）':''}</option>)}</select></label>
        {!registering && <button type="button" disabled={busy} onClick={()=>setRegistering(true)}>登记新地址和 Key</button>}
      </div>}
      {registering && <CredentialEditor ref={register} disabled={busy} onBusy={setBusy} onCancel={()=>setRegistering(false)}
        onRegistered={(entry,discover)=>{
          setAdded(entry);selectCredential(entry.ref);setRegistering(false);channels.refresh();
          if(discover)return readModels(entry.ref);
        }}/>}
      {!registering && chosenCredential && <p className="muted">请求地址 {chosenCredential.endpoint}</p>}
      <h3>模型与分组</h3>
      {!registering && <button type="button" disabled={busy || !chosenCredential?.available} onClick={()=>void readModels()}>获取模型列表</button>}
      {notice && <p className="feedback-result">{notice}</p>}
      {discovery && discovery.ref===draft.credentialRef && <div className="tool-row">
        <button type="button" onClick={()=>addPairs(choices.filter(p=>discovery.models.includes(p.upstreamModel)))}
          disabled={!choices.some(p=>discovery.models.includes(p.upstreamModel))}>填入上游同名模型</button>
        <span className="muted">仅匹配当前筛选范围内已定价的上游 ID，保存前可移除多余分组。</span>
      </div>}
      {discovery?.ref===draft.credentialRef && discovery && <label>上游模型列表<select value={draft.testModel?.upstreamModel??''} onChange={e=>setDraft({...draft,
        testModel:e.target.value?{upstreamModel:e.target.value,streaming:false,tokenField:chosenCredential?.type==='official'?'max_completion_tokens':'max_tokens'}:undefined})}>
        <option value="">选择测试模型（也可手填）</option>{discovery.models.map(id=><option key={id}>{id}</option>)}</select></label>}
      <datalist id="upstream-models">{discovery?.ref===draft.credentialRef && discovery.models.map(id=><option key={id} value={id}/>)}</datalist>
      <label>默认测试模型（可手填）<input list="upstream-models" value={draft.testModel?.upstreamModel??''} onChange={e=>setDraft({...draft,
        testModel:e.target.value?{upstreamModel:e.target.value,streaming:false,
          tokenField:chosenCredential?.type==='official'?'max_completion_tokens':'max_tokens'}:undefined})}/></label>
      <p className="muted">勾选已定价的模型和分组可批量填入。若上游 ID 与对外名称不同，可在下方重定向。仅填写测试模型可保存待定价的草稿。</p>
      <div className="filters"><label>筛选可绑定项<input type="search" placeholder="模型或分组" value={match} onChange={e=>setMatch(e.target.value)}/></label>
        <button type="button" disabled={!choices.length} onClick={()=>addPairs(choices)}>填入所选范围</button>
        <button type="button" disabled={busy} onClick={channels.refresh}>刷新可绑定项</button>
      </div>
      <div className="model-picker">{choices.map(p=><label key={p.model+':'+p.group}><input type="checkbox"
        checked={draft.bindings.some(b=>b.model===p.model && b.group===p.group)}
        onChange={e=>e.target.checked?addPairs([p]):setDraft({...draft,bindings:draft.bindings.filter(b=>b.model!==p.model || b.group!==p.group)})}/>
        {p.model} · {p.group}</label>)}
        {!choices.length && <span>没有匹配组合。</span>}
      </div>
      <a href="/admin/models" target="_blank" rel="noreferrer">管理模型、分组与费率 ↗</a>
      <h3>模型重定向 · {draft.bindings.length} / 20</h3>
      {!!draft.bindings.length && <button type="button" disabled={busy || draft.bindings.some(b=>!b.model)} onClick={()=>{
        setMappingError('');
        setMapping(JSON.stringify(Object.fromEntries(draft.bindings.map(b=>[b.model+':'+b.group,b.upstreamModel])),null,2));
      }}>手动编辑映射</button>}
      {draft.bindings.map((row,index)=><fieldset key={index}><legend>绑定 {index+1}</legend><div className="filters">
        <label>对外模型与分组<select required value={row.model?row.model+':'+row.group:''} onChange={event=>{
          const [model,group] = event.target.value.split(':');
          const pair=data.options?.find(p=>p.model===model && p.group===group);
          updateBinding(index,{model,group,upstreamModel:row.upstreamModel || draft.testModel?.upstreamModel || pair?.upstreamModel || model});
        }}><option value="">请选择</option>{data.options?.map(pair=><option key={pair.model+':'+pair.group} value={pair.model+':'+pair.group}>{pair.model} · {pair.group}</option>)}</select></label>
        <label>供应商模型 ID<input required list="upstream-models" value={row.upstreamModel} onChange={e=>updateBinding(index,{upstreamModel:e.target.value})}/></label>
        <label>返回模型 ID（可选）<input value={row.responseModel??''} onChange={e=>updateBinding(index,{responseModel:e.target.value})}/></label>
        <label>输出上限字段<select value={row.tokenField} onChange={e=>updateBinding(index,{tokenField:e.target.value==='max_tokens'?'max_tokens':'max_completion_tokens'})}>
          <option value="max_tokens">max_tokens</option><option value="max_completion_tokens">max_completion_tokens</option></select></label>
        <label><input type="checkbox" checked={row.streaming} onChange={e=>updateBinding(index,{streaming:e.target.checked})}/> 支持流式</label>
        <button type="button" onClick={()=>setDraft({...draft,bindings:draft.bindings.filter((_,i)=>i!==index)})}>移除绑定</button>
      </div></fieldset>)}
      <button type="button" disabled={draft.bindings.length>=20} onClick={()=>setDraft({...draft,bindings:[...draft.bindings,{
        ...emptyBinding(),tokenField:chosenCredential?.type==='official'?'max_completion_tokens':'max_tokens'}]})}>添加绑定</button>
      <details><summary>高级设置 · 优先级、权重与自动策略</summary>
        <label>备注<input maxLength={300} value={draft.notes??''} onChange={e=>setDraft({...draft,notes:e.target.value})}/></label>
        <p>可提前配置策略。当前运行模式为单路由。</p>
        <div className="filters"><label>优先级<input type="number" min={0} max={1000} value={policy.priority}
          onChange={e=>setDraft({...draft,policy:{...policy,priority:Number(e.target.value)}})}/></label>
          <label>流量权重<input type="number" min={1} max={100} value={policy.weight}
          onChange={e=>setDraft({...draft,policy:{...policy,weight:Number(e.target.value)}})}/></label>
          <label><input type="checkbox" checked={policy.automaticFailover} onChange={e=>setDraft({...draft,policy:{...policy,automaticFailover:e.target.checked}})}/> 自动切换策略</label>
          <label>候选渠道<select value={policy.standbyChannelId??''} onChange={e=>setDraft({...draft,policy:{...policy,standbyChannelId:e.target.value||undefined}})}>
            <option value="">未配置</option>{data.items.filter(item=>item.id!==editing).map(item=><option key={item.id} value={item.id}>{(item.active??item.draft)?.name}</option>)}</select></label>
          {policy.automaticFailover && <><label>连续失败次数<input type="number" min={1} max={20} value={policy.failoverThreshold??3}
            onChange={e=>setDraft({...draft,policy:{...policy,failoverThreshold:Number(e.target.value)}})}/></label>
            <label>切换冷却时间（秒）<input type="number" min={10} max={3600} value={policy.failoverCooldownSeconds??60}
              onChange={e=>setDraft({...draft,policy:{...policy,failoverCooldownSeconds:Number(e.target.value)}})}/></label></>}
          <label>自动上线分组<select value={policy.autoPublishGroup??''} onChange={e=>setDraft({...draft,
            policy:{...policy,autoPublishGroup:e.target.value||undefined,autoPublishModels:[]}})}>
            <option value="">未配置</option>{[...new Set(draft.bindings.map(row=>row.group).filter(Boolean))].map(group=><option key={group} value={group}>{group}</option>)}</select></label>
          {policy.autoPublishGroup && <label>目录检查间隔（分钟）<input type="number" min={5} max={1440} value={policy.discoveryIntervalMinutes??60}
            onChange={e=>setDraft({...draft,policy:{...policy,discoveryIntervalMinutes:Number(e.target.value)}})}/></label>}
        </div>
        {[...new Set(draft.bindings.filter(row=>row.group===policy.autoPublishGroup).map(row=>row.upstreamModel).filter(Boolean))].map(model=>
          <label key={model}><input type="checkbox" checked={policy.autoPublishModels.includes(model)} onChange={e=>setDraft({...draft,
            policy:{...policy,autoPublishModels:e.target.checked?[...policy.autoPublishModels,model]:policy.autoPublishModels.filter(item=>item!==model)}})}/>{model}</label>)}
      </details>
      <div className="actions"><ActionFeedback busy={busy} error={error}/><button className="primary" disabled={busy || (!registering && !chosenCredential?.available)}>{registering?'登记并保存草稿':'保存草稿'}</button>
        <button type="button" disabled={busy} onClick={close}>取消</button></div>
    </form>
    {mapping!==null && <Drawer title="手动编辑映射" onClose={()=>setMapping(null)}>
      <section className="panel">
        <p>键填写对外模型名称，或用「模型:分组」指定单个组合。分组映射优先。未列出的组合保持原样。</p>
        <label>模型重定向 JSON<textarea rows={10} value={mapping} maxLength={8000} spellCheck={false}
          onChange={e=>{setMapping(e.target.value);setMappingError('');}}/></label>
        {mappingError && <p className="error" role="alert">{mappingError}</p>}
        <div className="actions"><button className="primary" onClick={applyMapping}>应用到草稿</button>
          <button onClick={()=>setMapping(null)}>取消</button></div>
      </section>
    </Drawer>}
    </Drawer>}

    {selected && currentDraft && editing===null && <Drawer title={section==='disable'?'禁用渠道':section==='test'?'测试渠道':section==='publish'?'变更渠道状态':'渠道详情'} busy={busy} onClose={close}>
    <section className="panel">
      <h2>{section==='disable'?selected.active?.name:currentDraft.name}</h2>
      <div className="admin-tabs">
        <button aria-pressed={section==='detail'} onClick={()=>setSection('detail')}>详情</button>
        {data?.canWrite && <><button aria-pressed={section==='test'} onClick={()=>setSection('test')}>连接测试</button>
        <button aria-pressed={section==='publish'} onClick={()=>setSection('publish')}>启停与回退</button></>}
      </div>
      {progress?<div className="tool-row"><span role="status">{progress}</span>
        <button onClick={()=>{stop.current=true;setProgress('当前请求完成后停止。');}}>停止测试</button></div>
        :<ActionFeedback busy={busy} message={notice} error={error}/>}
      {section==='detail' && <>
      <p>当前生效版本 {selected.enabled ? selected.active?.id : '无'}</p>
      <p>草稿版本 {currentDraft.id}{currentDraft.endpoint && <> · {currentDraft.endpoint}</>}</p>
      {data?.canWrite && <button onClick={()=>openDraft(selected)}>编辑或轮换密钥</button>}
      </>}
      {section==='disable' && selected.enabled && selected.active && data?.canWrite && <>
        <p className="tip">以下绑定将停止接收新请求，原环境配置不会自动恢复。已受理的调用仍会结算。</p>
        <ul>{affected(selected.active)}</ul>
        <label>变更原因<input maxLength={160} value={reason} onChange={e=>setReason(e.target.value)}/></label>
        <div className="actions"><button className="danger" disabled={busy} onClick={()=>void change('disable')}>确认禁用</button>
          <button disabled={busy} onClick={close}>取消</button></div>
      </>}
      {(section==='test' || section==='detail') && <>
      {otherPublished && <>
        <h3>{selected.enabled?'当前生效绑定':'上次生效绑定'}</h3>
        <ul>{otherPublished.bindings.map((item,index)=>{
          const result = tested(otherPublished,index);
          return <li key={item.model+':'+item.group}>
            {item.model} · {item.group} · {result ? statusLabels[result.status] : '未测试'}{' '}
            {data?.canWrite && <button disabled={busy || !otherPublished.credentialAvailable}
              onClick={()=>askProbe(otherPublished,index)}>重新测试生效版本绑定</button>}
          </li>;
        })}</ul>
      </>}
      {currentDraft.testModel && data?.canWrite && <p><button disabled={busy || !currentDraft.credentialAvailable} onClick={()=>askProbe(currentDraft,-1)}>测试 {currentDraft.testModel.upstreamModel}</button>
        {' · '}{statusLabels[tested(currentDraft,-1)?.status??'']??'未测试'}</p>}
      {!currentDraft.bindings.length && <p>要启用此渠道，请在编辑草稿中添加至少一条模型与分组绑定，再测试该绑定。</p>}
      <h3>草稿绑定</h3>
      {data?.canWrite && currentDraft.bindings.length>1 && <button disabled={busy || !currentDraft.credentialAvailable}
        onClick={()=>setBatch(currentDraft)}>批量测试</button>}
      <ul>{currentDraft.bindings.map((item,index)=>{const result=tested(currentDraft,index);return <li key={item.model+':'+item.group}>
        {item.model} · {item.group} · {result ? statusLabels[result.status] : '未测试'}{result?.elapsedMs!=null && ` · ${result.elapsedMs} ms`}{' '}
        {item.upstreamModel && <span className="muted">→ {item.upstreamModel} · {item.streaming?'支持流式':'非流式'} </span>}
        {data?.canWrite && <button disabled={busy || !currentDraft.credentialAvailable} onClick={()=>askProbe(currentDraft,index)}>测试绑定</button>}
      </li>;})}</ul>
      {data?.canWrite && <button className="primary" disabled={busy} onClick={()=>setSection('publish')}>查看启停与回退</button>}
      </>}
      {data?.canWrite && section==='publish' && <>
        <h3>草稿影响范围</h3>
        <ul>{affected(currentDraft)}</ul>
        {!currentDraft.bindings.some(conflict) && !submitReady && <p className="tip">启用前须有可用密钥和绑定，并通过当前费率下的全部绑定测试。</p>}
        {selected.enabled && <p className="tip">停用将停止此渠道所有生效绑定的新请求。未保留的绑定在新版启用后也会停止服务。</p>}
        {selected.active && <details open><summary>上次发布的绑定</summary><ul>{affected(selected.active)}</ul></details>}
        <div className="filters"><label>变更原因<input maxLength={160} value={reason} onChange={e=>setReason(e.target.value)}/></label>
          <button disabled={busy || !submitReady || (selected.enabled && selected.active?.id===currentDraft.id)}
            onClick={()=>void change('enable',currentDraft.id)}>启用该草稿版本</button>
          {selected.enabled && <button disabled={busy} onClick={()=>{setSection('disable');setReason('');}}>停用渠道</button>}
          {!selected.enabled && selected.active && selected.active.id!==currentDraft.id && selected.active.credentialAvailable &&
            <button disabled={busy || selected.active.bindings.some(conflict)} onClick={()=>void change('enable',selected.active?.id)}>恢复上次生效版本</button>}
        </div>
        {selected.enabled && <div className="filters"><label>回退版本<select value={rollbackId} onChange={e=>setRollbackId(e.target.value)}>
          <option value="">请选择</option>{selected.history.filter(v=>v.id!==selected.active?.id && v.credentialAvailable).map(v=>
            <option key={v.id} value={v.id}>{v.name} · {v.id.slice(0,8)} · {new Date(v.publishedAt!).toLocaleString('zh-CN',{timeZone,timeZoneName:'short'})}</option>)}</select></label>
          <button disabled={busy || !rollbackId || rollbackVersion?.bindings.some(conflict)} onClick={()=>void change('rollback',rollbackId)}>回退</button></div>}
        {rollbackVersion && <><h3>回退影响范围</h3><ul>{affected(rollbackVersion)}</ul><ul>{rollbackVersion.bindings.map((item,index)=><li key={item.model+':'+item.group}>
          {item.model} · {item.group}{' '}<button disabled={busy} onClick={()=>askProbe(rollbackVersion,index)}>重新测试回退绑定</button>
        </li>)}</ul></>}
      </>}
      {batch && <Drawer title="确认批量测试" onClose={()=>setBatch(null)}>
        <section className="panel"><p>{batch.endpoint}</p>
          <p>按顺序测试 {batch.bindings.length} 个绑定，最多发送 {batch.bindings.reduce((n,b)=>n+(b.streaming?2:1),0)} 笔供应商请求，每笔最多 8 个输出 Token，可能产生费用。遇到失败就停止，不自动重试。</p>
          <ul>{batch.bindings.map(b=><li key={b.model+':'+b.group}>{b.model} · {b.group} → {b.upstreamModel}</li>)}</ul>
          <div className="actions"><button className="primary" onClick={()=>void probeAll(batch)}>开始批量测试</button>
            <button onClick={()=>setBatch(null)}>取消</button></div>
        </section>
      </Drawer>}
      {checking && <Drawer title="确认连接测试" busy={busy} onClose={()=>setChecking(null)}>
        <section className="panel">
          <p>{checking.model} · {checking.endpoint}</p><p>将向供应商发送{checking.streaming?'一笔非流式和一笔流式请求':'一笔非流式请求'}，每笔最多 8 个输出 Token，可能产生费用。</p>
          <div className="actions"><button className="primary" disabled={busy} onClick={()=>void probe(checking.version,checking.index)}>确认测试</button>
          <button onClick={()=>setChecking(null)}>取消</button></div>
        </section>
      </Drawer>}
    </section></Drawer>}
  </>;
}
