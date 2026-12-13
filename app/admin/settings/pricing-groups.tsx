import {useState} from 'react';
import type {PricingPage,Policy} from '@/lib/admin-pricing';
import type {AdminUserPage} from '@/lib/admin-users';
import {useData} from '../../console';
import {multiplier} from '@/lib/pricing-preview';
import type {Propose} from './pricing-settings';

const tabs=['分组管理','自动分组','用户分组','特殊倍率与可用分组','分组 JSON 设置'];
const factor=(v:number|null)=>v===null?'':String(v/10000);
const optional=(s:string)=>s.trim()?multiplier(s):null;

function Members({members,set,options}:{members:Policy['members'];set:(m:Policy['members'])=>void;options:React.ReactNode}){
  const [search,query]=useState('');
  const users=useData<AdminUserPage>('/api/admin/users?limit=50'+(search.trim()?'&search='+encodeURIComponent(search.trim()):''));
  return <>
    <p>为用户指定身份分组，用于匹配特殊规则。现有密钥仍归属于创建时的计费分组。</p>
    <form className="price-controls" onSubmit={e=>{
      e.preventDefault();const f=new FormData(e.currentTarget),id=String(f.get('user'));
      set([...members.filter(m=>m.id!==id),{id,group:String(f.get('group'))}]);
    }}>
      <label>用户搜索<input type="search" value={search} onChange={e=>query(e.target.value)} placeholder="用户名、邮箱前缀或 ID"/></label>
      <label>选择用户<select name="user" required><option value="">请选择</option>
        {users.data?.items.filter(u=>u.status!=='deleted').map(u=><option key={u.id} value={u.id}>{u.email||u.id}</option>)}</select></label>
      <label>身份分组<select name="group">{options}</select></label>
      <button>分配分组</button>
    </form>
    {users.error&&<p role="alert">{users.error}</p>}
    {members.map(m=><div className="price-controls" key={m.id}>
      <span>{users.data?.items.find(u=>u.id===m.id)?.email||m.id}</span><strong>{m.group}</strong>
      <button onClick={()=>set(members.filter(row=>row!==m))}>移除</button>
    </div>)}
  </>;
}

