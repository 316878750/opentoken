'use client';

import {useState,type FormEvent} from 'react';
import type {SiteBrandPage} from '@/lib/admin-site-brand';
import type {BrandSettings} from '@/lib/site-brand';
import {api,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';

const endpoint='/api/admin/site-brand';
const sections=['品牌与首页','页脚与政策'] as const;
const fields=[
  {key:'name',label:'站点名称',max:32,lines:0},
  {key:'homeTitle',label:'首页标题',max:60,lines:0},
  {key:'homeIntro',label:'首页介绍',max:600,lines:4},
  {key:'footer',label:'页脚内容',max:800,lines:4},
  {key:'terms',label:'用户协议',max:8000,lines:8},
  {key:'privacy',label:'隐私政策',max:8000,lines:8},
] as const;
type LogoDraft={action:'keep'|'remove'}|{action:'replace';data:string;preview:string};

export function SiteBrandSettings(){
  const resource=useData<SiteBrandPage>(endpoint);
  const [section,setSection]=useState<(typeof sections)[number]>(sections[0]);
  const [draft,setDraft]=useState<BrandSettings|null>(null);
  const [logo,setLogo]=useState<LogoDraft>({action:'keep'});
  const [pending,setPending]=useState<{settings:BrandSettings;expectedVersion:number;logo:LogoDraft}|null>(null);
  const [busy,setBusy]=useState(false);
  const [reading,setReading]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const record=resource.data;
  if(!record)return <ActionFeedback busy={!resource.error} error={resource.error}/>;
  const values=draft??record.settings;
  const previewUrl=logo.action==='replace'?logo.preview:logo.action==='keep'&&record.hasLogo?'/brand-logo?v='+record.version:null;

  function choose(file:File|undefined){
    if(!file)return;
    setMessage('');setError('');
    if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>256*1024){
      setError('请选择 256 KB 以内的 PNG、JPEG 或 WebP 图片。');return;
    }
    setReading(true);
    const reader=new FileReader();
    reader.onload=()=>{
      if(typeof reader.result==='string')setLogo({action:'replace',preview:reader.result,data:reader.result.split(',',2)[1]});
      setReading(false);
    };
    reader.onerror=()=>{setReading(false);setError('无法读取图片，请重新选择。');};
    reader.readAsDataURL(file);
  }

  function preview(event:FormEvent){
    event.preventDefault();setError('');setMessage('');
    if(!values.name.trim()||!values.homeTitle.trim()){
      setError('请填写站点名称和首页标题。');return;
    }
    setPending({settings:values,expectedVersion:record!.version,logo});
  }

  async function publish(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!pending||busy)return;
    const reason=new FormData(event.currentTarget).get('reason');
    const image=pending.logo.action==='replace'?{action:'replace',data:pending.logo.data}:{action:pending.logo.action};
    setBusy(true);setError('');
    try{
      const result=await api<{version:number}>(endpoint,{method:'POST',body:JSON.stringify({
        expectedVersion:pending.expectedVersion,settings:pending.settings,reason,logo:image,
      })});
      const settings=Object.fromEntries(Object.entries(pending.settings).map(([key,value])=>[key,value.trim()])) as BrandSettings;
      resource.replaceAndRefresh({canWrite:true,version:result.version,settings,hasLogo:image.action==='keep'?record!.hasLogo:image.action==='replace'});
      setDraft(null);setLogo({action:'keep'});setPending(null);setMessage('站点个性化版本 '+result.version+' 已发布。');
    }catch(e){setError(e instanceof Error?e.message:'保存结果未确认，请重新加载。');}
    finally{setBusy(false);}
  }

  return <section aria-label="站点个性化">
    <p>当前版本 {record.version}。页脚和政策内容可留空。只有已发布的政策才显示链接。</p>
    <div className="admin-tabs">{sections.map(item=><button key={item} type="button" aria-pressed={section===item} onClick={()=>setSection(item)}>{item}</button>)}</div>
    <form onSubmit={preview}>
      <fieldset disabled={!record.canWrite||busy||reading}>
        {fields.filter(field=>(section==='品牌与首页')===['name','homeTitle','homeIntro'].includes(field.key)).map(field=>{
          const props={value:values[field.key],maxLength:field.max,onChange:(e:{target:{value:string}})=>setDraft({...values,[field.key]:e.target.value})};
          return <label key={field.key}>{field.label}{field.lines?<textarea {...props} rows={field.lines}/>:<input {...props} required/>}</label>;
        })}
        {section==='品牌与首页'&&<>
          {previewUrl&&<img className="site-logo-preview" src={previewUrl} alt="Logo 预览"/>}
          <label>Logo 文件<input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>{choose(e.target.files?.[0]);e.target.value='';}}/></label>
          <p className="muted">支持 256 KB 以内的静态 PNG、JPEG 和 WebP。</p>
          {previewUrl&&<button type="button" onClick={()=>setLogo({action:'remove'})}>移除 Logo</button>}
          {logo.action!=='keep'&&<button type="button" onClick={()=>setLogo({action:'keep'})}>撤销 Logo 变更</button>}
        </>}
      </fieldset>
      {record.canWrite&&<div className="tool-row">
        <button className="primary" disabled={busy||reading}>预览站点个性化设置</button>
        <button type="button" disabled={busy||reading} onClick={()=>{setDraft(null);setLogo({action:'keep'});setError('');resource.refresh();}}>重新加载站点设置</button>
      </div>}
    </form>
    {!pending&&<ActionFeedback busy={busy||reading} error={error||resource.error} message={message}/>}
    {pending&&<Drawer title="确认站点个性化设置" busy={busy} onClose={()=>{setPending(null);setError('');}}>
      <form className="panel" onSubmit={publish}>
        <p className="site-copy">{pending.settings.name} · {pending.settings.homeTitle}</p>
        {previewUrl&&<img className="site-logo-preview" src={previewUrl} alt="Logo 预览"/>}
        <p>页脚 {pending.settings.footer.trim()?'有内容':'留空'} · 用户协议 {pending.settings.terms.trim()?'发布':'隐藏'} · 隐私政策 {pending.settings.privacy.trim()?'发布':'隐藏'}</p>
        <label>变更原因<input name="reason" minLength={3} maxLength={160} required disabled={busy}/></label>
        <button className="primary" disabled={busy}>发布站点个性化设置</button>
        <ActionFeedback busy={busy} error={error}/>
      </form>
    </Drawer>}
  </section>;
}
