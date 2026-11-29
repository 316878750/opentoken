'use client';
import {useEffect,useState,type FormEvent} from 'react';
import {api,ApiError,useData} from './console';

function CurrentPassword(){
  return <label>当前密码<input type="password" name="password" autoComplete="current-password" required/></label>;
}
function Code(){
  return <label>验证器验证码<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required/></label>;
}
type Setup={secret:string;recovery:string};
export function AccountSecurity(){
  const {data,error,refresh}=useData<{enabled:boolean}>('/api/security');
  const [setup,setSetup]=useState<Setup>();
  const [busy,setBusy]=useState(false),[message,setMessage]=useState('');
  useEffect(()=>{
    const clear=()=>setSetup(undefined);
    window.addEventListener('pagehide',clear);
    return ()=>window.removeEventListener('pagehide',clear);
  },[]);
  async function submit(event:FormEvent<HTMLFormElement>,action:'password'|'prepare'|'enable'|'disable'){
    event.preventDefault();if(busy)return;
    const form=event.currentTarget,fields=Object.fromEntries(new FormData(form));
    setMessage('');setBusy(true);
    try{
      if(action==='password'&&fields.newPassword!==fields.confirm){setMessage('两次输入的新密码不一致。');return;}
      delete fields.confirm;
      const result=await api<Partial<Setup>&{signIn?:boolean}>('/api/security',{method:'POST',body:JSON.stringify({action,...fields})});
      form.reset();
      if(result.signIn){setSetup(undefined);location.replace('/login?redirect=/security');return;}
      if(result.secret&&result.recovery)setSetup({secret:result.secret,recovery:result.recovery});
    }catch(e){setMessage(e instanceof ApiError?e.message:'暂时无法确认结果，请刷新后核对。');}
    finally{setBusy(false);}
  }
  return <><h1>账号安全</h1>{error && <p role="alert">{error} <button onClick={refresh}>重试</button></p>}
    {message && <p role="alert">{message}</p>}
    {data && <><section className="panel"><h2>修改密码</h2>
      <form onSubmit={e=>submit(e,'password')}><CurrentPassword/>
        <label>新密码（至少 12 个字符，最多 72 字节）<input type="password" name="newPassword" autoComplete="new-password" minLength={12} maxLength={72} required/></label>
        <label>确认新密码<input type="password" name="confirm" autoComplete="new-password" required/></label>
        {data.enabled && <Code/>}<button disabled={busy}>修改密码并重新登录</button>
      </form></section>
    <section className="panel"><h2>验证器双因素认证</h2><p>当前状态：{data.enabled?'已绑定':'未绑定'}</p>
      {data.enabled ? <form onSubmit={e=>submit(e,'disable')}><CurrentPassword/><Code/>
        <button disabled={busy}>解除验证器并重新登录</button></form> :
        setup ? <form onSubmit={e=>submit(e,'enable')}>
          <p>在验证器中添加 OpenToken，选择基于时间的验证码，手动输入以下设置密钥。请在十分钟内完成绑定。</p>
          <label>设置密钥<input readOnly value={setup.secret}/></label>
          <label>一次性恢复码<input readOnly value={setup.recovery}/></label>
          <p>请将恢复码保存在安全位置。丢失验证器时，可凭当前密码和恢复码解除绑定。</p>
          <label className="check"><input type="checkbox" required/>我已单独保存恢复码</label>
          <CurrentPassword/><Code/><button disabled={busy}>确认绑定并重新登录</button>
          <button type="button" disabled={busy} onClick={()=>setSetup(undefined)}>返回</button>
        </form> : <form onSubmit={e=>submit(e,'prepare')}><CurrentPassword/>
          <button disabled={busy}>开始绑定验证器</button></form>}
    </section></>}
  </>;
}
