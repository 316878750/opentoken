'use client';

import {useState,type FormEvent} from 'react';
import type {RegistrationPage,RegistrationSettings as Policy} from '@/lib/registration';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';

const endpoint='/api/admin/registration';

export function RegistrationSettings(){
  const resource=useData<RegistrationPage>(endpoint);
  const [draft,setDraft]=useState<{mode:Policy['mode'];domains:string;inviteEmail:boolean}|null>(null);
  const [pending,setPending]=useState<{settings:Policy;expectedVersion:number}|null>(null);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const page=resource.data;
  if(!page)return <ActionFeedback busy={!resource.error} error={resource.error}/>;
  const fields=draft??{...page.settings,domains:page.settings.domains.join('\n')};
  const configured=page.mailConfigured&&page.invitesConfigured;
  function preview(event:FormEvent){
    event.preventDefault();
    setError('');setNotice('');
    const domains=[...new Set(fields.domains.split(/\s+/).filter(Boolean).map(domain=>domain.toLowerCase()))];
    if(fields.mode==='public'||fields.inviteEmail){
      if(!configured){setError('请先配置 Supabase 邀请和邮件服务。');return;}
    }
    setPending({expectedVersion:page!.version,settings:{...fields,domains}});
  }
  async function publish(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!pending||busy)return;
    const reason=new FormData(event.currentTarget).get('reason');
    setBusy(true);setError('');
    try{
      const result=await api<{version:number}>(endpoint,{method:'POST',body:JSON.stringify({...pending,reason})});
      setPending(null);setDraft(null);resource.refresh();setNotice('注册设置版本 '+result.version+' 已生效。');
    }catch(e){setError(e instanceof Error?e.message:'保存结果未确认，请重新加载。');resource.refresh();}
    finally{setBusy(false);}
  }
  return <section aria-label="注册与系统设置">
    <p>当前版本 {page.version} · 发信服务{page.mailConfigured?'已配置':'未配置'} · Supabase 邀请{page.invitesConfigured?'已配置':'未配置'}</p>
    <p className="muted">设置仅用于新的注册和邀请申请。已有账号（含管理员）仍可登录，已签发的有效链接可继续使用。</p>
    <form onSubmit={preview}>
      <fieldset disabled={!page.canWrite||busy}>
        <label>注册方式<select value={fields.mode} onChange={e=>setDraft({...fields,mode:e.target.value as Policy['mode']})}>
          <option value="invite">关闭自助注册，仅管理员邀请</option>
          <option value="public">开启自助注册，必须验证邮箱</option>
        </select></label>
        <label>邮箱域名白名单<textarea value={fields.domains} maxLength={10240} rows={4} onChange={e=>setDraft({...fields,domains:e.target.value})}/></label>
        <p className="muted">每行一个域名，例如 example.com。名单为空时允许任意邮箱域名。子域名须单独填写。</p>
        <label><input type="checkbox" checked={fields.inviteEmail} onChange={e=>setDraft({...fields,inviteEmail:e.target.checked})}/> 自动发送管理员邀请邮件</label>
      </fieldset>
      {page.canWrite&&<div className="tool-row">
        <button className="primary" disabled={busy}>预览注册设置</button>
        <button type="button" disabled={busy} onClick={()=>{setDraft(null);setError('');setNotice('');resource.refresh();}}>重新加载注册设置</button>
      </div>}
    </form>
    {!pending&&<ActionFeedback busy={busy} error={error||resource.error} message={notice}/>}
    {pending&&<Drawer title="确认注册设置" busy={busy} onClose={()=>{setPending(null);setError('');}}>
      <form className="panel" onSubmit={publish}>
        <p>{pending.settings.mode==='public'?'开启自助注册并验证邮箱':'关闭自助注册，仅管理员邀请'}</p>
        <p>允许域名 {pending.settings.domains.join('、')||'不限'} · 邀请邮件 {pending.settings.inviteEmail?'自动发送':'手动分享链接'}</p>
        <label>变更原因<input name="reason" required minLength={3} maxLength={160} disabled={busy}/></label>
        <button disabled={busy} className="primary">发布注册设置</button>
        <ActionFeedback busy={busy} error={error}/>
      </form>
    </Drawer>}
  </section>;
}
