'use client';
import {useState,type FormEvent} from 'react';
import type {Display,Entry} from '@/lib/admin-directory';
import {isEndpointPath} from '@/lib/display-endpoints';
import {api,ApiError} from '../../console';
import {Drawer} from '../drawer';

const endpointHint='请填写 /v1/ 路径或 https:// 完整接入地址。';
const jsonHint='请检查端点 JSON 格式。';
class FormError extends Error {}

export type Mode={kind:Entry['kind'];item?:Entry;name?:string;remove?:boolean};
export function defaults():Display{
  return {match:'精确',icon:'',description:'',provider:'',offer:'',tags:'',types:'',input:'',output:'',context:'',spec:'',
    maxInput:'',maxOutput:'',maxReasoning:'',released:'',vendor:'',endpoints:{},enabled:true,featured:false,sync:true,weight:0};
}
export function writeEntry(kind:Entry['kind'],name:string,body:object|null,item?:Entry){
  return api('/api/admin/directory',{method:'POST',body:JSON.stringify({kind,name,body,expected:item?.revision??null})});
}
const fields={provider:'推理服务供应商',offer:'优惠信息',tags:'标签',types:'模型类型',input:'输入',output:'输出',context:'上下文',spec:'规格',
  maxInput:'最大输入Token长度',maxOutput:'最大输出Token长度',maxReasoning:'最大思考内容Token长度',released:'发布日期'} as const;
