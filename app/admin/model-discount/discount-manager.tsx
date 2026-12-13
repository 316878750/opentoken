'use client';
import {useState,useRef,useEffect,type FormEvent} from 'react';
import type {Discount} from '@/lib/admin-directory';
import type {AdminModelCatalog} from '@/lib/admin-models';
import type {AdminUserPage} from '@/lib/admin-users';
import {api,ApiError,useData} from '../../console';
import {ListPager,ActionFeedback} from '../list-controls';

type Edit={kind:'create'}|{kind:'edit'|'delete';item:Discount};
export function DiscountManager({timeZone}:{timeZone:string}){
  const list=useData<{items:Discount[];canWrite:boolean}>('/api/admin/discounts');
  const models=useData<AdminModelCatalog>('/api/admin/models');
  const [compact,toggle]=useState(false),[page,go]=useState(1);
  const [where,filter]=useState({user:'',model:''});
  useEffect(()=>{
    const id=new URLSearchParams(location.search).get('user');
    if(id)filter({user:id,model:''});
  },[]);
  const [edit,open]=useState<Edit|null>(null);
  const [error,fail]=useState(''),[busy,wait]=useState(false),[message,tell]=useState('');
  const [q,query]=useState(''),[target,setTarget]=useState(''),[code,select]=useState('');
  const users=useData<AdminUserPage>('/api/admin/users?limit=50'+(q.trim()?'&search='+encodeURIComponent(q.trim()):''));
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(edit)dialog.current?.showModal();},[edit]);
  const items=(list.data?.items??[]).filter(d=>(d.username+' '+d.userId).toLowerCase().includes(where.user)&&d.model.toLowerCase().includes(where.model));
  const current=Math.min(page,Math.max(1,Math.ceil(items.length/10)));
  const format=(s:string)=>new Date(s).toLocaleString('zh-CN',{timeZone,hour12:false});
  const row=edit&&edit.kind!=='create'?edit.item:null;
  const start=(state:Edit)=>{fail('');tell('');query('');setTarget('');select('');open(state);};
  async function save(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!edit||busy)return;
    const percent=Math.round(Number(new FormData(e.currentTarget).get('ratio'))*100);
    wait(true);fail('');
    try{
      await api('/api/admin/directory',{method:'POST',body:JSON.stringify({kind:'discount',target:row?.userId??target,
        name:row?.model??code,expected:row?.revision??null,body:edit.kind==='delete'?null:{percent}})});
      tell(edit.kind==='delete'?'已删除，后续请求恢复分组价。':'模型折扣已保存。');open(null);go(1);
    }catch(e){fail(e instanceof ApiError?e.message:'结果待确认，请刷新核对。');}finally{wait(false);list.refresh();}
  }
  return <section className="panel">
    <div className="tool-row"><h1>模型折扣</h1><button className="push" aria-pressed={compact} onClick={()=>toggle(!compact)}>紧凑列表</button></div>
    <form className="filters directory-query" onSubmit={e=>{
      e.preventDefault();const f=new FormData(e.currentTarget);
      filter({user:String(f.get('user')).trim().toLowerCase(),model:String(f.get('model')).trim().toLowerCase()});go(1);
    }} onReset={()=>{filter({user:'',model:''});go(1);}}>
      {list.data?.canWrite&&<button className="primary" type="button" onClick={()=>start({kind:'create'})}>添加模型折扣</button>}
      <input placeholder="用户名" name="user" aria-label="用户名" key={where.user} defaultValue={where.user}/><input placeholder="模型" name="model" aria-label="模型"/>
      <button>查询</button><button type="reset">重置</button>
    </form>
    <ActionFeedback busy={false} error={list.error??''} message={message}/>
    <div className="table-wrap"><table className={'phone-records '+(compact?'compact':'')} aria-label="模型折扣列表">
      <thead><tr>{['用户名','模型','倍率','创建时间','更新时间','操作'].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{items.slice(current*10-10,current*10).map(d=><tr key={d.revision}>
        <td data-label="用户名">{d.username}</td><td data-label="模型">{d.model}</td><td data-label="倍率"><span className="tag">{(d.percent/100).toFixed(2)}x</span></td>
        <td data-label="创建时间">{format(d.createdAt)}</td><td data-label="更新时间">{format(d.updatedAt)}</td>
        <td data-label="操作">{list.data?.canWrite?<><button onClick={()=>start({kind:'edit',item:d})}>编辑</button>
          <button className="danger" onClick={()=>start({kind:'delete',item:d})}>删除</button></>:'只读'}</td>
      </tr>)}</tbody>
    </table></div>
    {list.data&&!items.length&&<p className="list-empty">暂无模型折扣</p>}
    <ListPager page={current} count={items.slice(current*10-10,current*10).length} onPrevious={current>1?()=>go(current-1):undefined} onNext={items.length>current*10?()=>go(current+1):undefined}/>
    {edit&&<dialog className="directory-modal" aria-label="模型折扣设置" ref={dialog} onCancel={e=>{e.preventDefault();if(!busy)open(null);}}>
      <form onSubmit={save}>
        <h2>{{create:'添加',edit:'编辑',delete:'删除'}[edit.kind]}模型折扣</h2>
        {row?<p>{row.username} · {row.model}</p>:<>
          <label>用户<input type="search" placeholder="按用户名、显示名称、邮箱前缀或 ID 查找" value={q} onChange={e=>{query(e.target.value);setTarget('');}}/></label>
          <select aria-label="选择用户" required value={target} onChange={e=>setTarget(e.target.value)}>
            <option value="">选择用户</option>{users.data?.items.map(u=><option key={u.id} value={u.id}>{u.profile?.username} {u.email??u.id}</option>)}
          </select>
          <label>模型<select required value={code} onChange={e=>select(e.target.value)}><option value="">选择模型</option>
            {models.data?.models.map(m=><option key={m.code}>{m.code}</option>)}</select></label>
          {(users.error||models.error)&&<p className="error">{users.error||models.error}</p>}
        </>}
        {edit.kind==='delete'?<p>确认删除该用户的模型折扣？新请求将恢复分组价。</p>:<>
          <label>倍率<input name="ratio" type="number" defaultValue={((row?.percent??100)/100).toFixed(2)} required min="0.01" max="1" step="0.01"/></label>
          <p className="muted">个人倍率替代分组倍率。只影响该用户使用此模型的新请求。</p>
        </>}
        <ActionFeedback error={error} busy={busy}/>
        <div className="actions"><button type="button" disabled={busy} onClick={()=>open(null)}>取消</button>
          <button disabled={busy} className={edit.kind==='delete'?'danger':'primary'}>{edit.kind==='delete'?'确认':'保存'}</button></div>
      </form>
    </dialog>}
  </section>;
}
