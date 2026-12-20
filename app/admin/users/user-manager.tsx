'use client';

import { useState, type FormEvent } from 'react';
import type { AdminUser, AdminUserPage } from '@/lib/admin-users';
import { api, ApiError, money, useData } from '../../console';
import {Drawer} from '../drawer';
import { ActionFeedback, ListPager } from '../list-controls';

const endpoint = '/api/admin/users';
const roleNames = {system_admin:'系统管理员',operator:'运营人员',auditor:'审计员'};
const statuses = {active:'正常',pending:'待验证',suspended:'已停用',auth_blocked:'身份服务已限制',deleted:'已删除'};
type EditKind = 'state'|'role'|'delete'|'profile';

export function UserManager({timeZone}:{timeZone:string}) {
  const [direction,setDirection]=useState<'up'|'down'|'any'>('any');
  const [compact,toggle]=useState(false);
  const [more,expand]=useState('');
  const groups=useData<{groups:{name:string;code:string}[]}>('/api/admin/models');
  const [filters,setFilters] = useState({search:'',status:'',group:''});
  const [cursors,setCursors] = useState<string[]>([]);
  const [editor,setEditor] = useState<{kind:EditKind;user:AdminUser}|null>(null);
  const [inviting,setInviting] = useState(false);
  const [inviteEmail,setInviteEmail] = useState('');
  const [operationId,setOperationId] = useState('');
  const [inviteLink,setInviteLink] = useState('');
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const query = new URLSearchParams();
  if(filters.group)query.set('group',filters.group);
  if (filters.search) query.set('search',filters.search);
  if (filters.status) query.set('status',filters.status);
  const cursor = cursors.at(-1);
  if (cursor) query.set('cursor',cursor);
  const users = useData<AdminUserPage>(endpoint+'?'+query);
  const data = users.error ? undefined : users.data;

  function filter(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setFilters({search:String(fields.get('search')).trim(),status:String(fields.get('status')),group:String(fields.get('group')||'')});
    setCursors([]); setEditor(null);
  }

  function clearInvite() {
    setInviting(false); setInviteEmail(''); setOperationId(''); setInviteLink('');
  }

  function openEditor(kind:EditKind,user:AdminUser,direction:'up'|'down'|'any'='any') {
    setDirection(direction);
    clearInvite(); setEditor({kind,user}); setError(''); setNotice('');
  }

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true); setError(''); setNotice('');
    try {
      if (editor) {
        const {kind,user} = editor;
        if(kind==='profile'){
          await api('/api/admin/directory',{method:'POST',body:JSON.stringify({kind:'profile',name:user.id,expected:user.profileRevision,
            body:{username:fields.get('username'),displayName:fields.get('displayName'),note:fields.get('note')}})});
          setEditor(null);setNotice('用户资料已更新。');return;
        }
        if(kind==='role'&&direction==='up'&&!Object.keys(roleNames).includes(String(fields.get('role')))){
          setError('请选择目标角色。');return;
        }
        const reason = fields.get('reason');
        const payload = kind==='state' ? {suspended:!user.suspended,expectedRevision:user.revision,reason}
          : kind==='role' ? {role:fields.get('role') || null,expectedRole:user.role,reason}
          : {confirmation:fields.get('confirmation'),expectedRevision:user.revision,expectedRole:user.role,reason};
        await api(endpoint+'/'+user.id+'/'+kind,{method:'POST',body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)});
        setEditor(null); setNotice(kind==='delete' ? '该 OpenToken 账号已删除。' : '用户变更已保存。');
      } else if (inviting) {
        const id = operationId || crypto.randomUUID();
        const referrerId=String(fields.get('referrerId')??'').trim()||undefined;
        setOperationId(id);
        const username=String(fields.get('username')??'').trim(),displayName=String(fields.get('displayName')??'').trim(),note=String(fields.get('note')??'').trim();
        if(!username&&(displayName||note)){setError('请先填写用户名。');setOperationId('');return;}
        const result = await api<{link:string;profilePending?:boolean;rewardPending?:boolean;mail?:'sent'|'failed'|'manual'}>(endpoint+'/invitations',{
          method:'POST',body:JSON.stringify({email:inviteEmail,operationId:id,referrerId,profile:username?{username,displayName,note}:undefined}),signal:AbortSignal.timeout(18000),
        });
        setInviteLink(result.link);
        const mailNotice=result.mail==='sent'?' 邀请邮件已提交发送。':result.mail==='failed'?' 邮件未发出，可私下分享链接。':'';
        setNotice((result.rewardPending?'邀请链接已签发，推荐奖励未登记。':result.profilePending?'邀请链接已签发，资料未保存，请在用户列表编辑。':'邀请链接已签发。')+mailNotice);
      }
    } catch (failure) {
      if (failure instanceof ApiError) {
        if (['user_state_changed','user_role_changed','user_deleted'].includes(failure.code ?? '')) setEditor(null);
        if (failure.code==='invite_failed') setOperationId('');
        setError(failure.requestId ? failure.message+' 请求编号 '+failure.requestId : failure.message);
      } else {
        setError('结果暂未确认，请核对当前状态。');
      }
    } finally {
      setBusy(false); users.refresh();
    }
  }

  return <>
    <section className="panel">
      <div className="tool-row"><h1>用户管理</h1><button className="push" aria-pressed={compact} onClick={()=>toggle(!compact)}>紧凑列表</button></div>
      <form className="filters directory-query" onSubmit={filter} onReset={()=>{setFilters({search:'',status:'',group:''});setCursors([]);setEditor(null);}}>
        {(data?.canWrite||data?.canInvite) && <button type="button" className="primary" disabled={busy} onClick={()=>{
          setEditor(null);setInviting(true);setError('');setNotice('');
        }}>添加用户</button>}
        <input name="search" aria-label="用户搜索" placeholder={data?.canWrite?'ID、用户名、显示名称或邮箱前缀':'用户 ID'} maxLength={254}/>
        {data?.canWrite&&<select name="group" aria-label="选择分组"><option value="">选择分组</option>
          {groups.data?.groups.map(g=><option key={g.code} value={g.code}>{g.name} · {g.code}</option>)}</select>}
        <select name="status" aria-label="账号状态"><option value="">在册账号</option>
          {Object.entries(statuses).filter(([value])=>value!=='deleted' || data?.canWrite || filters.status==='deleted')
            .map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </select>
        <button disabled={busy}>查询</button>
        <button type="reset" disabled={busy}>重置</button>
        <button type="button" disabled={busy} onClick={users.refresh}>刷新</button>

      </form>
      {data && !data.canInvite && <p>此环境尚未配置邀请服务。</p>}
      {users.error && <p className="error" role="alert">{users.error}</p>}
      {!data && !users.error && <p role="status">正在读取用户…</p>}
      {data?.items.length===0 && <p className="list-empty">{filters.search || filters.status?'没有符合条件的用户，可重置筛选。':'暂无在册用户。'}</p>}
      {!!data?.items.length && <div className="table-wrap"><table className={'phone-records directory-table '+(compact?'compact':'')} aria-label="用户列表">
        <thead><tr>{['ID','用户名','邮箱','状态',...(data.canWrite?['剩余额度 / 总额度','分组']:[]),'角色','注册时间',...(data.canWrite?['操作']:[])].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{data.items.map(user=>{
          const self=data.actorId===user.id;
          const wallet=user.wallet;
          return <tr key={user.id}>
          <td data-label="ID"><button title={user.id} aria-label={'复制用户 ID '+user.id} onClick={async()=>{
            try{await navigator.clipboard.writeText(user.id);setNotice('用户 ID 已复制。');}catch{setNotice(user.id);}
          }}>{user.id.slice(0,8)} ⧉</button></td>
          <td data-label="用户名"><strong>{user.profile?.username||user.email?.split('@')[0]||'—'}</strong><br/>{user.profile?.displayName}</td>
          <td data-label="邮箱">{user.email??'—'}</td>
          <td data-label="状态"><span className={'tag '+(user.status==='active'?'ok':'off')}>{user.status==='active'?'已启用':statuses[user.status]}</span>
            {user.deletedAt&&<p>{new Date(user.deletedAt).toLocaleString('zh-CN',{timeZone})}</p>}</td>
          {data.canWrite&&<>
            <td data-label="剩余额度 / 总额度">{wallet?<details><summary>{money(wallet.balanceMicros)} / {money(String(BigInt(wallet.balanceMicros)+BigInt(user.spentMicros??'0')))}</summary>
              <p>总额按余额加累计实扣显示。用量预占 {money(wallet.heldMicros)}，退款冻结 {money(wallet.refundHeldMicros)}。</p></details>:'尚未开户'}</td>
            <td data-label="密钥分组">{user.groups?.length?user.groups.map(g=><span key={g} className="tag">{g}</span>):'—'}</td>
          </>}
          <td data-label="角色"><span className="tag">{user.role?roleNames[user.role]:'普通用户'}</span></td>
          <td data-label="注册时间">{user.createdAt?new Date(user.createdAt).toLocaleString('zh-CN',{timeZone}):'—'}</td>
          {data.canWrite&&<td className="record-wide" data-label="操作">{user.status==='deleted'?'已归档':<>
            <button disabled={busy||!!inviteLink||self||user.status==='auth_blocked'} onClick={()=>openEditor('state',user)}>{user.suspended?'启用':'禁用'}</button>
            <button disabled={busy||!!inviteLink} onClick={()=>openEditor('profile',user)}>编辑</button>
            <button disabled={busy||!!inviteLink||self||user.status!=='active'||user.role==='system_admin'} onClick={()=>openEditor('role',user,'up')}>提升</button>
            <button disabled={busy||!!inviteLink||self||!user.role} onClick={()=>openEditor('role',user,'down')}>降级</button>
            <button aria-label="更多" aria-expanded={more===user.id} onClick={()=>expand(more===user.id?'':user.id)}>•••</button>
            {more===user.id&&<div><button disabled={self||busy||!!inviteLink} onClick={()=>openEditor('role',user)}>变更角色</button>
              <a href={'/admin/model-discount?user='+user.id}>模型折扣</a>
              <button className="danger" disabled={self||busy||!!inviteLink} onClick={()=>openEditor('delete',user)}>删除</button></div>}
          </>}</td>}
        </tr>;})}</tbody>
      </table></div>}
      <ListPager page={cursors.length+1} count={data?.items.length} disabled={busy}
        onPrevious={cursor?()=>{setCursors(cursors.slice(0,-1));setEditor(null);}:undefined}
        onNext={data?.nextCursor?()=>{setCursors([...cursors,data.nextCursor!]);setEditor(null);}:undefined}/>
    </section>
    {!editor && !inviting && <ActionFeedback busy={busy} message={notice} error={error}/>}
    {data?.canWrite && editor && <Drawer directory badge="编辑" title="编辑用户" busy={busy} onClose={()=>setEditor(null)}><form className="panel" key={editor.kind+editor.user.id} onSubmit={submit}>
      {editor.kind==='profile'?<section><h2>用户信息</h2><p>{editor.user.email}</p>
        <label>用户名<input name="username" required maxLength={64} defaultValue={editor.user.profile?.username??''} placeholder="字母、汉字、数字、点、下划线或连字符"/></label>
        <label>显示名称<input name="displayName" maxLength={160} defaultValue={editor.user.profile?.displayName??''}/></label>
        <label>备注<textarea name="note" rows={4} maxLength={500} defaultValue={editor.user.profile?.note??''} placeholder="请输入备注（仅管理员可见）"/></label>
        <ActionFeedback busy={busy} error={error}/><div className="actions"><button className="primary" disabled={busy}>提交</button>
        <button type="button" disabled={busy} onClick={()=>setEditor(null)}>取消</button></div>
      </section>:<><h2>{editor.kind==='delete' ? '删除 OpenToken 账号' : editor.kind==='role' ? direction==='up'?'提升用户':direction==='down'?'降级用户':'变更后台角色'
        : editor.user.suspended ? '恢复账号' : '停用账号'}</h2>
      <p>{editor.user.email ?? editor.user.id}</p><ActionFeedback busy={busy} error={error}/>
      <fieldset disabled={busy}>
        {editor.kind==='role' && <label>后台角色<select name="role" defaultValue={direction==='up'?'__select__':direction==='down'?'':editor.user.role??''}>
          {direction==='up'&&<option disabled value="__select__">请选择目标角色</option>}
          {direction!=='up'&&<option value="">普通用户</option>}
          {Object.entries(roleNames).map(([role,name])=><option key={role} value={role}
            disabled={editor.user.status!=='active'||(direction==='up'&&!!editor.user.role&&role!=='system_admin')||(direction==='down'&&(role==='system_admin'||editor.user.role!=='system_admin'))}>{name}</option>)}
        </select></label>}
        {editor.kind==='state' && <p>{editor.user.suspended
          ? '用户可重新登录，原来有效的 API 密钥将恢复。'
          : '控制台和 API 将停止接收此账号的新请求。已受理的调用仍会结算。'}</p>}
        {editor.kind==='delete' && <>
          <p className="error">删除后无法恢复，API 密钥与后台角色将撤销。钱包、订单和历史账单会保留。</p>
          <p>目标用户 ID <code>{editor.user.id}</code></p>
          <label>输入目标用户 ID 确认删除<input name="confirmation" required maxLength={36} autoComplete="off" spellCheck={false}/></label>
        </>}
        <label>变更原因<input name="reason" required minLength={3} maxLength={160}/></label>
        <div className="actions"><button className={editor.kind==='delete'?'danger':'primary'}>
          {editor.kind==='delete'?'确认删除':'确认变更'}</button><button type="button" onClick={()=>setEditor(null)}>取消</button></div>
      </fieldset></>}
    </form></Drawer>}
    {data && inviting && <Drawer directory badge="新建" title="添加用户" busy={busy} onClose={clearInvite}><section className="panel">
      <ActionFeedback busy={busy} error={error} message={notice}/>
      <h2>用户信息</h2><p>使用 Supabase 邀请新用户，用户通过链接自行设置密码。</p>
      {!data.canInvite && <p className="tip">本地环境未连接 Supabase 邀请服务，无法签发邀请。</p>}
      {inviteLink ? <>
        <p>链接只显示一次。请通过私密渠道交给收件人，关闭后无法再次查看。</p>
        <label>邀请链接<input readOnly value={inviteLink} onFocus={event=>event.currentTarget.select()}/></label>
        <div className="actions"><button onClick={async()=>{
          try { await navigator.clipboard.writeText(inviteLink); setNotice('链接已复制。'); }
          catch { setError('复制未完成，请手动选中并复制链接。'); }
        }}>复制链接</button><button onClick={clearInvite}>关闭</button></div>
      </> : <form onSubmit={submit}>
        {data.canWrite&&<>
          <label>用户名<input name="username" maxLength={64} placeholder="仅含字母、汉字、数字、点、下划线或连字符"/></label>
          <label>推荐人账号 ID（可选）<input name="referrerId" maxLength={36} placeholder="从用户列表复制账号 ID"/></label>
          <label>显示名称<input name="displayName" maxLength={160} placeholder="请输入显示名称"/></label>
          <label>备注<textarea name="note" rows={3} maxLength={500} placeholder="请输入备注（仅管理员可见）"/></label></>}
        <label>收件邮箱<input type="email" required maxLength={254} disabled={busy} value={inviteEmail}
          onChange={event=>{setInviteEmail(event.target.value);setOperationId('');}}/></label>
        {operationId && <p>邀请编号 <code>{operationId}</code></p>}
        <div className="actions"><button className="primary" disabled={busy||!data.canInvite}>{operationId?'核对邀请':'签发链接'}</button>
          <button type="button" disabled={busy} onClick={clearInvite}>取消</button></div>
      </form>}
    </section></Drawer>}
  </>;
}
