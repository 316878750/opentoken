'use client';

import {useState,type FormEvent} from 'react';
import type {ConsoleSettingsPage} from '@/lib/admin-console-settings';
import {consoleSettingsDefaults,consoleSettingsInput,sideLabels,topLabels,type ConsoleSettings as Settings} from '@/lib/console-settings';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';

const endpoint='/api/admin/console-settings';
type Item={id:string;visible:boolean};

function move<T>(rows:T[],index:number,shift:number){
  const result=[...rows];
  const next=index+shift;
  [result[index],result[next]]=[result[next],result[index]];
  return result;
}

function MenuRows<T extends Item>({rows,labels,locked=[],change}:{
  rows:T[];labels:Record<T['id'],string>;locked?:string[];change:(rows:T[])=>void;
}){
  return <ul>{rows.map((row,index)=>{
    const label=labels[row.id as T['id']];
    return <li key={row.id} className="tool-row">
      <label><input type="checkbox" checked={row.visible} disabled={locked.includes(row.id)}
        onChange={e=>change(rows.map(item=>item.id===row.id?{...item,visible:e.target.checked}:item))}/>{label}</label>
      <button type="button" disabled={index===0} onClick={()=>change(move(rows,index,-1))} aria-label={label+'上移'}>上移</button>
      <button type="button" disabled={index===rows.length-1} onClick={()=>change(move(rows,index,1))} aria-label={label+'下移'}>下移</button>
    </li>;
  })}</ul>;
}

export function ConsoleSettings(){
  const resource=useData<ConsoleSettingsPage>(endpoint);
  const [section,setSection]=useState<'内容与线路'|'顶部菜单'|'侧栏菜单'>('内容与线路');
  const [draft,setDraft]=useState<Settings|null>(null);
  const [pending,setPending]=useState<{settings:Settings;expectedVersion:number}|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const page=resource.data;
  if(!page)return <ActionFeedback busy={!resource.error} error={resource.error}/>;
  const fields=draft??page.settings;

  function preview(event:FormEvent){
    event.preventDefault();setMessage('');setError('');
    const result=consoleSettingsInput.safeParse(fields);
    if(!result.success){setError('请检查空白或重复的问题、线路名称和保留菜单。');return;}
    setPending({settings:result.data,expectedVersion:page!.version});
  }
  async function publish(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!pending||busy)return;
    setBusy(true);setError('');
    try{
      const reason=new FormData(event.currentTarget).get('reason');
      const result=await api<{version:number}>(endpoint,{method:'POST',body:JSON.stringify({...pending,reason})});
      setMessage('仪表盘与导航版本 '+result.version+' 已发布。');setPending(null);setDraft(null);resource.refresh();
    }catch(e){setError(e instanceof Error?e.message:'保存结果未确认，请重新加载。');}
    finally{setBusy(false);}
  }
  return <section aria-label="仪表盘与导航管理">
    <p>当前版本 {page.version}。菜单只控制用户界面的入口。后台角色权限仍由服务端校验。</p>
    <div className="admin-tabs">{(['内容与线路','顶部菜单','侧栏菜单'] as const).map(item=><button type="button" key={item}
      aria-pressed={section===item} onClick={()=>setSection(item)}>{item}</button>)}</div>
    <form onSubmit={preview}>
      <fieldset disabled={!page.canWrite||busy}>
        {section==='顶部菜单'&&<MenuRows rows={fields.top} labels={topLabels} change={top=>setDraft({...fields,top})}/>}
        {section==='侧栏菜单'&&<MenuRows rows={fields.side} labels={sideLabels} locked={['dashboard','security']} change={side=>setDraft({...fields,side})}/>}
        {section==='内容与线路'&&<>
          <h2>常见问题</h2>
          {fields.faq.map((row,index)=>{
            const edit=(patch:Partial<typeof row>)=>setDraft({...fields,faq:fields.faq.map((item,i)=>i===index?{...item,...patch}:item)});
            return <div key={index} className="panel">
              <label>问题 {index+1}<input value={row.question} required maxLength={100} onChange={e=>edit({question:e.target.value})}/></label>
              <label>答案 {index+1}<textarea value={row.answer} rows={3} required maxLength={900} onChange={e=>edit({answer:e.target.value})}/></label>
              <div className="tool-row">
                <button type="button" disabled={!index} onClick={()=>setDraft({...fields,faq:move(fields.faq,index,-1)})}>上移问题 {index+1}</button>
                <button type="button" disabled={index===fields.faq.length-1} onClick={()=>setDraft({...fields,faq:move(fields.faq,index,1)})}>下移问题 {index+1}</button>
                <button type="button" onClick={()=>setDraft({...fields,faq:fields.faq.filter((_,i)=>i!==index)})}>删除问题 {index+1}</button>
              </div>
            </div>;
          })}
          <button type="button" disabled={fields.faq.length>=20} onClick={()=>setDraft({...fields,faq:[...fields.faq,{question:'',answer:''}]})}>添加常见问题</button>
          <h2>API 线路</h2>
          {fields.lines.map(row=><label key={row.id}>{row.id==='direct'?'直连显示名称':'可信入口显示名称'}
            <input value={row.label} required maxLength={40} onChange={e=>setDraft({...fields,
              lines:fields.lines.map(line=>line.id===row.id?{...line,label:e.target.value}:line)})}/></label>)}
          <MenuRows rows={fields.lines} labels={{direct:'站点直连',trusted:'可信 Worker'}} locked={['direct']} change={lines=>setDraft({...fields,lines})}/>
          <p className="muted">地址由站点和可信入口配置决定。已受 IP 限制的密钥仍使用可信入口。</p>
          <label>服务维护公告<textarea value={fields.maintenance} rows={3} maxLength={600} onChange={e=>setDraft({...fields,maintenance:e.target.value})}/></label>
        </>}
      </fieldset>
      {page.canWrite&&<div className="tool-row">
        <button className="primary" disabled={busy}>预览仪表盘与导航设置</button>
        <button type="button" disabled={busy} onClick={()=>{setDraft(consoleSettingsDefaults);setError('');}}>载入默认值</button>
        <button type="button" disabled={busy} onClick={()=>{setDraft(null);resource.refresh();setError('');setMessage('');}}>重新加载导航设置</button>
      </div>}
    </form>
    {!pending&&<ActionFeedback busy={busy} error={error||resource.error} message={message}/>}
    {pending&&<Drawer title="确认仪表盘与导航设置" busy={busy} onClose={()=>{setPending(null);setError('');}}>
      <form className="panel" onSubmit={publish}>
        <p>常见问题 {pending.settings.faq.length} 条 · {pending.settings.maintenance?'发布维护公告':'没有维护公告'}</p>
        <p>线路 {pending.settings.lines.filter(item=>item.visible).map(item=>item.label).join('、')}</p>
        <p>顶部 {pending.settings.top.filter(item=>item.visible).map(item=>topLabels[item.id]).join('、')||'无'}</p>
        <p>侧栏 {pending.settings.side.filter(item=>item.visible).map(item=>sideLabels[item.id]).join('、')}</p>
        <label>变更原因<input name="reason" minLength={3} maxLength={160} required disabled={busy}/></label>
        <button className="primary" disabled={busy}>发布仪表盘与导航设置</button>
        <ActionFeedback busy={busy} error={error}/>
      </form>
    </Drawer>}
  </section>;
}
