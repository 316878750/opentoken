'use client';

import {useState,type FormEvent} from 'react';
import type {ModelRuntimePage} from '@/lib/admin-model-runtime';
import {modelRuntimeDefaults,modelRuntimeInput,type ModelRuntime} from '@/lib/model-runtime';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';

const endpoint='/api/admin/model-runtime';
const parameters={
  temperature:[0,2,0.01],top_p:[0,1,0.01],presence_penalty:[-2,2,0.01],
  frequency_penalty:[-2,2,0.01],seed:[-2147483648,2147483647,1],
} as const;

export function ModelRuntimeSettings(){
  const data=useData<ModelRuntimePage>(endpoint);
  const [selected,setSelected]=useState('');
  const [draft,setDraft]=useState<ModelRuntime|null>(null);
  const [preview,setPreview]=useState<{modelId:string;code:string;expectedVersion:number;settings:ModelRuntime}|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const page=data.data;
  if(!page)return <ActionFeedback busy={!data.error} error={data.error}/>;
  const row=page.items.find(item=>item.id===selected)??page.items[0];
  if(!row)return <p>还没有登记模型。</p>;
  const fields=draft??row.settings??modelRuntimeDefaults;
  const mock=row.code==='mock-text';
  const thinking=fields.reasoning!=='inherit'&&fields.reasoning!=='none';

  function review(event:FormEvent){
    event.preventDefault();setError('');setMessage('');
    const checked=modelRuntimeInput.safeParse(fields);
    if(!checked.success){setError('请检查参数范围及思考模式与适配方式的组合。');return;}
    setPreview({modelId:row.id,code:row.code,expectedVersion:row.version,settings:checked.data});
  }

  async function publish(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!preview||busy)return;
    const {code,...change}=preview;
    const reason=new FormData(event.currentTarget).get('reason');
    setBusy(true);setError('');
    try{
      const result=await api<{version:number}>(endpoint,{method:'POST',body:JSON.stringify({...change,reason})});
      setMessage(code+' 的版本 '+result.version+' 已发布。');setDraft(null);setPreview(null);data.refresh();
    }catch(e){setError(e instanceof Error?e.message:'保存结果未确认，请重新加载。');}
    finally{setBusy(false);}
  }

  return <section aria-label="模型相关设置">
    <label>运行设置模型<select value={row.id} disabled={busy} onChange={e=>{setSelected(e.target.value);setDraft(null);setError('');setMessage('');}}>
      {page.items.map(item=><option key={item.id} value={item.id}>{item.code}</option>)}
    </select></label>
    <p className="muted">当前版本 {row.version} · 模型输出上限 {row.maxOutput} Token。发布后仅对新受理的请求生效。</p>
    <form onSubmit={review}>
      <fieldset disabled={!page.canWrite||busy}>
        <label>默认输出量（Token）<input type="number" min={1} max={Math.min(128,row.maxOutput)}
          placeholder="沿用模型上限，最多 128" value={fields.defaultOutput??''}
          onChange={e=>setDraft({...fields,defaultOutput:e.target.value===''?null:e.target.valueAsNumber})}/></label>
        <label>流式保活间隔（秒）<input type="number" min={1} max={20} placeholder="关闭" value={fields.heartbeatSeconds??''}
          onChange={e=>setDraft({...fields,heartbeatSeconds:e.target.value===''?null:e.target.valueAsNumber})}/></label>
        {!mock&&<>
          <label>思考模式适配<select value={fields.adapter} onChange={e=>setDraft({...fields,adapter:e.target.value as ModelRuntime['adapter'],reasoning:'inherit'})}>
            <option value="inherit">沿用渠道</option><option value="openai">OpenAI 格式</option><option value="deepseek">DeepSeek 格式</option>
          </select></label>
          <label>思考强度<select value={fields.reasoning} disabled={fields.adapter==='inherit'}
            onChange={e=>setDraft({...fields,reasoning:e.target.value as ModelRuntime['reasoning']})}>
            <option value="inherit">沿用渠道</option><option value="none">关闭</option><option value="low">低</option>
            {fields.adapter!=='deepseek'&&<option value="medium">中</option>}<option value="high">高</option>
          </select></label>
          <label>兼容渠道输出字段<select value={fields.tokenField} onChange={e=>setDraft({...fields,tokenField:e.target.value as ModelRuntime['tokenField']})}>
            <option value="inherit">沿用渠道</option><option>max_tokens</option><option>max_completion_tokens</option>
          </select></label>
          <p className="muted">模型参数覆盖同名渠道默认项，留空沿用渠道。明确启用思考时暂停发送这些参数。</p>
          {Object.entries(parameters).map(([key,[min,max,step]])=>{
            const name=key as keyof ModelRuntime['parameters'];
            return <label key={key}>{name}<input type="number" min={min} max={max} step={step} disabled={thinking}
              value={fields.parameters[name]??''} onChange={e=>{
                const next={...fields.parameters};
                if(e.target.value==='')delete next[name];else next[name]=e.target.valueAsNumber;
                setDraft({...fields,parameters:next});
              }}/></label>;
          })}
        </>}
      </fieldset>
      {page.canWrite&&<div className="tool-row">
        <button className="primary" disabled={busy}>预览模型运行设置</button>
        <button type="button" disabled={busy} onClick={()=>{setDraft(modelRuntimeDefaults);setError('');}}>载入默认值</button>
        <button type="button" disabled={busy} onClick={()=>{setDraft(null);setError('');setMessage('');data.refresh();}}>重新加载</button>
      </div>}
    </form>
    {!preview&&<ActionFeedback busy={busy} error={error||data.error} message={message}/>}
    {preview&&<Drawer title="确认模型运行设置" busy={busy} onClose={()=>{setPreview(null);setError('');}}>
      <form className="panel" onSubmit={publish}>
        <p>{preview.code} · 默认输出 {preview.settings.defaultOutput??'沿用模型上限'} · 保活 {preview.settings.heartbeatSeconds??'关闭'}</p>
        <p>适配 {preview.settings.adapter} · 思考 {preview.settings.reasoning} · 输出字段 {preview.settings.tokenField}</p>
        {Object.entries(preview.settings.parameters).map(([name,value])=><p key={name}>{name} {value}</p>)}
        <label>变更原因<input name="reason" minLength={3} maxLength={160} required disabled={busy}/></label>
        <button className="primary" disabled={busy}>发布模型运行设置</button>
        <ActionFeedback busy={busy} error={error}/>
      </form>
    </Drawer>}
  </section>;
}
