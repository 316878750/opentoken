import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';
import {channelCredentials} from './channel-credentials';
import type {QuotaRule} from './quota';

const nullableLimit=(max:number)=>z.int().min(1).max(max).nullable();
const rule=z.strictObject({scope:z.enum(['global','account','group','model']),target:z.uuid().toLowerCase().nullable(),
  rpm:nullableLimit(1000000),tpm:nullableLimit(2000000000),concurrent:nullableLimit(100000),keys:nullableLimit(1000000)
}).refine(r=>(r.scope==='global'?r.target===null:r.target!==null) && (r.scope!=='model'||r.keys===null)
  && [r.rpm,r.tpm,r.concurrent,r.keys].some(v=>v!==null));
export const quotaInput=z.strictObject({expectedVersion:z.int().nonnegative(),reason:z.string().trim().min(3).max(160),
  rules:z.array(rule).max(300).refine(rules=>new Set(rules.map(r=>r.scope+':'+r.target)).size===rules.length)});
export type QuotaPage = {version:number;canWrite:boolean;rules:QuotaRule[];groups:{id:string;label:string}[];models:{id:string;label:string}[]};
export async function readAdminQuota(actor:string) {
  const {rows:[{page}]}=await store().db.query<{page:QuotaPage|null}>('SELECT gateway.quota_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'quota_forbidden','无权查看限额。');
  return page;
}

export async function publishQuota(actor:string,change:z.infer<typeof quotaInput>,recent:boolean) {
  if(!(await readAdminQuota(actor)).canWrite)throw new Fault(403,'quota_forbidden','仅系统管理员可发布限额。');
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再发布。');
  if(/[\x00-\x1f]|\b(?:sk-|sb_secret_|mg_)[a-zA-Z0-9_-]{12,}/.test(change.reason) ||
    (await channelCredentials()).some(c=>c.apiKey&&change.reason.includes(c.apiKey)))throw new Fault(400,'quota_reason','请勿在原因中填写凭据或控制字符。');
  const id=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:string}>('SELECT gateway.quota_publish($1,$2,$3,$4,$5,$6) AS result',
    [actor,id,change.expectedVersion,JSON.stringify(change.rules),change.reason,recent]);
  if(result==='forbidden'||result==='recent')throw new Fault(403,'quota_forbidden','当前会话无权发布限额。');
  if(result==='conflict')throw new Fault(409,'quota_conflict','限额版本已更新，请重新加载。');
  if(result==='target')throw new Fault(400,'quota_target','所选账号、分组或模型不存在。');
  if(result!=='ok')throw new Error('Unknown quota result');
  return {version:change.expectedVersion+1,requestId:id};
}
