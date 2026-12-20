import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';
import {modelRuntimeInput,type ModelRuntime} from './model-runtime';

export type ModelRuntimePage={canWrite:boolean;items:{id:string;code:string;maxOutput:number;version:number;settings:ModelRuntime|null}[]};
export const runtimeChange=z.strictObject({
  modelId:z.uuid(),expectedVersion:z.int().nonnegative(),reason:z.string().trim().min(3).max(160),
  settings:modelRuntimeInput
});

export async function readModelRuntime(actor:string){
  const {rows:[{page}]}=await store().db.query<{page:ModelRuntimePage|null}>('SELECT gateway.model_runtime_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'model_runtime_forbidden','无权查看模型运行设置。');
  return page;
}

export async function publishModelRuntime(actor:string,input:z.infer<typeof runtimeChange>,recent:boolean){
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再发布。');
  if(/[\x00-\x1f]|(?:token_hash=|sb_secret_|sk[-_]|re_)[\w-]{12,}|\b[a-f0-9]{56,64}\b/i.test(input.reason))
    throw new Fault(400,'model_runtime_reason','变更原因中不能包含凭据。');
  const requestId=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:string}>(
    'SELECT gateway.model_runtime_publish($1,$2,$3,$4,$5,$6,$7) AS result',
    [actor,requestId,input.modelId,input.expectedVersion,JSON.stringify(input.settings),input.reason,recent]);
  if(result==='forbidden')throw new Fault(403,'model_runtime_forbidden','仅系统管理员可发布模型设置。');
  if(result==='conflict')throw new Fault(409,'model_runtime_conflict','设置版本已更新，请重新加载。');
  if(result==='missing')throw new Fault(404,'model_runtime_missing','所选模型不存在。');
  if(result==='limit')throw new Fault(400,'model_runtime_limit','默认输出量不能超过模型的输出上限。');
  if(result==='mock')throw new Fault(400,'model_runtime_mock','模拟模型仅可设置默认输出量和流式保活。');
  if(result!=='ok')throw new Error('Unknown model runtime result');
  return {requestId,version:input.expectedVersion+1};
}
