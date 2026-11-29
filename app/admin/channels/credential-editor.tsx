'use client';

import {useRef,useState} from 'react';
import {api,ApiError} from '../../console';

export type Credential={ref:string;type:string;endpoint:string;available:boolean};

export function CredentialEditor({onRegistered,onCancel,disabled,onBusy}:{onRegistered:(entry:Credential)=>void;
  onCancel:()=>void;disabled:boolean;onBusy:(busy:boolean)=>void}) {
  const [type,setType]=useState('compatible');
  const [address,setAddress]=useState('');
  const [error,setError]=useState('');
  const key=useRef<HTMLInputElement>(null);
  const id=useRef('');
  async function register(){
    if(!key.current?.value.trim() || (type==='compatible' && !address.trim())){
      setError('请填入供应商 Key 和对应的 API 地址。');return;
    }
    setError('');onBusy(true);
    id.current ||=crypto.randomUUID();
    try{
      const entry=await api<Credential>('/api/admin/channels/credentials',{method:'POST',body:JSON.stringify({
        operationId:id.current,type,baseUrl:type==='official'?'':address.trim(),apiKey:key.current.value.trim()
      })});
      key.current.value='';
      onRegistered(entry);
    }catch(e){setError(e instanceof ApiError?e.message:'登记结果待确认。可按原内容重试。');}
    finally{onBusy(false);}
  }
  return <fieldset disabled={disabled} onChange={()=>{id.current='';setError('');}}>
    <legend>登记供应商凭据</legend>
    <label>供应商类型<select value={type} onChange={e=>setType(e.target.value)}>
      <option value="compatible">OpenAI 兼容</option><option value="official">官方 OpenAI</option></select></label>
    {type==='compatible'?<label>供应商 API 地址<input type="url" placeholder="https://api.example.com/v1" value={address}
      onChange={e=>setAddress(e.target.value)} /></label>:<p>官方地址 <code>https://api.openai.com/v1</code></p>}
    <label>供应商 Key<input ref={key} type="password" autoComplete="new-password" maxLength={4096} spellCheck={false}/></label>
    <p className="muted">登记后可在其他渠道复用这条引用。轮换时登记新 Key，再测试并启用新版本。</p>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="actions"><button type="button" onClick={register}>登记并选择</button><button type="button" onClick={onCancel}>取消登记</button></div>
  </fieldset>;
}
