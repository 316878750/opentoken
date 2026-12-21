'use client';

import {useState,type FormEvent} from 'react';
import type {PricingPage,Policy,PriceEdit} from '@/lib/admin-pricing';
import {effectivePrice,estimate,micros,multiplier,parseQuotes,resolveTool,units,type Quote} from '@/lib/pricing-preview';
import {api,useData} from '../../console';
import {ActionFeedback} from '../list-controls';
import {Drawer} from '../drawer';
import {GroupPolicy} from './pricing-groups';
import './pricing.css';

const endpoint='/api/admin/pricing';
const tabs=['模型定价设置','分组相关设置','未设置价格模型','上游倍率同步','工具调用定价'];
const fields=['inputUsd','cachedUsd','outputUsd'] as const;
const names=['输入','缓存读取','输出'];
type Entry=PricingPage['models'][number];
type Rate=Entry['rates'][number];
type Change={title:string;lines:string[];body:{policy:Policy}|{rates:PriceEdit[]}|{operation:string;payload:Record<string,unknown>}};
const dollars=(r:Pick<Rate,'inputMicros'|'cacheMicros'|'outputMicros'>)=>({
  inputUsd:units(r.inputMicros),cachedUsd:units(r.cacheMicros),outputUsd:units(r.outputMicros)
});
const summary=(r:Omit<Quote,'model'>)=>fields.map(k=>r[k]).join(' / ');
function message(e:unknown){return e instanceof Error?e.message:'保存结果未知，请刷新核对。'}

export function PricingSettings(){
  const {data,error,refresh}=useData<PricingPage>(endpoint);
  if(error)return <p className="error">{error} <button onClick={refresh}>重试</button></p>;
  if(!data)return <p role="status">正在读取模型和分组…</p>;
  return <Workspace initial={data}/>;
}

