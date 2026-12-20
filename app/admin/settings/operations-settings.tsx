'use client';

import {useState,type FormEvent} from 'react';
import type {OpsPage,OpsSettings} from '@/lib/operations';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';
import './pricing.css';

const endpoint='/api/admin/operations';
const amounts={
  welcome:'新用户初始额度（美元）',low:'低余额提醒阈值（美元）',
  invite:'受邀者奖励（美元）',referral:'推荐人奖励（美元）'
} as const;
function display(v:string){
  return (Number(v)/1000000).toFixed(6).replace(/\.?0+$/,'')||'0';
}
function micros(value:string){
  if(!/^\d{1,3}(\.\d{1,6})?$/.test(value))throw Error('金额须为 0 至 100 美元，最多六位小数。');
  const [whole,fraction='']=value.split('.');
  const n=BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0'));
  if(n>100000000n)throw Error('金额须为 0 至 100 美元。');
  return String(n);
}
export function OperationsSettings(){
  const {data,error,refresh}=useData<OpsPage>(endpoint);
  if(error)return <p role="alert">{error} <button onClick={refresh}>重试</button></p>;
  return data?<Editor key={data.version} initial={data}/>:<p role="status">正在读取运营与额度设置…</p>;
}

function Editor({initial}:{initial:OpsPage}){
  const [page,replace]=useState(initial);
  const [mode,setMode]=useState<'usd'|'units'>(initial.settings.units===null?'usd':'units');
  const [confirm,setConfirm]=useState<{action:'publish';settings:OpsSettings}|{action:'purge'}|null>(null);
  const [busy,setBusy]=useState(false),[error,fail]=useState(''),[notice,tell]=useState('');
  const keys=Object.keys(amounts) as (keyof typeof amounts)[];
  const showError=(err:unknown)=>fail(err instanceof Error?err.message:'操作未完成，请重新加载。');
  function preview(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    const values=new FormData(e.currentTarget);
    try{
      const [welcome,low,invite,referral]=keys.map(k=>micros(String(values.get(k))));
      const retentionDays=Number(values.get('retentionDays'))||null;
      const units=mode==='units'?Number(values.get('units')):null;
      fail('');tell('');setConfirm({action:'publish',settings:{welcome,low,invite,referral,units,retentionDays}});
    }catch(e){showError(e);}
  }
  async function save(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(!confirm||busy)return;
    const reason=String(new FormData(e.currentTarget).get('reason')).trim();
    setBusy(true);fail('');
    try{
      const result=await api<{version:number;removed?:number}>(endpoint,{method:'POST',
        body:JSON.stringify({...confirm,expectedVersion:page.version,reason})});
      replace(await api<OpsPage>(endpoint));setConfirm(null);
      tell(confirm.action==='purge'?'已清理 '+(result.removed??0)+' 条过期登录日志。':'运营设置版本 '+result.version+' 已生效。');
    }catch(e){showError(e);}finally{setBusy(false);}
  }
  return <div className="pricing-center">
    <h2>运营与额度设置</h2>
    <p>设置版本 {page.version}{page.canWrite?'':' · 只读'}</p>
    {!confirm&&<ActionFeedback busy={busy} error={error} message={notice}/>}
    <form key={page.version} onSubmit={preview}><fieldset disabled={busy||!page.canWrite||!!confirm}>
      <div className="pricing-fields">{keys.map(k=><label key={k}>{amounts[k]}
        <input name={k} required inputMode="decimal" maxLength={10} defaultValue={display(page.settings[k])}/></label>)}</div>
      <p>金额填 0 可关闭。初始额度仅发给策略生效后注册并首次登录的新用户。奖励随已签发邀请记录，在首次验证登录时发放。</p>
      <div className="price-controls">
        <label>额度展示<select value={mode} onChange={e=>setMode(e.target.value==='units'?'units':'usd')}>
          <option value="usd">美元</option><option value="units">美元与额度单位</option>
        </select></label>
        {mode==='units'&&<label>每美元对应额度单位<input name="units" type="number" min={1} max={1000000} step={1} required defaultValue={page.settings.units??100}/></label>}
        <label>登录日志保留天数<input name="retentionDays" type="number" min={7} max={3650} step={1} placeholder="留空保留全部" defaultValue={page.settings.retentionDays??''}/></label>
      </div>
      {page.canWrite&&<button className="primary" type="submit">预览运营设置</button>}
    </fieldset></form>
    <section>
      <h3>清理登录日志</h3>
      <p>当前保留策略下有 {page.eligible} 条过期登录日志。每次手动清理最多删除 5,000 条。</p>
      {page.canWrite&&<div className="actions">
        <button disabled={busy||!!confirm} onClick={()=>void api<OpsPage>(endpoint).then(replace,showError)}>刷新过期数量</button>
        <button disabled={!page.eligible||busy||!!confirm} onClick={()=>{fail('');tell('');setConfirm({action:'purge'});}}>预览日志清理</button>
      </div>}
    </section>
    {confirm&&<Drawer title={confirm.action==='publish'?'确认运营设置':'确认清理登录日志'} busy={busy} onClose={()=>{setConfirm(null);fail('');}}>
      <form className="panel" onSubmit={save}>
        {confirm.action==='publish'?<>
          <dl>{keys.map(k=><div key={k}><dt>{amounts[k]}</dt><dd>{display(confirm.settings[k])}</dd></div>)}
            <div><dt>每美元额度单位</dt><dd>{confirm.settings.units??'仅展示美元'}</dd></div>
            <div><dt>登录日志保留</dt><dd>{confirm.settings.retentionDays===null?'保留全部':confirm.settings.retentionDays+' 天'}</dd></div>
          </dl>
        </>:<p>将按 {page.settings.retentionDays} 天保留策略清理，当前预计 {Math.min(page.eligible,5000)} 条。仅删除过期登录日志，钱包流水、使用记录、操作审计和安全事件继续保留。</p>}
        <label>变更原因<input name="reason" required minLength={3} maxLength={160}/></label>
        <ActionFeedback busy={busy} error={error}/>
        <div className="actions"><button type="button" disabled={busy} onClick={()=>setConfirm(null)}>取消</button>
          <button type="submit" className="primary" disabled={busy}>{confirm.action==='publish'?'确认发布':'确认清理'}</button></div>
      </form>
    </Drawer>}
  </div>;
}
