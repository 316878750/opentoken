'use client';

import { useState, type FormEvent } from 'react';
import type { AdminModelCatalog } from '@/lib/admin-models';
import { api, ApiError, money, useData } from '../../console';
import {ModelDirectory} from './model-directory';
import {Drawer} from '../drawer';
import { ActionFeedback,ListPager } from '../list-controls';

const endpoint = '/api/admin/models';
const slug = '[a-z0-9][a-z0-9\\-]*';
const pricePattern = '[0-9]{1,9}([.][0-9]{1,6})?';
type Rate = AdminModelCatalog['models'][number]['rates'][number];
type RateDraft = {model:string;group:string;current:Rate|undefined};
type StateChange = {kind:'state'|'group-state';code:string;enabled:boolean};
type Editor = {kind:'create'|'group-create'} | {kind:'group-rename';code:string;name:string} |
  {kind:'rate-publish';draft:RateDraft} | StateChange;

function decimal(micros:string|undefined) {
  if (micros===undefined) return '';
  const amount = BigInt(micros);
  const fractional = String(amount%1_000_000n).padStart(6,'0').replace(/0+$/,'');
  return String(amount/1_000_000n)+(fractional ? '.'+fractional : '');
}

export function ModelManager({timeZone}:{timeZone:string}) {
  const [pricing,showPricing]=useState(false);
  const catalog = useData<AdminModelCatalog>(endpoint);
  const data = catalog.error ? undefined : catalog.data;
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(1);
  const [tab,setTab]=useState('全部');
  const [selectedModel,setSelectedModel] = useState('');
  const [selectedGroup,setSelectedGroup] = useState('');
  const [editor,setEditor] = useState<Editor|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');

  const group = data?.groups.find(item=>item.code===selectedGroup) ?? data?.groups[0];
  const matches=(data?.models??[]).filter(row=>row.code.includes(search.trim().toLowerCase()) &&
    (tab==='全部' || (tab==='已上架'?row.enabled:tab==='已下架'?!row.enabled:!row.rates.some(r=>r.group===group?.code && !r.closedAt))));
  const last=Math.max(1,Math.ceil(matches.length/10)), index=Math.min(last,page);
  const model=matches.find(row=>row.code===selectedModel)??matches[(index-1)*10];
  const rates = model?.rates.filter(item=>item.group===group?.code) ?? [];
  const current = rates.find(item=>!item.closedAt);
  const binding = model?.bindings.find(item=>item.group===group?.code);
  const editableRate = model && group && (model.canManageState || current?.canPublish);

  function open(next:Editor) { setEditor(next); setError(''); setNotice(''); }

  async function save(action:Editor['kind'],payload:object) {
    setBusy(true); setError(''); setNotice('');
    try {
      await api<{id:string}>(endpoint+'/'+action,{method:'POST',body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
      if (action==='create' && 'code' in payload) {setSelectedModel(String(payload.code));setSearch(String(payload.code));setTab('全部');setPage(1);}
      if (action==='group-create' && 'code' in payload) setSelectedGroup(String(payload.code));
      setEditor(null);
      setNotice(action==='rate-publish' ? '新费率已发布。新请求使用此版本。' : '变更已保存。');
    } catch (failure) {
      const incident = failure instanceof ApiError ? failure.requestId : undefined;
      const message = failure instanceof ApiError ? failure.message : '操作结果暂未确认，请刷新核对。';
      if (failure instanceof ApiError && failure.code==='model_rate_changed') setEditor(null);
      setError(incident ? message+' 请求编号 '+incident : message);
    } finally {
      setBusy(false); catalog.refresh();
    }
  }

  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    switch (editor.kind) {
      case 'create':
        void save(editor.kind,{code:fields.code,maxContextTokens:Number(fields.context),maxOutputTokens:Number(fields.output)});
        break;
      case 'group-create':
        void save(editor.kind,{code:fields.code,name:fields.name});
        break;
      case 'group-rename':
        void save(editor.kind,{code:editor.code,name:fields.name});
        break;
      case 'state':
      case 'group-state':
        void save(editor.kind,{code:editor.code,enabled:editor.enabled,reason:fields.reason});
        break;
      case 'rate-publish': {
        const {model,group,current} = editor.draft;
        void save(editor.kind,{model,group,expectedRateId:current?.id??null,inputUsd:fields.inputUsd,cachedUsd:fields.cachedUsd,
          outputUsd:fields.outputUsd,multiplierBps:Number(fields.multiplierBps),reason:fields.reason});
        break;
      }
    }
  }

  if(!pricing)return <ModelDirectory data={data} timeZone={timeZone} error={catalog.error} pricing={code=>{
    setSearch(code);setSelectedModel(code);setTab('全部');setPage(1);showPricing(true);
  }}/>;
  const title='模型管理';
  return <>
    <section className="panel">
      <div className="tool-row"><h1>{title}</h1><button onClick={()=>showPricing(false)}>返回模型资料</button></div>
      <div className="admin-tabs">{['全部','已上架','已下架','未定价'].map(item=><button key={item} aria-pressed={tab===item}
        onClick={()=>{setTab(item);setPage(1);}}>{item}</button>)}</div>
      <div className="filters">
        <label>模型名称<input type="search" value={search} placeholder="搜索模型名称" onChange={e=>{setSearch(e.target.value);setPage(1);}}/></label>
        <label>定价分组<select value={group?.code??''} disabled={busy} onChange={event=>{setSelectedGroup(event.target.value);setPage(1);setEditor(null);}}>
          {data?.groups.map(row=><option key={row.code} value={row.code}>{row.name} · {row.code}</option>)}
        </select></label>
        <button onClick={()=>{setSearch('');setTab('全部');setPage(1);setSelectedGroup('');}}>重置</button>
        {data?.canWrite && <><button className="primary" disabled={busy} onClick={()=>open({kind:'create'})}>新增计费模型</button>
          <button disabled={busy} onClick={()=>open({kind:'group-create'})}>新增分组</button></>}
        <button disabled={busy} onClick={catalog.refresh}>刷新</button>
      </div>
      {catalog.error && <p className="error" role="alert">{catalog.error}</p>}
      {!data && !catalog.error && <p role="status">正在读取模型…</p>}
      {data && !data.canWrite && <p>当前账号可查看模型、分组和费率。</p>}
      {data && !matches.length && <p className="list-empty">没有符合条件的模型。</p>}
      {!!matches.length && <div className="table-wrap"><table className="phone-records" aria-label={title+'列表'}>
        <thead><tr><th>模型名称</th><th>状态</th><th>{'上下文 / 输出'}</th><th>输入 / 缓存 / 输出（美元／百万 Token）</th><th>倍率</th><th>操作</th></tr></thead>
        <tbody>{matches.slice((index-1)*10,index*10).map(row=>{
          const rate=row.rates.find(r=>r.group===group?.code && !r.closedAt);
          return <tr key={row.code}>
            <td data-label="模型名称" className="record-wide"><strong>{row.code}</strong></td>
            <td data-label="状态"><span className={'tag '+(row.enabled?'ok':'off')}>{row.enabled?'已上架':'已下架'}</span></td>
            <td data-label={'上下文 / 输出'}>{row.maxContextTokens.toLocaleString()+' / '+row.maxOutputTokens.toLocaleString()}</td>
            <td className="record-wide" data-label="基础价（美元／百万 Token）">{rate?[rate.inputMicros,rate.cacheMicros,rate.outputMicros].map(decimal).join(' / '):'未定价'}</td>
            <td data-label="倍率">{rate?rate.multiplierBps/10000+'×':'—'}</td>
            <td className="record-wide" data-label="操作">
              <button onClick={()=>{setSelectedModel(row.code);document.getElementById('rate-history')?.scrollIntoView({block:'center'});}}>详情</button>
              {data?.canWrite && group && (row.canManageState || rate?.canPublish) && <button onClick={()=>{
                setSelectedModel(row.code);open({kind:'rate-publish',draft:{model:row.code,group:group.code,current:rate}});
              }}>定价</button>}
              {data?.canWrite && row.canManageState && <button onClick={()=>open({kind:'state',code:row.code,enabled:!row.enabled})}>{row.enabled?'下架':'上架'}</button>}
            </td>
          </tr>;
        })}</tbody>
      </table></div>}
      {matches.length>10 && <ListPager page={index} onPrevious={index>1?()=>setPage(index-1):undefined} onNext={index<last?()=>setPage(index+1):undefined}/>}
    </section>
    {!editor && <ActionFeedback busy={busy} message={notice} error={error}/>}
    {!!matches.length && model && group && <section id="rate-history" className="panel">
      <h2>{model.code} · {group.name}</h2>
      {group && <>

        <p>分组 {group.code} · {group.enabled?'已启用':'已停用'}</p>
        <p>{binding
          ? <>上游模型 <code>{binding.upstreamModel}</code> · {binding.effectiveChannels>0
              ? `渠道就绪（${binding.effectiveChannels} / ${binding.channels} 个渠道生效）`
              : `渠道未就绪（共绑定 ${binding.channels} 个渠道）`} · {binding.streaming?'支持流式':'非流式'}</>
          : current && !current.canPublish ? '此组合的费率由系统或环境配置维护。' : '此组合尚无已发布的渠道绑定。'}
          {' '}<a href="/admin/channels">查看渠道管理</a></p>
        {data?.canWrite && <div className="filters">
          <button disabled={busy} onClick={()=>open({kind:'group-rename',code:group.code,name:group.name})}>修改分组名称</button>
          <button disabled={busy} onClick={()=>open({kind:'group-state',code:group.code,enabled:!group.enabled})}>
            {group.enabled?'停用分组':'启用分组'}</button>
          {editableRate && model && <button className="primary" disabled={busy} onClick={()=>open({kind:'rate-publish',
            draft:{model:model.code,group:group.code,current}})}>发布费率</button>}
        </div>}
      </>}
    </section>}
    {data?.canWrite && editor && <Drawer title={title} busy={busy} onClose={()=>setEditor(null)}><form className="panel" key={editor.kind} onSubmit={submit}>
      <ActionFeedback busy={busy} error={error}/>
      <fieldset disabled={busy}>
        <legend>{{create:'新增模型','group-create':'新增分组','group-rename':'修改分组名称',state:'确认模型状态',
          'group-state':'确认分组状态','rate-publish':'发布费率'}[editor.kind]}</legend>
        {(editor.kind==='create' || editor.kind==='group-create') &&
          <label>代号<input name="code" required pattern={slug} maxLength={editor.kind==='create'?64:40}/></label>}
        {editor.kind==='create' && <div className="filters">
          <label>上下文上限<input name="context" type="number" required min={128} max={5000000} defaultValue={8192}/></label>
          <label>输出上限<input name="output" type="number" required min={1} max={128} defaultValue={128}/></label>
        </div>}
        {(editor.kind==='group-create' || editor.kind==='group-rename') &&
          <label>分组名称<input name="name" required maxLength={80} defaultValue={editor.kind==='group-rename'?editor.name:''}/></label>}
        {(editor.kind==='state' || editor.kind==='group-state') &&
          <p>{editor.enabled ? '启用' : '停用'} <strong>{editor.code}</strong>{editor.enabled ? '。'
            : '。相关模型将停止接收新请求，已发出的请求与历史账单仍可核对。'}</p>}
        {editor.kind==='rate-publish' && <>
          <p>{editor.draft.model} · {editor.draft.group} · USD / 百万 Token</p><p className="tip">新版本会影响该分组全部用户。请核对三项基础价格及倍率。</p>
          <div className="filters">
            <label>输入<input name="inputUsd" required inputMode="decimal" pattern={pricePattern} defaultValue={decimal(editor.draft.current?.inputMicros)}/></label>
            <label>缓存读取<input name="cachedUsd" required inputMode="decimal" pattern={pricePattern} defaultValue={decimal(editor.draft.current?.cacheMicros)}/></label>
            <label>输出<input name="outputUsd" required inputMode="decimal" pattern={pricePattern} defaultValue={decimal(editor.draft.current?.outputMicros)}/></label>
            <label>倍率（10,000 = 1×）<input name="multiplierBps" type="number" required min={1} max={100000}
              defaultValue={editor.draft.current?.multiplierBps??10000}/></label>
          </div>
        </>}
        {(editor.kind==='state' || editor.kind==='group-state' || editor.kind==='rate-publish') &&
          <label>变更原因<input name="reason" required minLength={3} maxLength={160}/></label>}
        <div className="filters"><button className="primary" type="submit">{busy?'提交中…':'确认提交'}</button>
          <button type="button" onClick={()=>setEditor(null)}>取消</button></div>
      </fieldset>
    </form></Drawer>}
    {!!matches.length && model && group && <section className="panel">
      <h2>费率版本</h2>
      {rates.length===0 ? <p className="list-empty">所选模型与分组暂无费率版本。</p> : <div className="table-wrap"><table className="phone-records">
        <caption>每百万 Token 的基础价格</caption>
        <thead><tr><th scope="col">版本</th><th scope="col">状态</th><th scope="col">输入</th><th scope="col">缓存读取</th><th scope="col">输出</th><th scope="col">倍率</th><th scope="col">发布时间</th></tr></thead>
        <tbody>{rates.map(rate=><tr key={rate.id}><td data-label="版本"><code title={rate.id}>{rate.id.slice(0,8)}</code></td>
          <td data-label="状态">{rate.closedAt?'历史':'当前'}</td><td data-label="输入">{money(rate.inputMicros)}</td><td data-label="缓存读取">{money(rate.cacheMicros)}</td>
          <td data-label="输出">{money(rate.outputMicros)}</td><td data-label="倍率">{rate.multiplierBps/10000}×</td>
          <td data-label="发布时间" className="record-wide"><time dateTime={rate.createdAt}>{new Date(rate.createdAt).toLocaleString('zh-CN',{timeZone,timeZoneName:'short'})}</time></td>
        </tr>)}</tbody>
      </table></div>}
    </section>}
  </>;
}