function Workspace({initial}:{initial:PricingPage}){
  const [page,update]=useState(initial),[tab,show]=useState(0);
  const [group,choose]=useState(initial.groups.find(g=>g.code==='pilot')?.code??initial.groups[0]?.code??'');
  const [query,search]=useState(''),[picked,select]=useState(''),[checked,check]=useState<string[]>([]);
  const [confirmation,confirm]=useState<Change|null>(null);
  const [adding,setAdding]=useState(false);
  const [busy,wait]=useState(false),[error,fail]=useState(''),[notice,tell]=useState('');
  const [quotes,importQuotes]=useState<Quote[]|null>(null);
  const [revision,bump]=useState(0);
  const writable=page.canWrite;
  const terms=page.policy.groups.find(x=>x.group===group);
  const current=(m:Entry)=>m.rates.find(r=>r.group===group&&!r.closedAt);
  const upstream=page.quotes.filter(q=>q.group===group).map(r=>({model:r.model,...dollars(r)}));
  const source=quotes??upstream;
  function draft(m:Entry):PriceEdit|undefined{
    const r=current(m);
    const environment=!!r&&!r.canPublish&&upstream.some(q=>q.model===m.code);
    if(!environment && !(r?r.canPublish:m.canManageState))return;
    return {model:m.code,group,expectedRateId:r?.id??null,environment,multiplierBps:r?.multiplierBps??10000,
      ...(r?dollars(r):{inputUsd:'',cachedUsd:'',outputUsd:''})};
  }
  const models=page.models.filter(m=>m.code.includes(query.trim().toLowerCase())&&(tab!==2||!current(m)));
  const selected=models.find(m=>m.code===picked)??models[0];
  const mark=(name:string)=>check(prev=>prev.includes(name)?prev.filter(x=>x!==name):[...prev,name]);
  function reset(){check([]);search('');select('');fail('');tell('');importQuotes(null);}
  async function reload(){
    update(await api<PricingPage>(endpoint));bump(x=>x+1);check([]);
  }
  const needsReason=confirmation&&(!('operation' in confirmation.body)||['group-state','state'].includes(confirmation.body.operation));
  async function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!confirmation||busy)return;
    const reason=String(new FormData(event.currentTarget).get('reason')).trim();
    if(needsReason&&reason.length<3){fail('请填写至少 3 个字符的变更原因。');return;}
    wait(true);fail('');tell('');
    try{
      const change=confirmation.body;
      if('operation' in change){
        const payload=['group-state','state'].includes(change.operation)?{...change.payload,reason}:change.payload;
        await api('/api/admin/models/'+change.operation,{method:'POST',body:JSON.stringify(payload)});
        if(change.operation==='group-create')choose(String(payload.code));
      }else{
        await api(endpoint,{method:'POST',body:JSON.stringify({expectedVersion:page.version,reason,...change})});
      }
      confirm(null);tell(confirmation.title+'已保存。');
      await reload();
    }catch(e){fail(message(e));}finally{wait(false);}
  }
  function propose(c:Change){fail('');tell('');confirm(c);}
  async function addModel(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy)return;
    const code=String(new FormData(event.currentTarget).get('code')??'').trim();
    if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(code)){
      fail('模型代号须以小写字母或数字开头，可包含连字符，最多 64 个字符。');return;
    }
    wait(true);fail('');tell('');
    try{
      await api('/api/admin/models/create',{method:'POST',
        body:JSON.stringify({code,maxContextTokens:8192,maxOutputTokens:128})});
      setAdding(false);select(code);search('');show(2);
      tell('已添加 '+code+'，可为当前分组补录价格。');
      await reload();
    }catch(e){fail(message(e));}finally{wait(false);}
  }
  function publish(rates:PriceEdit[]){
    if(!rates.length||rates.length>50){fail('每次可发布 1–50 条费率。');return;}
    propose({title:'发布模型定价',body:{rates},lines:rates.map(r=>{
      const old=current(page.models.find(m=>m.code===r.model)!);
      return r.model+' · '+group+'　'+(old?summary(dollars(old))+' × '+old.multiplierBps/10000:'未定价')+' → '+summary(r)+' × '+r.multiplierBps/10000+(r.environment?'（覆盖环境售价）':'');
    })});
  }
  const differences=source.map(q=>{
    const model=page.models.find(m=>m.code===q.model);
    const rate=model&&current(model),edit=model&&draft(model);
    const status=!model?'未登记':!edit?'受保护':!rate?'未定价':fields.every(f=>micros(dollars(rate)[f])===micros(q[f]))?'相同':'有差异';
    return {q,rate,status,edit:edit&&status!=='相同'?{...edit,...q}:undefined};
  }).filter(d=>d.q.model.includes(query.trim()));
  const toApply=differences.flatMap(d=>d.edit&&checked.includes(d.q.model)?[d.edit]:[]);
  return <div className="pricing-center">
    <div className="price-tabs">{tabs.map((label,i)=><button key={label} aria-pressed={i===tab} disabled={busy} onClick={()=>{if(tab!==i){show(i);reset();}}}>{label}</button>)}</div>
    <div className="price-controls">
      {tab!==1&&tab!==4&&<>
        <label>计费分组<select value={group} onChange={e=>{choose(e.target.value);reset();}}>
          {page.groups.map(g=><option key={g.code} value={g.code}>{g.name} · {g.code}{!g.enabled?'（停用）':''}</option>)}</select></label>
        <label>搜索模型名称<input type="search" value={query} placeholder="输入模型代号" onChange={e=>{search(e.target.value);check([]);}}/></label>
      </>}
      <span className="muted">分组与工具规则 v{page.version}{!writable?' · 只读':''}</span>
      {writable&&(tab===0||tab===2)&&<button type="button" className="primary" disabled={busy}
        onClick={()=>{fail('');tell('');setAdding(true);}}>添加模型</button>}
      <button disabled={busy} onClick={()=>{reset();void reload().catch(e=>fail(message(e)));}}>重新加载定价</button>
    </div>
    {!confirmation&&!adding&&<ActionFeedback busy={busy} error={error} message={notice}/>}
    {(tab===0||tab===2)&&<>
      <div className="price-note">输入 / 缓存读取 / 输出，单位为美元／百万 Token。{tab===2?'当前分组补价成功后，模型会移出本页。':'模型按量计费，调整售价不会修改供应商地址和路由。'}</div>
      <div className="price-columns">
        <section>
          <div className="actions"><strong>{models.length} 个模型</strong></div>
          <div className="model-choices">{models.map(m=>{
            const r=current(m);
            return <div key={m.code} data-active={selected?.code===m.code}>
              {writable&&<input type="checkbox" aria-label={'批量选择 '+m.code} checked={checked.includes(m.code)} disabled={!draft(m)} onChange={()=>mark(m.code)}/>}
              <button aria-pressed={selected?.code===m.code} onClick={()=>select(m.code)}><strong>{m.code}</strong>
                <small>{r?summary(dollars(r))+' · '+r.multiplierBps/10000+'×':'未定价'}{!draft(m)?' · 受保护':''}</small></button>
            </div>;
          })}</div>
          {!models.length&&<p className="list-empty">{query?'没有匹配的模型。':'当前分组没有未定价模型。'}</p>}
        </section>
        {selected&&<Editor key={[group,selected.code,revision].join('/')} model={selected} group={group} current={current(selected)}
          edit={draft(selected)} writable={writable} bps={terms?.bps} checked={page.models.flatMap(m=>checked.includes(m.code)&&draft(m)?[draft(m)!]:[])} publish={publish}/>}
      </div></>}
    {tab===1&&<GroupPolicy key={revision} page={page} propose={propose}/>}
    {tab===3&&<section>
      <h2>上游倍率同步</h2>
      <p className="muted">对比已登记的环境报价，或粘贴供应商导出的美元单价。以输入 / 缓存读取 / 输出顺序列出美元／百万 Token。只更新勾选项的基础价，保留倍率。不会向供应商发送请求。</p>
      {writable&&<form onSubmit={e=>{e.preventDefault();try{importQuotes(parseQuotes(String(new FormData(e.currentTarget).get('source'))));check([]);fail('');}catch{importQuotes(null);check([]);fail('报价格式错误，请核对示例、金额和重复模型。');}}}>
        <label>供应商报价 JSON<textarea name="source" rows={3} required placeholder='[{"model":"example","inputUsd":"2","cachedUsd":"0.04","outputUsd":"8"}]'/></label>
        <div className="actions"><button>对比报价</button><button type="button" onClick={()=>{importQuotes(null);check([]);fail('');}}>使用环境报价</button></div>
      </form>}
      <p>{quotes?'导入报价':'已登记的环境报价'} · {differences.length} 条</p>
      <div className="table-wrap"><table className="phone-records"><thead><tr><th>模型</th><th>当前售价</th><th>上游报价</th><th>差异</th></tr></thead>
      <tbody>{differences.map(({q,rate,status,edit})=><tr key={q.model}><td data-label="模型"><label><input type="checkbox" disabled={!edit||!writable} checked={checked.includes(q.model)} onChange={()=>mark(q.model)}/>{q.model}</label></td>
        <td data-label="当前售价">{rate?summary(dollars(rate)):'—'}</td><td data-label="上游报价">{summary(q)}</td><td data-label="差异">{status}</td></tr>)}</tbody></table></div>
      {!differences.length&&<p className="list-empty">暂无匹配报价。请切换分组或导入报价。</p>}
      {writable&&<button className="primary" disabled={!toApply.length} onClick={()=>publish(toApply)}>应用同步（{toApply.length}）</button>}
    </section>}
    {tab===4&&<Tools key={revision} page={page} propose={propose}/>}
    {adding&&<Drawer title="添加模型" busy={busy} onClose={()=>{setAdding(false);fail('');}}>
      <form className="panel" onSubmit={addModel}>
        <label>模型名称<input name="code" required maxLength={64} autoComplete="off" spellCheck={false}
          placeholder="输入模型名称，例如 gpt-4.1 对应的网关代号 gpt-4-1"/></label>
        <p className="muted">新模型保存为下架草稿。可在当前分组补录价格，随后配置渠道和上架。</p>
        <ActionFeedback busy={busy} error={error}/>
        <div className="actions"><button type="button" disabled={busy} onClick={()=>{setAdding(false);fail('');}}>取消</button>
          <button className="primary" disabled={busy}>确定</button></div>
      </form>
    </Drawer>}
    {confirmation&&<Drawer title={confirmation.title} badge="确认" busy={busy} onClose={()=>{confirm(null);fail('');}}>
      <form className="panel" onSubmit={save}><h2>保存预览</h2>
        {confirmation.lines.map((s,i)=><p key={i}>{s}</p>)}
        {'rates' in confirmation.body&&<p className="tip">输入 / 缓存读取 / 输出，美元／百万 Token。仅影响新请求，已有预占和历史账单不变。环境售价覆盖不会切换上游。</p>}
        {needsReason&&<label>变更原因<input name="reason" required minLength={3} maxLength={160}/></label>}
        <ActionFeedback busy={busy} error={error}/>
        <div className="actions"><button type="button" disabled={busy} onClick={()=>{confirm(null);fail('');}}>取消</button>
          <button className="primary" disabled={busy}>确认发布</button></div>
      </form>
    </Drawer>}
  </div>;
}