const nouns={vendor:'供应商',model:'模型',preset:'预填组'};
type Endpoint=[string,Display['endpoints'][string]];
export function DisplayEditor({mode,entries,close,done}:{mode:Mode;entries:Entry[];close:()=>void;done:()=>void}){
  const {item,kind,remove}=mode;
  const [name,rename]=useState(item?.name??mode.name??'');
  const [form,update]=useState({...defaults(),featured:!!mode.name,...item?.body});
  const [pairs,change]=useState<Endpoint[]>(Object.entries(form.endpoints));
  const [json,setJson]=useState<string|null>(null);
  const [error,fail]=useState(''),[busy,wait]=useState(false);
  const noun=nouns[kind];
  function apply(raw:string){
    let obj:unknown;
    try{obj=JSON.parse(raw);}catch{throw new FormError(jsonHint);}
    if(!obj||Array.isArray(obj)||typeof obj!=='object')throw new FormError(jsonHint);
    const result=Object.entries(obj) as Endpoint[];
    if(result.some(([key,v])=>!key||!v||typeof v.path!=='string'||!['GET','POST'].includes(v.method)))throw new FormError(jsonHint);
    if(result.some(([,v])=>!isEndpointPath(v.path)))throw new FormError(endpointHint);
    return result;
  }
  async function submit(e:FormEvent){
    e.preventDefault();if(busy)return;
    wait(true);fail('');
    try{
      const endpoints=json===null?pairs:apply(json);
      if(new Set(endpoints.map(p=>p[0])).size!==endpoints.length)throw new FormError(jsonHint);
      if(endpoints.some(([,v])=>!isEndpointPath(v.path??'')))throw new FormError(endpointHint);
      const body=kind==='vendor'?{description:form.description,icon:form.icon}:{...form,endpoints:Object.fromEntries(endpoints)};
      await writeEntry(kind,name,remove?null:body,item);
      done();
    }catch(err){fail(err instanceof ApiError||err instanceof FormError?err.message:'请核对端点格式与唯一名称，保存结果以刷新为准。');}finally{wait(false);}
  }
  return <Drawer directory badge={remove?'删除':item?'编辑':'新建'} title={(remove?'删除':item?'编辑':'创建新的')+noun} onClose={close} busy={busy}>
    <form className="panel" onSubmit={submit}>
      {remove?<p>确认删除{noun}「{name}」？{kind==='model'&&'只移除展示配置，已有定价和路由保留。可用模型将恢复默认展示规则。'}</p>:
      <section><h2>基本信息</h2><p className="muted">设置{noun}的基本信息</p>
        {kind==='model'&&entries.some(e=>e.kind==='preset')&&<label>应用预填组<select defaultValue="" onChange={e=>{
          const preset=entries.find(p=>p.kind==='preset'&&p.name===e.target.value);
          if(preset){update(preset.body);change(Object.entries(preset.body.endpoints));setJson(null);}
        }}><option value="">请选择</option>{entries.filter(e=>e.kind==='preset').map(e=><option key={e.name}>{e.name}</option>)}</select></label>}
        <label>{noun}名称<input required disabled={!!item} value={name} onChange={e=>rename(e.target.value)} maxLength={128} placeholder={'请输入'+noun+'名称'}/></label>
        {kind!=='vendor'&&<><label>名称匹配类型<select value={form.match} onChange={e=>update({...form,match:e.target.value as Display['match']})}>
            {['精确','前缀','后缀','包含'].map(k=><option key={k}>{k}</option>)}</select></label>
          <small>优先级为精确、前缀、后缀、包含。匹配仅用于模型广场。</small></>}
        <label>{noun}图标<input maxLength={80} value={form.icon} placeholder="请输入图标名称" onChange={e=>update({...form,icon:e.target.value})}/></label>
        <label>描述<textarea rows={3} maxLength={800} value={form.description} onChange={e=>update({...form,description:e.target.value})}/></label>
        {kind!=='vendor'&&<>
        <div className="field-grid">{(Object.keys(fields) as (keyof typeof fields)[]).map(k=><label key={k}>{fields[k]}
          <input type={k==='released'?'date':'text'} value={form[k]} maxLength={160} onChange={e=>update({...form,[k]:e.target.value})}/></label>)}</div>
        <label>供应商<select value={form.vendor} onChange={e=>update({...form,vendor:e.target.value})}><option value="">选择模型供应商</option>
          {entries.filter(e=>e.kind==='vendor').map(e=><option key={e.name}>{e.name}</option>)}</select></label>
        <h3>在模型广场向用户展示的端点</h3>
        <small>可填写 /v1/ 开头的相对路径（模型广场按站点域名补全），或 https:// 完整接入地址。</small>
        <div className="tool-row"><button type="button" aria-pressed={json===null} onClick={()=>{
          try{if(json!==null)change(apply(json));setJson(null);fail('');}catch(err){fail(err instanceof FormError?err.message:jsonHint);}
        }}>可视化</button>
        <button type="button" aria-pressed={json!==null} onClick={()=>setJson(json??JSON.stringify(Object.fromEntries(pairs),null,2))}>手动编辑</button>
        <button type="button" onClick={()=>{change([['chat',{path:'/v1/chat/completions',method:'POST'}]]);setJson(null);}}>填入模板</button></div>
        {json!==null?<textarea aria-label="端点 JSON" rows={6} value={json} onChange={e=>setJson(e.target.value)}/>:<>
          {!pairs.length&&<p className="list-empty">暂无数据，点击下方按钮添加键值对</p>}
          {pairs.map(([key,ep],i)=><div className="field-grid" key={i}>
            <input aria-label="端点名称" placeholder="chat" required value={key} onChange={e=>change(pairs.map((p,j)=>i===j?[e.target.value,ep]:p))}/>
            <input aria-label="端点路径" placeholder="/v1/chat/completions 或 https://…" required value={ep.path} onChange={e=>change(pairs.map((p,j)=>i===j?[key,{...ep,path:e.target.value}]:p))}/>
            <select aria-label="请求方法" value={ep.method} onChange={e=>change(pairs.map((p,j)=>i===j?[key,{...ep,method:e.target.value==='GET'?'GET':'POST'}]:p))}><option>POST</option><option>GET</option></select>
            <button type="button" onClick={()=>change(pairs.filter((_,j)=>i!==j))}>移除</button>
          </div>)}
          <button type="button" onClick={()=>change([...pairs,['',{method:'POST',path:''}]])}>＋ 添加键值对</button></>}
        <label><input type="checkbox" role="switch" checked={form.sync} onChange={e=>update({...form,sync:e.target.checked})}/>参与本地同步</label>
        <label><input type="checkbox" role="switch" checked={form.featured} onChange={e=>update({...form,featured:e.target.checked})}/>是否显示首页</label>
        <label>排序权重<input type="number" min={0} max={999999} value={form.weight} onChange={e=>update({...form,weight:Number(e.target.value)})}/></label>
        <label><input type="checkbox" role="switch" checked={form.enabled} onChange={e=>update({...form,enabled:e.target.checked})}/>状态</label>
        </>}
      </section>}
      <div className="actions">{error&&<p role="alert" className="error">{error}</p>}
        <button disabled={busy} className={remove?'danger':'primary'}>{remove?'确认删除':'提交'}</button>
        <button type="button" disabled={busy} onClick={close}>取消</button></div>
    </form>
  </Drawer>;
}
