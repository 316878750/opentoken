import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {digest,store} from './data';
import {Fault} from './gateway';
import {generatePilotInvitation,pilotInvitesConfigured,PilotInviteError,inviteRecipientDigest} from './pilot-invite.mjs';

export const registrationEmail=z.string().trim().toLowerCase().pipe(z.email().max(254));
const domain=z.string().trim().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/).max(253);
export const registrationInput=z.strictObject({
  expectedVersion:z.int().nonnegative(),reason:z.string().trim().min(3).max(160),
  settings:z.strictObject({mode:z.enum(['invite','public']),domains:z.array(domain).max(40)
    .refine(items=>new Set(items).size===items.length),inviteEmail:z.boolean()})
});
export const signupInput=z.strictObject({email:registrationEmail});
export type RegistrationSettings=z.infer<typeof registrationInput>['settings'];
export type RegistrationPage={canWrite:boolean;version:number;settings:RegistrationSettings;mailConfigured:boolean;invitesConfigured:boolean};

function mailConfig(){
  const key=process.env.REGISTRATION_RESEND_KEY;
  const from=registrationEmail.safeParse(process.env.REGISTRATION_FROM_EMAIL);
  return /^re_[\w-]{12,}$/.test(key??'')&&from.success?{key,from:from.data}:null;
}

export async function sendRegistrationMail(email:string,link:string,kind:'signup'|'invite'){
  const config=mailConfig();
  if(!config)return false;
  const subject=kind==='signup'?'验证你的 OpenToken 注册邮箱':'OpenToken 账号邀请';
  try{
    const response=await fetch('https://api.resend.com/emails',{
      method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6000),
      headers:{Authorization:'Bearer '+config.key,'Content-Type':'application/json'},
      body:JSON.stringify({from:config.from,to:[email],subject,
        text:'打开以下一次性链接，验证邮箱并设置 OpenToken 密码。\n\n'+link+
          '\n\n如果你没有发起注册或预期收到邀请，可以忽略此邮件。'})
    });
    await response.body?.cancel().catch(()=>{});
    return response.ok;
  }catch{return false;}
}

export async function registrationSettings(){
  const {rows:[{settings}]}=await store().db.query<{settings:RegistrationSettings}>('SELECT gateway.registration_config() AS settings');
  return settings;
}

export async function publicRegistrationEnabled(){
  return !!mailConfig()&&pilotInvitesConfigured()&&(await registrationSettings()).mode==='public';
}

export async function readRegistration(actor:string):Promise<RegistrationPage>{
  const {rows:[{page}]}=await store().db.query<{page:Omit<RegistrationPage,'mailConfigured'|'invitesConfigured'>|null}>(
    'SELECT gateway.registration_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'registration_forbidden','无权查看注册设置。');
  return {...page,mailConfigured:!!mailConfig(),invitesConfigured:pilotInvitesConfigured()};
}

export async function saveRegistration(actor:string,input:z.infer<typeof registrationInput>,recent:boolean){
  const page=await readRegistration(actor);
  if(!page.canWrite||!recent)throw new Fault(403,'registration_forbidden','仅近期登录的系统管理员可以变更注册设置。');
  if(/(?:sb_secret_|sk-|re_|mg_|token_hash=)[\w-]{12,}|[\x00-\x1f]/i.test(input.reason))
    throw new Fault(400,'registration_reason','变更原因中不能包含凭据。');
  if((input.settings.mode==='public'||input.settings.inviteEmail)&&(!page.invitesConfigured||!page.mailConfigured))
    throw new Fault(409,'registration_not_configured','请先在部署环境配置 Supabase 邀请和发信服务。');
  const requestId=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:string}>('SELECT gateway.registration_publish($1,$2,$3,$4,$5,$6) AS result',
    [actor,requestId,input.expectedVersion,JSON.stringify(input.settings),input.reason,recent]);
  if(result==='forbidden')throw new Fault(403,'registration_forbidden','当前会话无权发布。');
  if(result==='conflict')throw new Fault(409,'registration_conflict','注册设置版本已更新，请重新加载。');
  if(result!=='ok')throw new Error('Unknown registration result');
  return {requestId,version:input.expectedVersion+1};
}

export async function requestRegistration(email:string,origin:string){
  if(!await publicRegistrationEnabled())throw new Fault(403,'registration_closed','当前仅接受管理员邀请。');
  const {rows:[{result}]}=await store().db.query<{result:string}>('SELECT gateway.registration_begin($1,$2,$3) AS result',
    [email,digest('public-registration',email),inviteRecipientDigest(process.env.GATEWAY_SECRET,email)]);
  if(result==='closed')throw new Fault(403,'registration_closed','当前仅接受管理员邀请。');
  if(result==='domain')throw new Fault(403,'registration_domain','此邮箱域名暂不开放注册。');
  if(result==='limited')throw new Fault(429,'registration_limit','申请次数过多，请稍后重试。');
  if(result==='existing')return;
  if(result!=='ok')throw new Error('Unknown registration eligibility');
  let link:string;
  try{
    // The recipient chooses a password only after verifying mailbox ownership.
    link=(await generatePilotInvitation(email,{...process.env,APP_ORIGIN:origin})).link;
  }catch(e){
    if(e instanceof PilotInviteError&&(e.status===409||e.status===422))return;
    throw new Fault(503,'registration_unavailable','暂时无法处理邮箱验证，请稍后重试。');
  }
  if(!await sendRegistrationMail(email,link,'signup'))
    throw new Fault(503,'registration_unavailable','暂时无法发送邮箱验证，请稍后重试或联系运营。');
}
