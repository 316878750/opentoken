'use client';

import {useImperativeHandle,useRef,useState,type Ref} from 'react';
import {api,ApiError} from '../../console';

export type Credential={ref:string;type:string;endpoint:string;available:boolean};

export function CredentialEditor({ref,onRegistered,onCancel,disabled,onBusy}:{ref:Ref<()=>Promise<Credential|undefined>>;onRegistered:(entry:Credential,discover:boolean)=>void|Promise<void>;
  onCancel:()=>void;disabled:boolean;onBusy:(busy:boolean)=>void}) {
  const [type,setType]=useState('compatible');
  const [address,setAddress]=useState('');
  const [error,setError]=useState('');
  const key=useRef<HTMLInputElement>(null);
  const id=useRef('');
  useImperativeHandle(ref,()=>()=>register(false));
  async function register(discover:boolean){
    if(!key.current?.value.trim() || (type==='compatible' && !address.trim())){
      setError('请填入供应商 Key 和对应的 API 地址。');key.current?.closest('fieldset')?.scrollIntoView({block:'center'});return;
    }
    setError('');onBusy(true);
    id.current ||=crypto.randomUUID();
    try{
      const entry=await api<Credential>('/api/admin/channels/credentials',{method:'POST',body:JSON.stringify({
        operationId:id.current,type,baseUrl:type==='official'?'':address.trim(),apiKey:key.current.value.trim()
      })});
      key.current.value='';
      await onRegistered(entry,discover);
      return entry;
    }catch(e){key.current?.closest('fieldset')?.scrollIntoView({block:'center'});setError(e instanceof ApiError?e.message:'登记结果待确认。可按原内容重试。');}
    finally{onBusy(false);}
  }
  return <fieldset disabled={disabled} onChange={()=>{id.current='';setError('');}}>
    <legend>密钥与 API 地址</legend>
    <label>供应商类型<select value={type} onChange={e=>setType(e.target.value)}>
      <option value="compatible">OpenAI 兼容</option><option value="official">官方 OpenAI</option></select></label>
    {type==='compatible'?<label>供应商 API 地址<input type="url" placeholder="https://api.example.com/v1" value={address}
      onChange={e=>setAddress(e.target.value)} /></label>:<p>官方地址 <code>https://api.openai.com/v1</code></p>}
    <label>供应商 Key<input ref={key} type="password" autoComplete="new-password" maxLength={4096} spellCheck={false}/></label>
    <p className="muted">登记即加密保存，关闭草稿也会保留引用。获取模型仅请求供应商目录。</p>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="tool-row"><button className="primary" type="button" onClick={()=>register(true)}>登记并获取模型列表</button><button type="button" onClick={()=>register(false)}>仅登记</button><button type="button" onClick={onCancel}>选择已有密钥</button></div>
  </fieldset>;
}
