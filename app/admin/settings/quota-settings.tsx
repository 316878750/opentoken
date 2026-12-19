'use client';

import {useState,type FormEvent} from 'react';
import type {QuotaPage} from '@/lib/admin-quota';
import type {AdminUserPage} from '@/lib/admin-users';
import type {QuotaRule} from '@/lib/quota';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';
import './pricing.css';

const endpoint='/api/admin/quota';
const scopes={global:'全局',account:'账号',group:'分组',model:'模型'} as const;
const metrics=[['rpm','请求数／分钟',1000000],['tpm','Token 数／分钟',2000000000],
  ['concurrent','并发请求数',100000],['keys','启用密钥名额',1000000]] as const;
const blank:QuotaRule={scope:'global',target:null,rpm:null,tpm:null,concurrent:null,keys:null};

export function QuotaSettings(){
  const {data,error,refresh}=useData<QuotaPage>(endpoint);
  if(error)return <p role="alert">{error} <button onClick={refresh}>重试</button></p>;
  return data?<QuotaEditor key={data.version} initial={data} refresh={refresh}/>:<p role="status">正在读取限额…</p>;
}

function AccountSelect({value,disabled,change}:{value:string|null;disabled:boolean;change:(id:string|null)=>void}){
  const [search,setSearch]=useState('');
  const term=search.trim();
  const {data}=useData<AdminUserPage>('/api/admin/users?limit=20'+(term?'&search='+encodeURIComponent(term):''));
  const users=data?.items.filter(x=>x.status!=='deleted')??[];
  return <>
    {!disabled&&<label>搜索账号<input type="search" value={search} maxLength={254} onChange={e=>setSearch(e.target.value)} placeholder="邮箱、用户名或账号 ID"/></label>}
    <label>账号<select required disabled={disabled} value={value??''} onChange={e=>change(e.target.value||null)}>
      <option value="">请选择账号</option>
      {value&&!users.some(u=>u.id===value)&&<option value={value}>{value}</option>}
      {users.map(u=><option key={u.id} value={u.id}>{u.email||u.id}</option>)}
    </select></label>
  </>;
}

function QuotaEditor({initial,refresh}:{initial:QuotaPage;refresh:()=>void}){
  const [page,setPage]=useState(initial);
  const [rules,setRules]=useState(page.rules);
  const [confirm,setConfirm]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const changed=JSON.stringify(rules)!==JSON.stringify(page.rules);
  const amend=(i:number,value:Partial<QuotaRule>)=>setRules(rows=>rows.map((row,n)=>n===i?{...row,...value}:row));
  const targetLabel=(r:QuotaRule)=>r.scope==='global'?'全部调用':(r.scope==='group'?page.groups:r.scope==='model'?page.models:[])
    .find(x=>x.id===r.target)?.label??r.target;
  function preview(e:FormEvent){
    e.preventDefault();setError('');setNotice('');
    if(new Set(rules.map(r=>r.scope+':'+r.target)).size!==rules.length ||
      rules.some(r=>(r.scope!=='global'&&!r.target)||metrics.every(([k])=>r[k]===null))){
      setError('请为每条规则选择唯一对象并填写至少一项限额。');return;
    }
    setConfirm(true);
  }
  async function publish(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(busy)return;
    setBusy(true);setError('');
    try{
      const reason=String(new FormData(e.currentTarget).get('reason')).trim();
      const saved=await api<{version:number}>(endpoint,{method:'POST',body:JSON.stringify({expectedVersion:page.version,rules,reason})});
      setPage({...page,version:saved.version,rules});setConfirm(false);
      setNotice('版本 '+saved.version+' 已生效。');
    }catch(err){setError(err instanceof Error?err.message:'发布结果未确认，请重新加载。');}
    finally{setBusy(false);}
  }
  return <div className="pricing-center">
    <h2>速率限制与用户配额</h2>
    <div className="price-controls"><span>规则版本 {page.version}{page.canWrite?'':' · 只读'}</span>
      <button type="button" disabled={busy||confirm} onClick={()=>{setRules(page.rules);setError('');setNotice('');refresh();}}>重新加载</button></div>
    <p className="price-note">所有适用规则同时生效。全局汇总所有账号，账号汇总其全部密钥，分组和模型各自汇总。分钟限额使用滚动 60 秒窗口。</p>
    <p className="price-note">留空表示该规则无此上限。Token 在派发时按上下文和输出上限预留，结算后按实际用量计算。密钥名额限制新增和重新启用，已有密钥继续使用。</p>
    {!confirm&&<ActionFeedback busy={busy} error={error} message={notice}/>}
    {!rules.length&&<p>当前未配置管理限额，仍按各密钥和既有套餐限制执行。</p>}
    <form onSubmit={preview}><fieldset disabled={busy||!page.canWrite||confirm}>
      {rules.map((r,i)=><section key={i} className="rule-row">
        <div className="price-controls">
          <label>规则范围<select value={r.scope} onChange={e=>amend(i,{...blank,scope:e.target.value as QuotaRule['scope']})}>
            {Object.entries(scopes).map(([key,label])=><option key={key} value={key}>{label}</option>)}
          </select></label>
          {r.scope==='account'&&<AccountSelect value={r.target} disabled={!page.canWrite} change={target=>amend(i,{target})}/>}
          {(r.scope==='model'||r.scope==='group')&&<label>{scopes[r.scope]}<select required value={r.target??''} onChange={e=>amend(i,{target:e.target.value||null})}>
            <option value="">请选择</option>{(r.scope==='model'?page.models:page.groups).map(x=><option key={x.id} value={x.id}>{x.label}</option>)}
          </select></label>}
          {page.canWrite&&<button type="button" onClick={()=>setRules(rows=>rows.filter((_,n)=>n!==i))}>移除规则</button>}
        </div>
        <div className="pricing-fields">{metrics.filter(([k])=>k!=='keys'||r.scope!=='model').map(([k,label,max])=>
          <label key={k}>{label}<input type="number" min={1} max={max} step={1} value={r[k]??''}
            onChange={e=>amend(i,{[k]:e.target.value===''?null:e.target.valueAsNumber})} placeholder="不限"/></label>)}</div>
      </section>)}
      {page.canWrite&&<div className="actions">
        <button type="button" disabled={rules.length>=300} onClick={()=>setRules([...rules,blank])}>添加规则</button>
        <button className="primary" type="submit" disabled={!changed}>预览发布</button>
      </div>}
    </fieldset></form>
    {confirm&&<Drawer title="确认发布速率限制与配额" busy={busy} onClose={()=>{setConfirm(false);setError('');}}>
      <form className="panel" onSubmit={publish}>
        <p>发布后立即用于新请求、新建密钥及重新启用密钥。在途请求继续结算。</p>
        {rules.length===0?<p>清除所有管理限额。</p>:<ul>{rules.map(r=><li key={r.scope+':'+r.target}>
          <strong>{scopes[r.scope]} · {targetLabel(r)}</strong>　{metrics.filter(([k])=>r[k]!==null).map(([k,name])=>name+' '+r[k]).join(' · ')}
        </li>)}</ul>}
        <label>变更原因<input name="reason" required minLength={3} maxLength={160}/></label>
        <ActionFeedback busy={busy} error={error}/>
        <div className="actions"><button type="button" disabled={busy} onClick={()=>setConfirm(false)}>取消</button>
          <button type="submit" className="primary" disabled={busy}>确认发布</button></div>
      </form>
    </Drawer>}
  </div>;
}