export type Propose=(change:Change)=>void;

function Editor({model,current,edit,writable,bps,checked,publish,group}:{
  model:Entry;current?:Rate;edit?:PriceEdit;writable:boolean;bps?:number|null;checked:PriceEdit[];group:string;publish:(rates:PriceEdit[])=>void
}){
  const [values,set]=useState(current?dollars(current):{inputUsd:'',cachedUsd:'',outputUsd:''});
  const [factor,change]=useState(String((current?.multiplierBps??10000)/10000));
  const [usage,count]=useState([1000,200,100]);
  const [mode,switchMode]=useState(false);
  const [raw,input]=useState('');
  const [issue,warn]=useState('');
  const canWrite=writable&&!!edit;
  let quote:PriceEdit|undefined,estimateText='',preview='';
  try{
    const modelBps=multiplier(factor);
    if(!micros(values.inputUsd)&&!micros(values.outputUsd))throw Error('输入与输出不能同时为零。');
    const rate={...(edit??{model:model.code,group,environment:false,expectedRateId:null}),...values,multiplierBps:modelBps};
    const effective=bps??modelBps;
    preview=fields.map(k=>effectivePrice(values[k],effective)).join(' / ');
    estimateText='$'+estimate(rate,effective,usage[0],usage[1],usage[2]);
    quote=rate;
  }catch(e){estimateText=message(e);}
  return <section className="price-editor">
    <h2>模型计费编辑器</h2><strong>{model.code}</strong> <span className="tag">按量计费</span>
    {edit?.environment&&<p className="tip">此模型由环境提供。发布后独立维护此分组的售价，保留原供应商报价。</p>}
    {!edit&&<p className="muted">系统或未接管的模型只读。请在渠道管理中核对绑定。</p>}
    <fieldset disabled={!canWrite}>
      <div className="actions"><button type="button" aria-pressed={!mode} onClick={()=>switchMode(false)}>可视化编辑</button>
        <button type="button" aria-pressed={mode} onClick={()=>{input(JSON.stringify({...values,factor},null,2));switchMode(true);}}>手动编辑</button></div>
      {mode?<><label>定价 JSON<textarea rows={7} value={raw} onChange={e=>input(e.target.value)}/></label>
        <button onClick={()=>{try{
          const row=JSON.parse(raw);const [q]=parseQuotes(JSON.stringify([{model:model.code,...Object.fromEntries(fields.map(k=>[k,row[k]]))}]));
          multiplier(String(row.factor));set({inputUsd:q.inputUsd,cachedUsd:q.cachedUsd,outputUsd:q.outputUsd});change(String(row.factor));warn('');switchMode(false);
        }catch{warn('请按示例提供三项单价及倍率。');}}}>载入编辑器</button>{issue&&<p role="alert">{issue}</p>}</>:
        <div className="pricing-fields">{fields.map((f,i)=><label key={f}>{names[i]}价格<input inputMode="decimal" value={values[f]} onChange={e=>set({...values,[f]:e.target.value})}/></label>)}
        <label>模型倍率<input inputMode="decimal" value={factor} onChange={e=>change(e.target.value)}/></label></div>}
    </fieldset>
    <h3>保存预览</h3>
    <p>分组实价　{preview||'—'} {bps!=null?'（分组倍率 '+bps/10000+'× 优先）':''}</p>
    <p className="muted">不含用户特殊倍率和个人折扣。输入已包含缓存读取量。</p>
    <div className="pricing-fields">{['输入 Token','缓存读取 Token','输出 Token'].map((label,i)=><label key={label}>{label}
      <input type="number" min="0" value={usage[i]} onChange={e=>count(usage.map((v,j)=>i===j?Number(e.target.value):v))}/></label>)}</div>
    <p className="preview-total">预计费用　{estimateText}</p>
    {canWrite&&<div className="actions">
      <button className="primary" disabled={!quote||mode} onClick={()=>quote&&publish([quote])}>应用更改</button>
      <button disabled={!checked.length||!quote||mode} onClick={()=>quote&&publish(checked.map(r=>({...r,...values,multiplierBps:quote.multiplierBps})))}>
        批量应用当前模型价格（{checked.length}）</button>
    </div>}
    <details><summary>费率版本</summary>
      {model.rates.filter(r=>r.group===group).map(r=><div className="price-version" key={r.id}>
        <p>{r.closedAt?'历史':'当前'} · {new Date(r.createdAt).toLocaleString('zh-CN')} · {summary(dollars(r))} × {r.multiplierBps/10000}</p>
        {canWrite&&r.closedAt&&<button onClick={()=>{set(dollars(r));change(String(r.multiplierBps/10000));switchMode(false);}}>载入此版</button>}
      </div>)}
    </details>
  </section>;
}

