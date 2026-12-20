import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';

const money=z.string().regex(/^(0|[1-9][0-9]{0,8})$/).refine(v=>Number(v)<=100000000);
const settingsSchema=z.strictObject({
  welcome:money,low:money,invite:money,referral:money,
  units:z.int().min(1).max(1000000).nullable(),retentionDays:z.int().min(7).max(3650).nullable()
});
const common={expectedVersion:z.int().nonnegative(),reason:z.string().trim().min(3).max(160)};
export const operationsInput=z.discriminatedUnion('action',[
  z.strictObject({...common,action:z.literal('publish'),settings:settingsSchema}),
  z.strictObject({...common,action:z.literal('purge')})
]);
export type OpsSettings=z.infer<typeof settingsSchema>;
export type OpsPage={version:number;settings:OpsSettings;eligible:number;canWrite:boolean};

export async function readOperations(actor:string) {
  const {rows:[{page}]}=await store().db.query<{page:OpsPage|null}>('SELECT gateway.operations_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'operations_forbidden','无权查看运营与额度设置。');
  return page;
}

export async function changeOperations(actor:string,change:z.infer<typeof operationsInput>,recent:boolean) {
  if(/[\x00-\x1f]|(?:token_hash=|sb_secret_|sk-|sk_test_|sk_live_|mg_)[\w-]{12,}|\b[a-f\d]{56,64}\b/i.test(change.reason))
    throw new Fault(400,'operations_reason','请移除变更原因中的凭据。');
  const requestId=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:{result:string;version:number;removed?:number}}>(
    'SELECT gateway.operations_change($1,$2,$3,$4,$5,$6) AS result',
    [actor,requestId,change.expectedVersion,change.action==='publish'?JSON.stringify(change.settings):null,change.reason,recent]);
  switch(result.result){
    case 'ok':return {version:result.version,removed:result.removed,requestId};
    case 'forbidden':throw new Fault(403,'operations_forbidden','仅近期登录的系统管理员可以执行此操作。');
    case 'conflict':throw new Fault(409,'operations_conflict','设置版本已更新，请先重新加载。');
    case 'retention_disabled':throw new Fault(409,'retention_disabled','请先发布登录日志保留天数。');
    default:throw new Error('Unknown operations result');
  }
}