export function GroupPolicy({page,propose}:{page:PricingPage;propose:Propose}){
  const [tab,show]=useState(0),[auto,toggle]=useState(page.policy.auto);
  const [groups,set]=useState(()=>page.groups.map((g,i)=>{
    const saved=page.policy.groups.find(x=>x.group===g.code);
    return {...g,description:saved?.description??'',selectable:saved?.selectable??true,ratio:factor(saved?.bps??null),priority:saved?.priority??i+1};
  }).sort((a,b)=>a.priority-b.priority));
  const [rules,adjust]=useState(page.policy.rules.map(r=>({...r,ratio:factor(r.bps)})));
  const [members,assign]=useState(page.policy.members);
  const [raw,input]=useState(''),[error,fail]=useState('');
  const options=groups.map(g=><option value={g.code} key={g.code}>{g.name} · {g.code}</option>);
  function shift(index:number,by:number){
    const copy=[...groups];copy.splice(index+by,0,...copy.splice(index,1));set(copy);
  }
  function policy():Policy{
    const seen=new Set<string>();
    return {auto,members,tools:page.policy.tools,groups:groups.map((g,i)=>({group:g.code,description:g.description.trim(),
      selectable:g.selectable,bps:optional(g.ratio),priority:i+1})),rules:rules.map(r=>{
        const key=r.from+' '+r.to;
        if(!r.from||!r.to||seen.has(key)||(!r.ratio&&r.allowed===null))throw Error('请检查重复规则、未选分组或空规则。');
        seen.add(key);return {from:r.from,to:r.to,bps:optional(r.ratio),allowed:r.allowed};
      })};
  }
  function submit(){
    try{
      const draft=policy();
      fail('');
      propose({title:'分组相关设置',body:{policy:draft},lines:[
        '自动选择首个可用分组'+(draft.auto?'已开启':'已关闭')+'。共 '+members.length+' 个身份绑定。',
        ...draft.groups.map(g=>g.group+' · '+(g.selectable?'可选':'禁止使用')+' · '+(g.bps===null?'沿用模型倍率':g.bps/10000+'×')),
        ...draft.rules.map(r=>r.from+' → '+r.to+' · '+(r.allowed===null?'沿用可用性':r.allowed?'开放':'禁止')+' · '+(r.bps===null?'继承倍率':r.bps/10000+'×')),
        '取消可用性会阻止该分组已有密钥的新请求，已在途请求继续按原价格结算。'
      ]});
    }catch(e){fail((e as Error).message);}
  }
  return <section>
    <div className="price-tabs">{tabs.map((t,i)=><button key={t} aria-pressed={i===tab} onClick={()=>{
      if(i===4)input(JSON.stringify(Object.fromEntries(groups.map(g=>[g.code,{ratio:g.ratio,selectable:g.selectable,description:g.description}])),null,2));
      fail('');show(i);
    }}>{t}</button>)}</div>
    <p className="price-note">按个人模型折扣、特殊倍率、分组倍率、模型倍率的顺序取首个有效值，不相乘。分组停用优先于所有可用规则。</p>
    <fieldset disabled={!page.canWrite}>
      {tab===0&&<>
        <details><summary>添加分组</summary>
          <form className="price-controls" onSubmit={e=>{
            e.preventDefault();const f=new FormData(e.currentTarget);const code=String(f.get('code')),name=String(f.get('name'));
            propose({title:'添加分组',lines:[name+' · '+code+'，新分组默认停用。'],body:{operation:'group-create',payload:{code,name}}});
          }}><label>分组代号<input name="code" required maxLength={40} pattern="[a-z0-9][a-z0-9\-]*"/></label>
          <label>分组名称<input name="name" required maxLength={80}/></label><button>创建分组</button></form>
        </details>
        <p className="muted">新建、改名和启停单独提交，确认后会重新加载规则。请先发布未保存的定价修改。</p>
        {groups.map((g,i)=><div className="price-controls rule-row" key={g.code}>
          <strong>{g.name} <small>{g.code}</small></strong>
          <label>分组倍率<input inputMode="decimal" placeholder="继承模型" value={g.ratio} onChange={e=>set(groups.map((v,j)=>i===j?{...v,ratio:e.target.value}:v))}/></label>
          <label>分组描述<input value={g.description} maxLength={120} onChange={e=>set(groups.map((v,j)=>i===j?{...v,description:e.target.value}:v))}/></label>
          <label><input type="checkbox" checked={g.selectable} onChange={e=>set(groups.map((v,j)=>i===j?{...v,selectable:e.target.checked}:v))}/>用户可选</label>
          <button onClick={()=>propose({title:g.enabled?'停用分组':'启用分组',lines:[g.name+' · '+g.code,g.enabled?'已有密钥也将暂停使用。':'有有效路由和费率的模型将可使用。'],
            body:{operation:'group-state',payload:{code:g.code,enabled:!g.enabled}}})}>{g.enabled?'停用':'启用'}</button>
          <details><summary>改名</summary><form onSubmit={e=>{e.preventDefault();const name=String(new FormData(e.currentTarget).get('name'));
            propose({title:'重命名分组',lines:[g.name+' → '+name],body:{operation:'group-rename',payload:{code:g.code,name}}});}}>
            <label>新名称<input name="name" required maxLength={80} defaultValue={g.name}/></label><button>提交名称</button>
          </form></details>
        </div>)}
      </>}
      {tab===1&&<>
        <label><input type="checkbox" checked={auto} onChange={e=>toggle(e.target.checked)}/>默认优先选择首个可用分组</label>
        <p>新建密钥时，按此顺序预选可用分组。明确选定的模型分组优先。密钥创建后固定分组，调用时不会跨组切换。</p>
        {groups.map((g,i)=><div className="price-controls rule-row" key={g.code}><strong>{i+1}　{g.name}</strong>
          <button disabled={!i} onClick={()=>shift(i,-1)}>上移</button><button disabled={i===groups.length-1} onClick={()=>shift(i,1)}>下移</button></div>)}
      </>}
      {tab===2&&(page.canWrite?<Members members={members} set={assign} options={options}/>:<p>身份分配仅系统管理员可见。</p>)}
      {tab===3&&<>
        {rules.map((r,i)=>{
          const patch=(v:Partial<typeof r>)=>adjust(rules.map((row,j)=>i===j?{...row,...v}:row));
          return <div className="price-controls rule-row" key={i}>
            <label>用户分组<select value={r.from} onChange={e=>patch({from:e.target.value})}><option value="">请选择</option>{options}</select></label>
            <label>使用分组<select value={r.to} onChange={e=>patch({to:e.target.value})}><option value="">请选择</option>{options}</select></label>
            <label>特殊倍率<input value={r.ratio} placeholder="继承" onChange={e=>patch({ratio:e.target.value})}/></label>
            <label>可用分组<select value={String(r.allowed)} onChange={e=>patch({allowed:e.target.value==='null'?null:e.target.value==='true'})}>
              <option value="null">沿用默认</option><option value="true">额外开放</option><option value="false">移除权限</option></select></label>
            <button onClick={()=>adjust(rules.filter((_,j)=>i!==j))}>删除规则</button>
          </div>;
        })}
        <button onClick={()=>adjust([...rules,{from:'',to:'',bps:null,ratio:'',allowed:null}])}>添加分组规则</button>
      </>}
      {tab===4&&<><label>分组 JSON<textarea rows={10} value={raw} onChange={e=>input(e.target.value)}/></label>
        <button onClick={()=>{try{
          const rows=JSON.parse(raw);
          if(Object.keys(rows).length!==groups.length)throw Error();
          set(groups.map(g=>{
            const r=rows[g.code];
            if(typeof r.selectable!=='boolean'||typeof r.description!=='string'||r.description.length>120)throw Error();
            optional(String(r.ratio));return {...g,ratio:String(r.ratio),selectable:r.selectable,description:r.description};
          }));fail('');show(0);
        }catch{fail('请保留现有分组代号，检查倍率、可选状态和描述。');}}}>载入分组管理</button></>}
      {error&&<p role="alert">{error}</p>}
      {tab!==4&&page.canWrite&&<button className="primary" onClick={submit}>保存分组相关设置</button>}
    </fieldset>
    <details><summary>分组与工具定价发布记录</summary>
      {page.history.map(v=><p key={v.version}>v{v.version} · {new Date(v.createdAt).toLocaleString('zh-CN')}</p>)}</details>
  </section>;
}