function Tools({page,propose}:{page:PricingPage;propose:Propose}){
  const [tools,set]=useState(page.policy.tools);
  const [tool,pick]=useState(''),[model,select]=useState('');
  const matched=resolveTool(tools,tool,model);
  const invalid=tools.some(t=>!/^[-\w.]{1,64}$/.test(t.tool)||!/^[-\w.:/]{0,80}$/.test(t.prefix)||!/^\d{1,9}(\.\d{1,6})?$/.test(t.usd))||
    new Set(tools.map(t=>t.tool+' '+t.prefix)).size!==tools.length;
  return <section><h2>工具调用定价</h2>
    <p className="tip">单位为美元／千次。留空前缀为默认价，同工具优先匹配最长前缀。当前文本接口不执行工具，本页只配置和试算，不产生扣费。</p>
    <fieldset disabled={!page.canWrite}>
      {tools.map((t,i)=><div key={i} className="price-controls">
        {(['tool','prefix','usd'] as const).map((k,j)=><label key={k}>{['工具标识','模型前缀','价格（美元／千次）'][j]}<input value={t[k]} onChange={e=>set(tools.map((row,n)=>i===n?{...row,[k]:e.target.value}:row))}/></label>)}
        <button onClick={()=>set(tools.filter((_,j)=>i!==j))}>移除</button>
      </div>)}
      {!tools.length&&<p>暂无工具报价。</p>}
      <div className="actions"><button onClick={()=>set([...tools,{tool:'',prefix:'',usd:''}])}>添加工具</button>
        <button onClick={()=>set(page.policy.tools)}>重置</button>
        <button className="primary" disabled={invalid||JSON.stringify(tools)===JSON.stringify(page.policy.tools)} onClick={()=>propose({title:'工具价格',body:{policy:{...page.policy,tools}},
          lines:['保存后共 '+tools.length+' 条工具价格。',...tools.map(t=>t.tool+' · '+(t.prefix||'默认')+'　$'+t.usd+' / 千次')]})}>保存工具价格</button>
      </div>{invalid&&<p role="alert">请核对工具标识、价格及重复的工具与前缀组合。</p>}
    </fieldset>
    <h3>报价试算</h3><div className="price-controls"><label>试算工具<input value={tool} onChange={e=>pick(e.target.value)}/></label>
      <label>试算模型<input value={model} onChange={e=>select(e.target.value)}/></label>
      <strong>{!invalid&&matched?'$'+matched.usd+' / 千次 · '+(matched.prefix||'默认'):'尚未匹配'}</strong>
    </div>
  </section>;
}
