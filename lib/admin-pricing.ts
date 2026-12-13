import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store,transaction} from './data';
import {Fault} from './gateway';
import {adminRole} from './admin';
import {writeAdminModel,listAdminModels,modelAdminInput,type AdminModelCatalog} from './admin-models';
import {channelCredentials} from './channel-credentials';
import {resolveLiveUpstreams} from './upstream-config.mjs';

const group=z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const bps=z.int().min(1).max(100000);
const decimal=z.string().regex(/^\d{1,9}(\.\d{1,6})?$/);
const reason=z.string().trim().min(3).max(160);
const policySchema=z.strictObject({
  auto:z.boolean(),
  groups:z.array(z.strictObject({group,bps:bps.nullable(),selectable:z.boolean(),
    description:z.string().trim().max(120),priority:z.int().min(1).max(9999)})).max(200),
  members:z.array(z.strictObject({id:z.uuid().toLowerCase(),group})).max(500),
  rules:z.array(z.strictObject({from:group,to:group,bps:bps.nullable(),allowed:z.boolean().nullable()})).max(300),
  tools:z.array(z.strictObject({tool:z.string().trim().regex(/^[\w.-]{1,64}$/),prefix:z.string().trim().regex(/^[\w.:/-]{0,80}$/),usd:decimal})).max(200)
}).refine(p=>[p.groups.map(g=>g.group),p.members.map(u=>u.id),p.rules.map(r=>r.from+' '+r.to),
  p.tools.map(t=>t.tool+' '+t.prefix)].every(keys=>new Set(keys).size===keys.length) &&
  p.rules.every(r=>r.bps!==null||r.allowed!==null));
const rateSchema=z.strictObject({model:z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),group,
  inputUsd:decimal,cachedUsd:decimal,outputUsd:decimal,multiplierBps:bps,expectedRateId:z.uuid().nullable(),
  environment:z.boolean()}).refine(r=>Number(r.inputUsd)>0||Number(r.outputUsd)>0);
const base={expectedVersion:z.int().nonnegative(),reason};
export const pricingInput=z.union([
  z.strictObject({...base,policy:policySchema}),
  z.strictObject({...base,rates:z.array(rateSchema).min(1).max(50)})
]);
export type Policy=z.infer<typeof policySchema>;
export type PriceEdit=z.infer<typeof rateSchema>;
type UpstreamPrice={model:string;group:string;inputMicros:string;cacheMicros:string;outputMicros:string};
export type PricingPage=AdminModelCatalog & {version:number;policy:Policy;quotes:UpstreamPrice[];
  history:{version:number;createdAt:string}[]};
function quotes(){
  return resolveLiveUpstreams().flatMap(p=>p.groups.map(g=>({model:p.alias,group:g.code,
    inputMicros:p.inputMicros,cacheMicros:p.cacheMicros,outputMicros:p.outputMicros})));
}

export async function readPricing(actor:string):Promise<PricingPage>{
  const models=await listAdminModels(actor);
  const {rows:[{view}]}=await store().db.query('SELECT gateway.pricing_admin($1) AS view',[actor]);
  if(!view)throw new Fault(403,'pricing_forbidden','无权查看定价。');
  const policy:Policy=view.policy??{auto:false,groups:[],members:[],rules:[],tools:[]};
  if(!models.canWrite)policy.members=[];
  return {...models,...view,policy,quotes:models.canWrite?quotes():[]};
}

function requireOk(result:string){
  if(result==='ok')return;
  const messages:Record<string,string>={
    forbidden:'仅系统管理员可以发布。',recent:'请重新登录后发布。',conflict:'定价已变化，请重新加载后核对。',
    group:'请选择已有分组。',member:'存在无效或已注销的用户。',cache:'需要先验证缓存用量才能启用差异定价。'
  };
  throw new Fault(['forbidden','recent'].includes(result)?403:409,'pricing_'+result,messages[result]??'定价发布失败。');
}

export async function writePricing(actor:string,input:z.infer<typeof pricingInput>,recent:boolean){
  if(await adminRole(actor)!=='system_admin')requireOk('forbidden');
  if(!recent)requireOk('recent');
  const providers=resolveLiveUpstreams(),registry=await channelCredentials();
  const content=JSON.stringify(input);
  if(/[\0]|\b(?:sk-|sb_secret_|otk_)[a-zA-Z0-9_-]{12,}/.test(content)||content.includes('\\u0000')||
    [...registry,...providers].some(p=>p.apiKey&&content.includes(p.apiKey)))
    throw new Fault(400,'pricing_text','配置或变更原因不可包含密钥。');
  const requestId=randomUUID();
  if('policy' in input){
    const {rows:[{result}]}=await store().db.query('SELECT gateway.pricing_publish($1,$2,$3,$4,$5,$6) AS result',
      [actor,requestId,input.expectedVersion,JSON.stringify(input.policy),input.reason,recent]);
    requireOk(result);
    return {requestId,version:input.expectedVersion+1};
  }
  const source=quotes();
  return transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock_shared(961020034)');
    await tx.query('SELECT pg_advisory_xact_lock(961020036)');
    const {rows:[{view}]}=await tx.query('SELECT gateway.pricing_admin($1) AS view',[actor]);
    if(view?.version!==input.expectedVersion)requireOk('conflict');
    for(const [index,{environment,...entry}] of input.rates.entries()){
      const parsed=modelAdminInput.parse({action:'rate-publish',payload:{...entry,reason:input.reason}});
      if(parsed.action!=='rate-publish')throw new Error('Invalid rate');
      const event=index===0?requestId:randomUUID();
      if(environment){
        if(!source.some(q=>q.group===entry.group&&q.model===entry.model))requireOk('conflict');
        const {rows:[{result}]}=await tx.query('SELECT gateway.pricing_environment($1,$2,$3,$4) AS result',
          [actor,event,JSON.stringify(parsed.payload),recent]);
        requireOk(result);
      }else{
        await writeAdminModel(actor,parsed,recent,tx,event);
      }
    }
    return {requestId,count:input.rates.length};
  });
}
