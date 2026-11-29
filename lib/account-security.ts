import {createCipheriv,createDecipheriv,randomBytes,timingSafeEqual} from 'node:crypto';
import {Secret,TOTP} from 'otpauth';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {digest,lockAccount,store,transaction} from './data';
import {Fault} from './gateway';
import {accountAccess,accountRevision,createAuthClient,endSession,validSessionProof} from './session';

const password=z.string().min(1).max(256);
const otp=z.string().regex(/^\d{6}$/);
const recovery=z.string().regex(/^[a-f0-9]{32}$/);
export const loginInput=z.strictObject({email:z.email().max(254),password,code:otp.optional(),recovery:recovery.optional()})
  .refine(v=>!(v.code && v.recovery));
export const securityInput=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('password'),password,newPassword:z.string().min(12).max(72)
    .refine(v=>Array.from(v).length>=12 && Buffer.byteLength(v)<=72 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(v)),code:otp.optional()}),
  z.strictObject({action:z.literal('prepare'),password}),
  z.strictObject({action:z.literal('enable'),password,code:otp}),
  z.strictObject({action:z.literal('disable'),password,code:otp}),
]);
type Change=z.infer<typeof securityInput>;
type Action=Change['action']|'challenge'|'recover';
type State={enabled:boolean;encrypted_seed:Buffer|null;recovery_digest:Buffer|null;pending_session:Buffer|null;
  pending:boolean;last_step:string;limited:boolean;changed:boolean;now_ms:string};
const denied=()=>new Fault(403,'verification_failed','验证未通过。请核对当前密码和凭据；已使用的验证码需等下一枚。');
const limited=()=>new Fault(429,'verification_limited','验证次数过多，请在五分钟后重试。');
const unavailable=()=>new Fault(503,'auth_unavailable','身份服务暂时无法使用。');
async function audit(tx:PoolClient,user:string,action:Action,outcome:'success'|'limited'|'denied'){
  await tx.query('INSERT INTO gateway.security_events(user_id,action,outcome) VALUES($1,$2,$3)',[user,action,outcome]);
}
export async function authStart(){
  return (await store().db.query<{stamp:string}>('SELECT clock_timestamp()::text AS stamp')).rows[0].stamp;
}
async function lockedState(tx:PoolClient,user:string,stamp:string){
  await lockAccount(tx,user);
  await tx.query('INSERT INTO gateway.account_security(user_id) VALUES ($1) ON CONFLICT DO NOTHING',[user]);
  const {rows:[state]}=await tx.query<State>(`SELECT enabled,encrypted_seed,recovery_digest,pending_session,last_step,
    pending_until>clock_timestamp() AS pending, failures>=5 AND retry_at>clock_timestamp() AS limited,
    changed_at>$2::timestamptz AS changed, floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms
    FROM gateway.account_security WHERE user_id=$1 FOR UPDATE`,[user,stamp]);
  return state;
}
function encrypt(user:string,base32:string){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',digest('totp-encryption',user),nonce);
  return Buffer.concat([nonce,cipher.update(base32,'ascii'),cipher.final(),cipher.getAuthTag()]);
}
function verifyStep(user:string,s:State,code?:string){
  if (!code||!s.encrypted_seed) return null;
  const bytes=s.encrypted_seed;
  const dec=createDecipheriv('aes-256-gcm',digest('totp-encryption',user),bytes.subarray(0,12));
  dec.setAuthTag(bytes.subarray(-16));
  const seed=Buffer.concat([dec.update(bytes.subarray(12,-16)),dec.final()]).toString('ascii');
  const totp=new TOTP({secret:seed}),timestamp=Number(s.now_ms);
  const delta=totp.validate({token:code,timestamp,window:1});
  if(delta===null)return null;
  const step=totp.counter({timestamp})+delta;
  return step>Number(s.last_step)?step:null;
}
async function failed(tx:PoolClient,user:string,action:Action){
  await tx.query(`UPDATE gateway.account_security SET
    failures=CASE WHEN retry_at>now() THEN failures+1 ELSE 1 END,
    retry_at=CASE WHEN retry_at>now() THEN retry_at ELSE now()+interval '5 minutes' END WHERE user_id=$1`,[user]);
  await audit(tx,user,action,'denied');
  return denied();
}
async function removeFactor(tx:PoolClient,user:string){
  await tx.query(`UPDATE gateway.account_security SET enabled=false,encrypted_seed=NULL,recovery_digest=NULL,
    pending_until=NULL,pending_session=NULL,last_step=-1,failures=0,retry_at=NULL,
    epoch=epoch+1,changed_at=clock_timestamp() WHERE user_id=$1`,[user]);
}
async function consumed(tx:PoolClient,user:string,step:number){
  await tx.query('UPDATE gateway.account_security SET last_step=$2,failures=0,retry_at=NULL WHERE user_id=$1',[user,step]);
}

