'use client';

import {Drawer} from '../drawer';
import {ChannelList} from './channel-list';
import { useEffect,useRef,useState } from 'react';
import {ChannelEditor,type Credential} from './channel-editor';
import { api, ApiError, useData } from '../../console';
import { ActionFeedback } from '../list-controls';

const endpoint = '/api/admin/channels';
const statusLabels:Record<string,string> = {pending:'测试中',passed:'通过',auth_failed:'鉴权失败',model_unavailable:'模型不可用',
  timeout:'超时',upstream_unavailable:'上游不可用',unverified:'结果待确认'};
type Report={status:string;elapsedMs:number;hint?:string;disabled?:boolean;recovered?:boolean};
const explain=(r:Report)=>[r.hint,r.disabled?'当前版本已自动禁用。':'',r.recovered?'渠道已自动恢复。':''].filter(Boolean).join(' ');
type Pair = {model:string;group:string};
type TestModel = {upstreamModel:string;responseModel?:string;streaming:boolean;tokenField:'max_tokens'|'max_completion_tokens'};
type Binding = Pair & TestModel;
type Policy = {priority:number;weight:number;automaticFailover:boolean;standbyChannelId?:string;failoverThreshold?:number;
  failoverCooldownSeconds?:number;autoPublishModels:string[];autoPublishGroup?:string;discoveryIntervalMinutes?:number};
type Options={
  organization?:string;tag?:string;autoDisable?:boolean;autoRecover?:boolean;timeoutSeconds?:number;
  parameters?:Record<string,number>;headers?:Record<string,string>;
  selection?:{models:string[];groups:string[];redirects:Record<string,string>;defaultModel?:string}
};
export type Draft = Options & {name:string;credentialRef:string;notes?:string;bindings:Binding[];policy:Policy;testModel?:TestModel};
type Version = Options & {id:string;name:string;type:string;bindings:(Pair & Partial<TestModel>)[];probes:{binding:number;status:string;elapsedMs:number|null}[];
  publishedAt:string|null;endpoint?:string|null;credentialAvailable?:boolean;credentialRef?:string;policy?:Policy;testModel?:TestModel};
export type Channel = {id:string;enabled:boolean;autoDisabledAt?:string|null;active:Version|null;draft:Version|null;history:Version[]};
export type ChannelData = {items:Channel[];canWrite:boolean;options?:(Pair & {upstreamModel:string})[];credentials?:Credential[];
  groups?:string[];
  legacy?:(Pair & {status:'managed'|'ready'|'mismatch';credentialRegistered:boolean})[];
  tags?:{tag:string;count:number}[];policyExecution?:'weighted_failover'};
type BulkAction = 'test'|'enable'|'disable';
type BulkResponse = {action:BulkAction;summary:{total:number;succeeded:number;failed:number};
  items:{id:string;name:string|null;ok:boolean;status:string;message:string;passed?:number;total?:number}[]};

function emptyDraft():Draft {
  return {name:'',credentialRef:'',bindings:[],policy:{priority:0,weight:100,automaticFailover:false,autoPublishModels:[]}};
}
const tested = (version:Version,index:number)=>version.probes.find(probe=>probe.binding===index);

