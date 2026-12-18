import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {adminRole} from './admin';
import {store} from './data';
import {Fault} from './gateway';
import {channelCredentials} from './channel-credentials';
import {endpointPath} from './display-endpoints';

const text=z.string().trim().max(160);
const id=z.string().trim().min(1).max(128);
const common={expected:z.uuid().nullable()};
const display=z.strictObject({
  match:z.enum(['精确','前缀','后缀','包含']),icon:text,description:text.max(800),provider:text,offer:text,vendor:text,
  tags:text,types:text,input:text,output:text,context:text,spec:text,maxInput:text,maxOutput:text,maxReasoning:text,
  released:z.union([z.literal(''),z.iso.date()]),enabled:z.boolean(),featured:z.boolean(),sync:z.boolean(),weight:z.int().min(0).max(999999),
  endpoints:z.record(z.string().regex(/^[\w.-]{1,60}$/),z.strictObject({
    path:endpointPath,method:z.enum(['GET','POST'])
  })).refine(e=>Object.keys(e).length<=16)
});
export const profileBody=z.strictObject({username:z.string().trim().regex(/^[\p{L}\p{N}_.-]{1,64}$/u),
  displayName:text,note:text.max(500)});
export const directoryChange=z.discriminatedUnion('kind',[
  z.strictObject({...common,kind:z.literal('discount'),name:id,target:z.uuid(),body:z.strictObject({percent:z.int().min(1).max(100)}).nullable()}),
  z.strictObject({...common,kind:z.literal('profile'),name:z.uuid(),body:profileBody}),
  z.strictObject({...common,kind:z.literal('vendor'),name:id,body:z.strictObject({icon:text,description:text.max(800)}).nullable()}),
  z.strictObject({...common,kind:z.enum(['model','preset']),name:id,body:display.nullable()})
]);
export type Display=z.infer<typeof display>;
export type Entry={kind:'model'|'vendor'|'preset';name:string;revision:string;createdAt:string;updatedAt:string;body:Display};
export type Discount={userId:string;username:string;model:string;percent:number;revision:string;createdAt:string;updatedAt:string};

export async function displayEntries(publicOnly=false){
  const {rows}=await store().db.query<Entry>(`SELECT kind,name,revision,created_at AS "createdAt",updated_at AS "updatedAt",body
    FROM gateway.display_entries WHERE NOT $1::boolean OR kind='model' ORDER BY name`,[publicOnly]);
  return rows;
}
export async function directory(actor:string,discounts:boolean){
  const role=await adminRole(actor);
  if(role!=='system_admin'&&role!=='operator')throw new Fault(403,'directory_forbidden','无权查看。');
  if(!discounts)return {items:await displayEntries(),canWrite:role==='system_admin'};
  const {rows:[{items}]}=await store().db.query('SELECT gateway.directory_discounts($1) AS items',[actor]);
  if(!items)throw new Fault(403,'directory_forbidden','无权查看。');
  return {items,canWrite:role==='system_admin'};
}
export async function changeEntry(actor:string,input:z.infer<typeof directoryChange>,recent:boolean){
  if(await adminRole(actor)!=='system_admin')throw new Fault(403,'directory_forbidden','仅系统管理员可操作。');
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再修改。');
  const content=JSON.stringify(input);
  if((await channelCredentials()).some(c=>c.apiKey && content.includes(c.apiKey))||/\b(?:sk-|sb_secret_|otk_)[a-zA-Z0-9_-]{12,}/.test(content)){
    throw new Fault(400,'directory_secret','资料中不能包含密钥。');
  }
  const target=input.kind==='profile'?input.name:input.kind==='discount'?input.target:null;
  const requestId=randomUUID();
  const {rows:[{error}]}=await store().db.query('SELECT gateway.directory_write($1,$2,$3,$4,$5,$6,$7) AS error',
    [actor,requestId,input.kind,input.name,target,input.body?JSON.stringify(input.body):null,input.expected]);
  const messages:Record<string,string>={forbidden:'无权修改。',missing:'用户、模型或供应商不存在。',duplicate:'用户名已占用。',
    conflict:'记录已存在或已更改，请刷新后重试。',in_use:'仍有模型或预填组引用该供应商。'};
  if(error)throw new Fault(error==='forbidden'?403:409,'directory_'+error,messages[error]??'保存失败。');
  return {requestId};
}