export async function verifyLogin(user:string,stamp:string,code?:string,recoveryCode?:string){
  if(!code&&!recoveryCode){
    const {revision,changed,enabled}=await accountAccess(user,stamp);
    if(revision===null)throw new Fault(403,'account_unavailable','账号当前不可用，请联系试点运营。');
    if(changed)throw denied();
    return enabled?{challenge:true as const}:{revision};
  }
  const result=await transaction(async tx=>{
    const s=await lockedState(tx,user,stamp),revision=await accountRevision(user,tx);
    if(revision===null)return new Fault(403,'account_unavailable','账号当前不可用，请联系试点运营。');
    if(s.changed)return denied();
    if(!s.enabled)return denied();
    const action=recoveryCode?'recover':'challenge';
    if(s.limited){await audit(tx,user,action,'limited');return limited();}
    if(recoveryCode){
      if(!s.recovery_digest||!timingSafeEqual(s.recovery_digest,digest('mfa-recovery',user+'\0'+recoveryCode)))return failed(tx,user,action);
      await removeFactor(tx,user);await audit(tx,user,action,'success');
      return {recovered:true as const};
    }
    const step=verifyStep(user,s,code);
    if(step===null)return failed(tx,user,action);
    await consumed(tx,user,step);await audit(tx,user,action,'success');
    return {revision};
  });
  if(result instanceof Fault)throw result;
  return result;
}
export async function securityStatus(user:string){
  const {rows:[row]}=await store().db.query('SELECT enabled FROM gateway.account_security WHERE user_id=$1',[user]);
  return {enabled:row?.enabled===true};
}
export async function changeSecurity(user:string,email:string,cookie:string,input:Change){
  const stamp=await authStart(),auth=createAuthClient().auth;
  const {data,error}=await auth.signInWithPassword({email,password:input.password});
  if(error && (!error.status||error.status>=500))throw unavailable();
  if(error?.status===429)throw limited();
  if(!data.session||data.user?.id!==user){
    await store().db.query("INSERT INTO gateway.security_events(user_id,action,outcome) VALUES ($1,$2,'denied')",[user,input.action]);
    throw denied();
  }
  try{
    const result=await transaction(async tx=>{
      const s=await lockedState(tx,user,stamp),revision=await accountRevision(user,tx);
      if(s.changed||revision===null||!validSessionProof(cookie,revision))return denied();
      if(s.limited){await audit(tx,user,input.action,'limited');return limited();}
      if(input.action==='prepare'){
        if(s.enabled)return new Fault(409,'already_enabled','验证器已绑定。');
        const seed=new Secret({size:20}).base32,recoveryCode=randomBytes(16).toString('hex');
        await tx.query(`UPDATE gateway.account_security SET encrypted_seed=$2,recovery_digest=$3,
          pending_session=$4,pending_until=clock_timestamp()+interval '10 minutes',last_step=-1 WHERE user_id=$1`,
          [user,encrypt(user,seed),digest('mfa-recovery',user+'\0'+recoveryCode),digest('mfa-setup-session',cookie)]);
        await audit(tx,user,input.action,'success');
        return {secret:seed,recovery:recoveryCode};
      }
      if(input.action==='enable' && (s.enabled||!s.pending||!s.pending_session||
        !timingSafeEqual(s.pending_session,digest('mfa-setup-session',cookie))))return denied();
      if(input.action==='disable'&&!s.enabled)return denied();
      if(s.enabled||input.action==='enable'){
        const step=verifyStep(user,s,input.code);
        if(step===null)return failed(tx,user,input.action);
        await consumed(tx,user,step);
      }
      if(input.action==='password')return {updatePassword:true};
      if(input.action==='disable')await removeFactor(tx,user);
      else await tx.query(`UPDATE gateway.account_security SET enabled=true,pending_until=NULL,pending_session=NULL,
        epoch=epoch+1,changed_at=clock_timestamp() WHERE user_id=$1`,[user]);
      await audit(tx,user,input.action,'success');
      return {signIn:true};
    });
    if(result instanceof Fault)throw result;
    if(input.action==='password' && 'updatePassword' in result){
      const {error:updateError}=await auth.updateUser({password:input.newPassword,current_password:input.password});
      if(updateError){
        if(!updateError.status||updateError.status>=500)throw unavailable();
        throw new Fault(400,'password_change_failed','密码更新未完成，请核对当前密码并选择新的密码。');
      }
      return {signIn:true};
    }
    return result;
  }finally{await endSession(data.session.access_token).catch(()=>{});}
}