export function ChannelManager({timeZone}:{timeZone:string}) {
  const channels = useData<ChannelData>(endpoint);
  const data = channels.error ? undefined : channels.data;
  const [section,setSection]=useState('detail');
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
  const [draft,setDraft] = useState<Draft>(emptyDraft);
  const [reason,setReason] = useState('');
  const [pendingVersion,setPendingVersion]=useState<string|null>(null);
  const [rollbackId,setRollbackId] = useState('');
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const [bulkAsk,setBulkAsk] = useState<{action:BulkAction;ids:string[]}|null>(null);
  const [bulkReason,setBulkReason] = useState('');
  const selected = data?.items.find(item=>item.id===selectedId);
  const currentDraft = selected?.draft;
  const primary=currentDraft?defaultIndex(currentDraft):-1;
  const otherPublished = selected?.active?.id!==currentDraft?.id ? selected?.active : null;
  const refreshingVersion=!!pendingVersion&&selected?.active?.id!==pendingVersion;
  const rollbackVersion = selected?.history.find(version=>version.id===rollbackId && version.id!==selected.active?.id);
  useEffect(()=>{if(pendingVersion===selected?.active?.id)setPendingVersion(null);},[pendingVersion,selected?.active?.id]);
  function view(id:string,mode:string){
    setPendingVersion(null);setBatch(null);setProgress('');
    setSelected(id);setSection(mode);setEditing(null);setChecking(null);
    setReason('');setRollbackId('');setNotice('');setError('');
    setBulkAsk(null);setBulkReason('');
  }
  function close(){view('','detail');}
  function defaultIndex(version:Version){
    if(version.testModel)return -1;
    const id=version.selection?.defaultModel;
    return Math.max(0,version.bindings.findIndex(b=>b.model===id||b.upstreamModel===id));
  }
  function askProbe(v:Version,index:number){
    const candidate=index===-1?v.testModel:v.bindings[index];
    setChecking({version:v.id,index,streaming:!!candidate?.streaming,model:candidate?.upstreamModel,endpoint:v.endpoint});
    setNotice('');setError('');
  }
  function openDraft(channel?:Channel,copy=false) {
    const previous = channel?.draft as (Version & Draft)|null|undefined;
    view(copy?'':channel?.id??'','detail');
    setEditing(copy?'':channel?.id??'');
    setDraft(previous ? {name:copy?previous.name.slice(0,75)+' 副本':previous.name,credentialRef:previous.credentialRef,bindings:previous.bindings,
      organization:previous.organization,headers:previous.headers,parameters:previous.parameters,selection:previous.selection,tag:previous.tag,autoDisable:previous.autoDisable,autoRecover:previous.autoRecover,timeoutSeconds:previous.timeoutSeconds,
      policy:previous.policy,notes:previous.notes,testModel:previous.testModel} : emptyDraft());
  }

  async function post<T>(path:string,input:object):Promise<T|undefined> {
    setBusy(true); setError(''); setNotice('');
    try { return await api<T>(endpoint+path,{method:'POST',body:JSON.stringify(input),signal:AbortSignal.timeout(65000)}); }
    catch (failure) { setError(failure instanceof ApiError ? failure.message : '操作结果暂未确认，请刷新核对。'); }
    finally { setBusy(false); channels.refresh(); }
  }

  async function probe(versionId:string,binding:number) {
    setChecking(null);
    const result = await post<Report>('/'+selectedId+'/test',{versionId,binding});
    if (result) {
      const report = `连接测试${statusLabels[result.status]} · ${result.elapsedMs} ms`;
      if (result.status==='passed') setNotice(report);
      else setError(report+' · '+explain(result));
    }
  }

  async function probeAll(version:Version) {
    setBatch(null);stop.current=false;setBusy(true);setNotice('');setError('');
    let passed=0;
    try {
      for(const [binding,item] of version.bindings.entries()){
        if(stop.current)break;
        setProgress('测试 '+(binding+1)+' / '+version.bindings.length+' · '+item.model+' · '+item.group);
        const result=await api<Report>(endpoint+'/'+selectedId+'/test',{method:'POST',
          body:JSON.stringify({versionId:version.id,binding}),signal:AbortSignal.timeout(65000)});
        if(result.status!=='passed'){
          setError(item.model+' · '+item.group+' '+(statusLabels[result.status]??'未通过')+'，已停止。'+explain(result));return;
        }
        passed++;
      }
      setNotice((stop.current?'已停止':'测试完成')+'，通过 '+passed+' / '+version.bindings.length+'。');
    }catch(e){setError(e instanceof ApiError?e.message:'结果待确认，已停止。请刷新核对后再操作。');}
    finally{setProgress('');setBusy(false);channels.refresh();}
  }

  async function bulkRun(action:BulkAction,ids:string[]){
    if (action!=='test' && bulkReason.trim().length<3){setError('请填写至少三个字的变更原因。');return;}
    setBusy(true);setNotice('');setError('');
    try{
      const result=await api<BulkResponse>(endpoint+'/bulk',{method:'POST',body:JSON.stringify({action,channelIds:ids,
        ...(action==='test'?{}:{reason:bulkReason.trim()})}),signal:AbortSignal.timeout(120000)});
      const failed=result.items.filter(item=>!item.ok);
      const label={test:'批量测试',enable:'批量启用',disable:'批量停用'}[action];
      const summary=`${label}完成：成功 ${result.summary.succeeded} 个，失败 ${result.summary.failed} 个。`;
      if(failed.length)setError(summary+' '+'失败：'+failed.map(item=>(item.name??item.id.slice(0,8))+'（'+item.message+'）').join('；'));
      else setNotice(summary);
      setBulkAsk(null);setBulkReason('');
    }catch(e){setError(e instanceof ApiError?e.message:'批量操作结果暂未确认，请刷新核对。');}
    finally{setBusy(false);channels.refresh();}
  }
  async function change(action:'enable'|'disable'|'rollback',versionId?:string) {
    if (reason.trim().length<3) { setError('请填写至少三个字的变更原因。'); return; }
    const result = await post<{enabled:boolean}>('/'+selectedId+'/'+action,{versionId,reason:reason.trim()});
    if (result) { setPendingVersion(versionId??null);setReason(''); setRollbackId(''); if(action==='disable')setSection('detail'); setNotice({enable:'渠道已启用。',disable:'渠道已停用。',rollback:'渠道已回退。'}[action]); }
  }

  const sharing=(pair:Pair)=>data?.items.filter(c=>c.enabled && c.id!==selectedId &&
    c.active?.bindings.some(b=>pair.model===b.model && pair.group===b.group)) ?? [];
  const standbyOf=(pair:Pair)=>data?.items.find(c=>c.enabled && c.id!==selectedId && c.active?.policy?.automaticFailover &&
    c.active.policy.standbyChannelId===selectedId && c.active.bindings.some(b=>pair.model===b.model && pair.group===b.group));
  const submitReady=!!currentDraft?.credentialAvailable && currentDraft.bindings.length>0 &&
    currentDraft.bindings.every((_,index)=>tested(currentDraft,index)?.status==='passed');
  const affected=(version:Version)=>version.bindings.map(b=>{
    const same=(p:Pair)=>p.model===b.model && p.group===b.group;
    const others=sharing(b);
    const standby=standbyOf(b);
    const legacy=data?.legacy?.find(same);
    return <li key={b.model+':'+b.group}>{b.model} · {b.group} → {b.upstreamModel} · {b.streaming?'支持流式':'仅非流式'}
      {!!others.length && <p className="tip">与 {others.map(c=>c.active?.name).filter(Boolean).join('、')} 共同服务此组合：按最高可用优先级与权重分流，启用前请确认流量比例。</p>}
      {standby && <p className="tip">{standby.active?.name} 将此渠道配置为自动切换候选；本渠道连续失败达到阈值并进入冷却后，后续请求会切换到候选渠道。</p>}
      {legacy && legacy.status!=='managed' && <p className="tip">启用会接管环境路由，停用后不会自动恢复原配置。{!b.streaming && '现有流式调用可能中断。'}</p>}
    </li>;
  });
  return <>
    <section className="panel">
      <h1>渠道管理</h1>
      {data && <ChannelList data={data} open={view} edit={openDraft} busy={busy} refresh={channels.refresh}
        bulk={(action,ids)=>setBulkAsk({action,ids})}/>}
      {channels.error && <p className="error" role="alert">{channels.error}</p>}
      {!data && !channels.error && <p role="status">正在读取渠道…</p>}
      {bulkAsk && <Drawer title="确认批量操作" busy={busy} onClose={()=>{setBulkAsk(null);setBulkReason('');}}>
        <section className="panel">
          <p>将对选中的 {bulkAsk.ids.length} 个渠道执行：{{test:'连接测试',enable:'启用',disable:'停用'}[bulkAsk.action]}。</p>
          {bulkAsk.action==='enable' && <p className="tip">启用会使用各渠道当前草稿版本；与已启用渠道共享同一模型与分组时按优先级和权重分流，未通过测试或缺少有效密钥的渠道会被跳过并计入失败。变更原因将写入全部成功记录的审计日志。</p>}
          {bulkAsk.action==='enable' && <label>变更原因<input maxLength={160} value={bulkReason} onChange={e=>setBulkReason(e.target.value)}/></label>}
          {bulkAsk.action==='disable' && <p className="tip">停用会停止所选渠道所有生效绑定的新请求，已受理的调用仍会结算。变更原因将写入全部成功记录的审计日志。</p>}
          {bulkAsk.action==='disable' && <label>变更原因<input maxLength={160} value={bulkReason} onChange={e=>setBulkReason(e.target.value)}/></label>}
          {bulkAsk.action==='test' && <p className="tip">将按顺序测试每个渠道当前版本的绑定，每项最多产生与手动测试相同的供应商费用；任一渠道失败会记录原因并继续下一个渠道。</p>}
          <div className="actions"><button className={bulkAsk.action==='disable'?'danger':'primary'} disabled={busy} onClick={()=>void bulkRun(bulkAsk.action,bulkAsk.ids)}>确认执行</button>
            <button disabled={busy} onClick={()=>{setBulkAsk(null);setBulkReason('');}}>取消</button></div>
        </section>
      </Drawer>}
    </section>
    {editing!==null && data?.canWrite && <ChannelEditor data={data} editing={editing} initial={draft} close={close}
      refresh={channels.refresh} saved={(id,message)=>{channels.refresh();view(id,'test');setNotice(message);}}/>}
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
      {selected.autoDisabledAt&&<p className="tip">鉴权失败后已自动禁用。{selected.active?.autoRecover?'该版本全部绑定重新通过测试后可自动恢复。':'可重新测试后手动启用。'}</p>}
      <p>草稿版本 {currentDraft.id}{currentDraft.endpoint && <> · {currentDraft.endpoint}</>}</p>
      {data?.canWrite && <button onClick={()=>openDraft(selected)}>编辑或轮换密钥</button>}
      </>}
      {section==='disable' && (selected.enabled||selected.autoDisabledAt) && selected.active && data?.canWrite && <>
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
      {primary>=0 && currentDraft.bindings[primary] && data?.canWrite && <p>
        <button disabled={busy || !currentDraft.credentialAvailable} onClick={()=>askProbe(currentDraft,primary)}>
          测试默认模型 · {currentDraft.bindings[primary].upstreamModel}</button> · {currentDraft.bindings[primary].group} · {statusLabels[tested(currentDraft,primary)?.status??'']??'未测试'}
      </p>}
      {currentDraft.testModel && data?.canWrite && <p><button disabled={busy || !currentDraft.credentialAvailable} onClick={()=>askProbe(currentDraft,-1)}>测试默认模型 · {currentDraft.testModel.upstreamModel}</button>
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
        {!submitReady && <p className="tip">启用前须有可用密钥和绑定，并通过当前费率下的全部绑定测试。</p>}
        {selected.enabled && <p className="tip">停用将停止此渠道所有生效绑定的新请求。未保留的绑定在新版启用后也会停止服务。</p>}
        {selected.active && <details open><summary>上次发布的绑定</summary><ul>{affected(selected.active)}</ul></details>}
        <div className="filters"><label>变更原因<input maxLength={160} value={reason} onChange={e=>setReason(e.target.value)}/></label>
          <button disabled={busy || refreshingVersion || !submitReady || (selected.enabled && selected.active?.id===currentDraft.id)}
            onClick={()=>void change('enable',currentDraft.id)}>启用该草稿版本</button>
          {selected.enabled && <button disabled={busy} onClick={()=>{setSection('disable');setReason('');}}>停用渠道</button>}
          {!selected.enabled && selected.active && selected.active.id!==currentDraft.id && selected.active.credentialAvailable &&
            <button disabled={busy} onClick={()=>void change('enable',selected.active?.id)}>恢复上次生效版本</button>}
        </div>
        {refreshingVersion&&<p role="status">正在更新生效版本…</p>}
        {selected.enabled && !refreshingVersion && <div className="filters"><label>回退版本<select value={rollbackId} onChange={e=>setRollbackId(e.target.value)}>
          <option value="">请选择</option>{selected.history.filter(v=>v.id!==selected.active?.id && v.credentialAvailable).map(v=>
            <option key={v.id} value={v.id}>{v.name} · {v.id.slice(0,8)} · {new Date(v.publishedAt!).toLocaleString('zh-CN',{timeZone,timeZoneName:'short'})}</option>)}</select></label>
          <button disabled={busy || !rollbackVersion} onClick={()=>void change('rollback',rollbackId)}>回退</button></div>}
        {rollbackVersion && <><h3>回退影响范围</h3><ul>{affected(rollbackVersion)}</ul><ul>{rollbackVersion.bindings.map((item,index)=><li key={item.model+':'+item.group}>
          {item.model} · {item.group}{' '}<button disabled={busy} onClick={()=>askProbe(rollbackVersion,index)}>重新测试回退绑定</button>
        </li>)}</ul></>}
      </>}
      {batch && <Drawer title="确认批量测试" onClose={()=>setBatch(null)}>
        <section className="panel"><p>{batch.endpoint}</p>
          {selected.enabled && selected.active?.id===batch.id && batch.autoDisable && <p className="tip">供应商拒绝鉴权会自动禁用该版本。</p>}
          <p>按顺序测试 {batch.bindings.length} 个绑定，最多发送 {batch.bindings.reduce((n,b)=>n+(b.streaming?2:1),0)} 笔供应商请求，每笔最多 8 个输出 Token，可能产生费用。遇到失败就停止，不自动重试。</p>
          <ul>{batch.bindings.map(b=><li key={b.model+':'+b.group}>{b.model} · {b.group} → {b.upstreamModel}</li>)}</ul>
          <div className="actions"><button className="primary" onClick={()=>void probeAll(batch)}>开始批量测试</button>
            <button onClick={()=>setBatch(null)}>取消</button></div>
        </section>
      </Drawer>}
      {checking && <Drawer title="确认连接测试" busy={busy} onClose={()=>setChecking(null)}>
        <section className="panel">
          <p>{checking.index===-1?'独立测试':'绑定测试'} · {checking.model}</p><p>{checking.endpoint}</p>
          {checking.index>=0 && [selected.active,currentDraft].some(v=>v?.id===checking.version&&v.autoDisable&&selected.enabled&&v.id===selected.active?.id)&&
            <p className="tip">正在测试已启用的版本。供应商拒绝鉴权会自动禁用该版本。</p>}<p>将向供应商发送{checking.streaming?'一笔非流式和一笔流式请求':'一笔非流式请求'}，每笔最多 8 个输出 Token，可能产生费用。</p>
          <div className="actions"><button className="primary" disabled={busy} onClick={()=>void probe(checking.version,checking.index)}>确认测试</button>
          <button onClick={()=>setChecking(null)}>取消</button></div>
        </section>
      </Drawer>}
    </section></Drawer>}
  </>;
}
