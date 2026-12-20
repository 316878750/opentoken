import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';
import {ingressBaseUrl,ipPolicyAvailable} from './key-source';
import {consoleSettingsDefaults,consoleSettingsInput,type ConsoleSettings,type ApiLine} from './console-settings';

export type ConsoleSettingsPage={canWrite:boolean;version:number;settings:ConsoleSettings};
export const consoleChange=z.strictObject({
  expectedVersion:z.int().nonnegative().max(2147483646),reason:z.string().trim().min(3).max(160),settings:consoleSettingsInput,
});
const writesCredential=/(?:token_hash=|sb_secret_|sk[-_]|mg_|otc_|otk_|re_)[\w-]{12,}|\b[a-f0-9]{56,64}\b|https?:\/\/[^\s\/]+:[^\s\/]+@/i;

export async function consoleDisplay(){
  const {rows:[{settings}]}=await store().db.query<{settings:ConsoleSettings|null}>('SELECT gateway.console_settings() AS settings');
  return settings??consoleSettingsDefaults;
}

export function apiLines(settings:ConsoleSettings):ApiLine[]{
  const trusted=ipPolicyAvailable()?ingressBaseUrl():null;
  return settings.lines.flatMap<ApiLine>(line=>{
    if(!line.visible)return [];
    if(line.id==='direct')return [{id:line.id,label:line.label,url:'/v1'}];
    return trusted?[{id:line.id,label:line.label,url:trusted}]:[];
  });
}

export async function readConsoleSettings(actor:string):Promise<ConsoleSettingsPage>{
  const {rows:[{page}]}=await store().db.query<{page:Omit<ConsoleSettingsPage,'settings'>&{settings:ConsoleSettings|null}|null}>(
    'SELECT gateway.console_settings_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'console_settings_forbidden','无权查看仪表盘与导航设置。');
  return {...page,settings:page.settings??consoleSettingsDefaults};
}

export async function publishConsoleSettings(actor:string,change:z.infer<typeof consoleChange>,recent:boolean){
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再发布。');
  if(writesCredential.test(change.reason)||writesCredential.test(JSON.stringify(change.settings)))
    throw new Fault(400,'console_settings_secret','请移除凭据后再提交。');
  const requestId=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:string}>('SELECT gateway.console_settings_publish($1,$2,$3,$4,$5,$6) AS result',
    [actor,requestId,change.expectedVersion,JSON.stringify(change.settings),change.reason,recent]);
  if(result==='forbidden')throw new Fault(403,'console_settings_forbidden','仅系统管理员可发布。');
  if(result==='conflict')throw new Fault(409,'console_settings_conflict','设置版本已更新，请重新加载。');
  if(result!=='ok')throw new Error('Unknown console settings result');
  return {requestId,version:change.expectedVersion+1};
}
