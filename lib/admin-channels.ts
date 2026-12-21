import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import * as z from 'zod';
import { adminRole } from './admin';
import { channelCredentials, channelRoutingLock, completionEndpoint, environmentCredentials, sealCredential, type ChannelCredential } from './channel-credentials';
import { registeredFetch,httpHint,networkHint } from './channel-transport.mjs';
import { digest,store, transaction } from './data';
import { Fault } from './gateway';
import { openAiCompletion, openAiStream, UpstreamError, mockModel } from './upstream';
import { resolveLiveUpstreams, type LiveUpstream } from './upstream-config.mjs';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const upstreamId = z.string().regex(/^[A-Za-z0-9][\w./:@-]{0,127}$/);
const organization=z.string().trim().regex(/^org-[A-Za-z0-9_-]{1,100}$/).optional();
const probeModel = z.strictObject({upstreamModel:upstreamId,responseModel:upstreamId.optional(),streaming:z.boolean(),
  tokenField:z.enum(['max_tokens','max_completion_tokens'])});
const binding = probeModel.extend({model:slug,group:slug});
const policy = z.strictObject({priority:z.int().min(0).max(1000),weight:z.int().min(1).max(100),automaticFailover:z.boolean(),
  standbyChannelId:z.uuid().optional(),failoverThreshold:z.int().min(1).max(20).optional(),
  failoverCooldownSeconds:z.int().min(10).max(3600).optional(),autoPublishModels:z.array(upstreamId).max(20),
  autoPublishGroup:slug.optional(),discoveryIntervalMinutes:z.int().min(5).max(1440).optional()});
export const channelDraftInput = z.strictObject({name:z.string().trim().min(1).max(80),
  credentialRef:z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),bindings:z.array(binding).max(20),testModel:probeModel.optional(),
  parameters:z.strictObject({temperature:z.number().min(0).max(2).optional(),top_p:z.number().min(0).max(1).optional(),
    presence_penalty:z.number().min(-2).max(2).optional(),frequency_penalty:z.number().min(-2).max(2).optional(),seed:z.int().optional()}).optional(),
  headers:z.strictObject({'OpenAI-Project':z.string().regex(/^proj_[A-Za-z0-9_-]{1,100}$/).optional(),
    'X-Title':z.string().regex(/^[A-Za-z0-9 ._-]{1,80}$/).optional()}).optional(),
  organization,autoDisable:z.boolean().optional(),autoRecover:z.boolean().optional(),timeoutSeconds:z.int().min(1).max(25).optional(),tag:z.string().trim().max(48).optional(),
  selection:z.strictObject({defaultModel:upstreamId.optional(),models:z.array(upstreamId).max(100),groups:z.array(slug).max(20),
    redirects:z.record(z.string().regex(/^[A-Za-z0-9][\w./:@-]{0,192}$/),upstreamId).refine(m=>Object.keys(m).length<=100)}).optional(),
  policy,notes:z.string().trim().max(300).optional()}).refine(d=>!d.autoRecover||d.autoDisable===true);
export const channelProbeInput = z.strictObject({versionId:z.uuid(),binding:z.int().min(-1).max(19)});
export const credentialInput = z.strictObject({operationId:z.uuid(),type:z.enum(['official','compatible']),
  baseUrl:z.string().trim().max(500),apiKey:z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/)});
export const discoveryInput=z.strictObject({organization,credentialRef:z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/)});
const reasonSchema = z.string().trim().min(3).max(160);
export const channelPublishInput = z.strictObject({versionId:z.uuid(),reason:reasonSchema});
export const channelDisableInput = z.strictObject({reason:reasonSchema});
export const channelBulkInput = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('test'),channelIds:z.array(z.uuid()).min(1).max(20)}),
  z.strictObject({action:z.literal('enable'),channelIds:z.array(z.uuid()).min(1).max(20),reason:reasonSchema}),
  z.strictObject({action:z.literal('disable'),channelIds:z.array(z.uuid()).min(1).max(20),reason:reasonSchema}),
]);
export const channelPatrolInput = z.strictObject({scope:z.enum(['all','enabled']).default('enabled')});
export type ChannelBulkResult = {id:string;name:string|null;ok:boolean;status:string;message:string;passed?:number;total?:number};
export type ChannelPatrolResult = {id:string;name:string;ok:boolean;status:string;message:string;versionId:string|null};
export type ChannelPatrol = {scope:'all'|'enabled';items:ChannelPatrolResult[];
  summary:{total:number;succeeded:number;failed:number}};
export type ChannelHealthDay = {date:string;probesPassed:number;probesFailed:number;requests:number;settled:number;
  released:number;review:number;chargedMicros:string;averageMs:number|null};
export type ChannelHealthItem = {id:string;name:string;enabled:boolean;autoDisabledAt:Date|null;versionId:string|null;
  probes:{total:number;passed:number;failed:number;successRate:number|null;averageMs:number|null;
    lastStatus:string|null;lastAt:string|null;lastElapsedMs:number|null};
  traffic:{requests:number;settled:number;released:number;review:number;chargedMicros:string;
    averageMs:number|null;timedRequests:number}};
export type ChannelHealth = {days:7|15|30;timeZone:string;asOf:string;fromDay:string;throughDay:string;
  canPatrol:boolean;series:ChannelHealthDay[];items:ChannelHealthItem[]};

type Draft = z.infer<typeof channelDraftInput>;
type Config = Omit<Draft,'name'|'credentialRef'>;
type Binding = z.infer<typeof binding>;
type Version = {id:string;channel_id:string;name:string;credential_ref:string;credential_fingerprint:string;
  adapter:ChannelCredential['type'];config:Config;published_at:string|null};
type Channel = {id:string;draft_version_id:string;active_version_id:string|null;enabled:boolean;auto_disabled_at:Date|null;routing_generation:number};
type Probe = {binding:number;status:string;elapsedMs:number|null};
type Action = 'create'|'edit'|'probe_started'|'probe_finished'|'enable'|'disable'|'rollback';
type PricedBinding = {model_id:string;group_id:string;idx:number;rate_id:string;input_rate:string;cache_rate:string;
  output_rate:string;max_output_tokens:number};

async function requireAdmin(tx:PoolClient,userId:string) {
  const {rows:[row]} = await tx.query<{allowed:boolean}>("SELECT gateway.admin_role_for($1)='system_admin' AS allowed",[userId]);
  if (!row.allowed) throw new Fault(403,'channel_forbidden','当前账号没有渠道管理权限。');
}

async function audit(tx:PoolClient,userId:string,requestId:string,action:Action,reason:string,details:object,outcome='success') {
  await tx.query('SELECT gateway.audit_channel($1,$2,$3,$4,$5,$6)',[userId,requestId,'channel.'+action,outcome,reason,JSON.stringify(details)]);
}

function effectiveCredential(version:Version,registry:ChannelCredential[]) {
  const credential = registry.find(item=>item.ref===version.credential_ref && item.fingerprint===version.credential_fingerprint);
  if (!credential) throw new Fault(409,'channel_credential_changed','原密钥引用已缺失、撤销或变更，请建立新版本。');
  return credential;
}

async function getChannel(tx:PoolClient,id:string) {
  const {rows:[channel]} = await tx.query<Channel>('SELECT * FROM gateway.channels WHERE id=$1 FOR UPDATE',[id]);
  if (!channel) throw new Fault(404,'channel_not_found','渠道不存在。');
  return channel;
}

async function getVersion(tx:PoolClient,channelId:string,id:string) {
  const {rows:[version]} = await tx.query<Version>('SELECT * FROM gateway.channel_versions WHERE channel_id=$1 AND id=$2',[channelId,id]);
  if (!version) throw new Fault(404,'channel_version_not_found','渠道版本不存在。');
  return version;
}

const latestProbes = `SELECT DISTINCT ON (binding) binding,status,rate_id FROM gateway.channel_probes
  WHERE version_id=$1 ORDER BY binding,started_at DESC,id DESC`;

async function resolveBindings(tx:PoolClient,bindings:Binding[]) {
  const {rows} = await tx.query<PricedBinding>(`SELECT m.id AS model_id,g.id AS group_id,b.ordinality::int-1 AS idx,r.id AS rate_id,
    r.input_micros_per_mtok::text AS input_rate,r.cached_input_micros_per_mtok::text AS cache_rate,
    r.output_micros_per_mtok::text AS output_rate,m.max_output_tokens
    FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS b(value,ordinality)
    JOIN gateway.models m ON m.code=(b.value->>'model')
    JOIN gateway.pricing_groups g ON g.code=(b.value->>'group')
    JOIN gateway.model_rates r ON r.model_id=m.id AND r.group_id=g.id AND r.closed_at IS NULL
    ORDER BY b.ordinality`,[JSON.stringify(bindings)]);
  if (rows.length!==bindings.length) throw new Fault(409,'channel_binding_unpriced','请先配置模型、分组和对应费率。');
  return rows;
}

async function validatePolicy(tx:PoolClient,channelId:string,config:Config) {
  const {bindings,policy:spec} = config;
  if (spec.standbyChannelId===channelId || (spec.automaticFailover && !spec.standbyChannelId)) {
    throw new Fault(400,'channel_standby_required','请选择其他渠道作为自动切换的候选。');
  }
  if (spec.standbyChannelId) {
    const { rows:[standby] } = await tx.query<{config:Config}>(`SELECT v.config FROM gateway.channels c
      JOIN gateway.channel_versions v ON v.id=coalesce(CASE WHEN c.enabled OR c.auto_disabled_at IS NOT NULL THEN c.active_version_id END,c.draft_version_id)
      WHERE c.id=$1`,[spec.standbyChannelId]);
    if (!standby || (spec.automaticFailover && (!bindings.length || bindings.some(item=>!standby.config.bindings.some(
      candidate=>candidate.model===item.model && candidate.group===item.group && (!item.streaming || candidate.streaming)))))) {
      throw new Fault(409,'channel_standby_unmapped','候选渠道必须覆盖相同模型、分组和流式能力。');
    }
  }
  if (new Set(spec.autoPublishModels).size!==spec.autoPublishModels.length ||
      spec.autoPublishModels.some(model=>!bindings.some(item=>item.group===spec.autoPublishGroup && item.upstreamModel===model))) {
    throw new Fault(400,'channel_auto_publish_unmapped','自动上线清单只能包含指定分组内已手工绑定并定价的上游模型。');
  }
}

function rejectSecretText(text:string,registry:ChannelCredential[]) {
  if (registry.some(key=>key.apiKey && text.includes(key.apiKey))) {
    throw new Fault(400,'channel_secret_in_text','请勿在渠道信息或变更原因填入密钥。');
  }
}

export async function saveChannel(userId:string,draft:Draft,id?:string) {
  const requestId = randomUUID();
  const channelId = id ?? randomUUID();
  const {name,credentialRef,...config} = draft;
  return transaction(async tx=>{
    await requireAdmin(tx,userId);
    const registry=await channelCredentials(tx);
    rejectSecretText([name,config.notes??'',JSON.stringify(draft)].join('\n'),registry);
    const credential = registry.find(entry=>entry.ref===credentialRef && entry.fingerprint);
    if (!credential) throw new Fault(400,'channel_credential_missing','请选择服务端已登记且可用的密钥引用。');
    if (config.bindings.some(item=>item.model===mockModel) || new Set(config.bindings.map(item=>item.model+' '+item.group)).size!==config.bindings.length) {
      throw new Fault(400,'channel_binding_duplicate','同一个模型与分组只能绑定一次，模拟模型由系统管理。');
    }
    // Lock ordering is consistent with enable/disable. Policy checks see committed drafts of other channels.
    await tx.query('SELECT pg_advisory_xact_lock($1)',[channelRoutingLock]);
    const previous = id ? await getChannel(tx,id) : null;
    await resolveBindings(tx,config.bindings);
    await validatePolicy(tx,channelId,config);
    if (!previous) await tx.query('INSERT INTO gateway.channels(id) VALUES ($1)',[channelId]);
    const {rows:[{id:versionId}]} = await tx.query<{id:string}>(`INSERT INTO gateway.channel_versions
      (channel_id,name,credential_ref,credential_fingerprint,adapter,config) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [channelId,name,credentialRef,credential.fingerprint,credential.type,JSON.stringify(config)]);
    await tx.query('UPDATE gateway.channels SET draft_version_id=$2 WHERE id=$1',[channelId,versionId]);
    await audit(tx,userId,requestId,id?'edit':'create','draft_saved',{channelId,versionId,previousDraft:previous?.draft_version_id??null});
    return {id:channelId,versionId,requestId};
  });
}

export async function registerCredential(user:string,input:z.infer<typeof credentialInput>,recent:boolean) {
  return transaction(async tx=>{
    await requireAdmin(tx,user);
    if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后登记供应商密钥。');
    let endpoint:string;
    try {
      if(input.type==='official' && input.baseUrl)throw new Error();
      const base=input.type==='compatible'?new URL(input.baseUrl):null;
      if(base && /^\/*$/.test(base.pathname))base.pathname='/v1';
      if(base && /\/(models|responses)\/*$/i.test(base.pathname))throw Error();
      endpoint=input.type==='official'?'https://api.openai.com/v1/chat/completions':completionEndpoint(base!.href);
    }catch{throw new Fault(400,'channel_endpoint_invalid','请填写供应商的公网 HTTPS API 地址，保留 /v1 等路径，不含端口、账号或查询参数。');}
    if(endpoint.includes(input.apiKey))throw new Fault(400,'channel_endpoint_invalid','API 地址中不能包含供应商密钥。');
    const ref='db-'+input.operationId;
    if(environmentCredentials().some(item=>item.ref===ref))throw new Fault(409,'channel_reference_used','密钥引用已被占用。');
    const fingerprint=digest('channel-credential',JSON.stringify([ref,input.type,endpoint,input.apiKey])).toString('hex');
    const ciphertext=sealCredential(ref,input.type,endpoint,input.apiKey);
    const inserted=await tx.query('INSERT INTO gateway.channel_secrets(ref,adapter,endpoint,ciphertext,fingerprint) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [ref,input.type,endpoint,ciphertext,fingerprint]);
    if(inserted.rowCount)await audit(tx,user,randomUUID(),'create','credential_registered',{credentialRef:ref,type:input.type});
    else {
      const {rows:[old]}=await tx.query('SELECT fingerprint FROM gateway.channel_secrets WHERE ref=$1',[ref]);
      if(old?.fingerprint!==fingerprint)throw new Fault(409,'credential_operation_reused','登记内容已变更，请重新登记。');
    }
    return {ref,type:input.type,endpoint,available:true};
  });
}

export async function discoverModels(user:string,{credentialRef:ref,organization}:z.infer<typeof discoveryInput>) {
  const credential=await transaction(async tx=>{
    await requireAdmin(tx,user);
    const sandbox=await tx.query('SELECT 1 FROM gateway.stripe_sandbox WHERE enabled');
    if(sandbox.rowCount || process.env.ENABLE_OPENAI!=='1')throw new Fault(409,'channel_discovery_disabled','当前环境已关闭上游连接，可手动填写模型 ID。');
    const entry=(await channelCredentials(tx)).find(item=>item.ref===ref && item.fingerprint);
    if(!entry)throw new Fault(400,'channel_credential_missing','请选择已登记且可用的密钥。');
    return entry;
  });
  const key=credential.apiKey;
  try{
    const url=new URL(credential.endpoint.replace(/\/chat\/completions$/,'/models'));
    const request=credential.registeredInConsole?registeredFetch:fetch;
    const r=await request(url,{headers:{Authorization:'Bearer '+key,...(organization?{'OpenAI-Organization':organization}:{})},
      redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)});
    if(!r.ok || !r.body){await r.body?.cancel();throw new Fault(502,'channel_discovery_failed',httpHint(r.status));}
    const reader=r.body.getReader(), chunks:Uint8Array[]=[];
    let size=0;
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>1048576){await reader.cancel();throw new Error();}
      chunks.push(value);
    }
    const rows=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
    if(!Array.isArray(rows))throw new Error();
    const ids=rows.map(row=>row?.id).filter((id):id is string=>typeof id==='string' && upstreamId.safeParse(id).success && !id.includes(key));
    return {models:[...new Set(ids)].sort()};
  }catch(e){
    if(e instanceof Fault)throw e;
    throw new Fault(502,'channel_discovery_failed',e instanceof SyntaxError?'目录返回的不是 JSON，请核对 /v1/models 路径。':
      e instanceof TypeError || (e instanceof Error && e.name==='TimeoutError')?networkHint(e):'模型目录格式不符或超过 1 MB，可手动填写模型 ID。');
  }
}

export async function listChannels(userId:string) {
  const role = await adminRole(userId);
  if (role!=='system_admin' && role!=='operator') throw new Fault(403,'channel_forbidden','当前账号没有渠道查看权限。');
  const canWrite = role==='system_admin';
  const {db} = await store();
  const registry = await channelCredentials(db);
  const {rows} = await db.query<Channel & {versions:(Version & {probes:Probe[]})[]}>(`SELECT c.*,coalesce((SELECT jsonb_agg(v) FROM (
    SELECT v.*,coalesce((SELECT jsonb_agg(p) FROM (SELECT DISTINCT ON (binding) binding,status,elapsed_ms AS "elapsedMs"
      FROM gateway.channel_probes WHERE version_id=v.id ORDER BY binding,started_at DESC,id DESC) p),'[]'::jsonb) AS probes
    FROM gateway.channel_versions v WHERE v.channel_id=c.id AND (v.id=c.draft_version_id OR v.published_at IS NOT NULL)
    ORDER BY (v.id=c.draft_version_id OR v.id=c.active_version_id) DESC,v.created_at DESC LIMIT 21) v),'[]'::jsonb) AS versions
    FROM gateway.channels c ORDER BY c.created_at DESC,c.id DESC`);
  const summarize = (version:Version & {probes:Probe[]})=>{
    const common = {id:version.id,name:version.name,type:version.adapter,publishedAt:version.published_at,probes:version.probes};
    const credential = registry.find(item=>item.ref===version.credential_ref && item.fingerprint===version.credential_fingerprint);
    if (!canWrite) return {...common,bindings:version.config.bindings.map(({model,group})=>({model,group}))};
    return {...common,...version.config,credentialRef:version.credential_ref,credentialAvailable:!!credential,endpoint:credential?.endpoint??null};
  };
  const items = rows.map(channel=>{
    const versions = channel.versions.map(summarize);
    return {id:channel.id,enabled:channel.enabled,autoDisabledAt:channel.auto_disabled_at,active:versions.find(version=>version.id===channel.active_version_id)??null,
      draft:versions.find(version=>version.id===channel.draft_version_id)??null,
      history:canWrite ? versions.filter(version=>version.publishedAt) : []};
  });
  if (!canWrite) return {items,canWrite};
  const [{rows:pairs},{rows:groups}] = await Promise.all([db.query<{model:string;group:string;managed:boolean;upstreamModel:string;context:number;output:number;
    inputRate:string;cacheRate:string;outputRate:string;multiplier:number}>(`SELECT m.code AS model,g.code AS "group",
    EXISTS (SELECT 1 FROM gateway.channel_routes cr WHERE cr.model_id=m.id AND cr.group_id=g.id) AS managed,
    m.upstream_model AS "upstreamModel",m.max_context_tokens AS context,m.max_output_tokens AS output,
    r.input_micros_per_mtok::text AS "inputRate",r.cached_input_micros_per_mtok::text AS "cacheRate",
    r.output_micros_per_mtok::text AS "outputRate",r.multiplier_bps AS multiplier
    FROM gateway.model_rates r JOIN gateway.models m ON m.id=r.model_id JOIN gateway.pricing_groups g ON g.id=r.group_id
    WHERE r.closed_at IS NULL AND m.code<>$1 ORDER BY m.code,g.code`,[mockModel]),
    db.query<{code:string}>('SELECT code FROM gateway.pricing_groups WHERE enabled ORDER BY code')]);
  const legacy = resolveLiveUpstreams().flatMap(provider=>provider.groups.map(group=>{
    const stored = pairs.find(pair=>pair.model===provider.alias && pair.group===group.code);
    const matches = stored && stored.upstreamModel===provider.model && stored.context===provider.maxContextTokens &&
      stored.output===provider.maxOutputTokens && stored.inputRate===provider.inputMicros && stored.cacheRate===provider.cacheMicros &&
      stored.outputRate===provider.outputMicros && stored.multiplier===group.multiplierBps;
    return {model:provider.alias,group:group.code,status:stored?.managed?'managed':matches?'ready':'mismatch',
      credentialRegistered:registry.some(entry=>entry.endpoint===provider.endpoint && entry.apiKey===provider.apiKey)};
  }));
  const options = pairs.map(({model,group,upstreamModel})=>({model,group,upstreamModel}));
  const tags = summarizeTags(rows.map(row=>{
    const current = row.versions.find(version=>version.id===(row.active_version_id ?? row.draft_version_id)) ?? row.versions.find(version=>version.id===row.draft_version_id);
    return current?.config.tag;
  }));
  return {items,canWrite,options,groups:groups.map(g=>g.code),credentials:registry.map(({ref,type,endpoint,fingerprint})=>({ref,type,endpoint,available:!!fingerprint})),
    legacy,tags,policyExecution:'weighted_failover'};
}

export function summarizeTags(tags:(string|undefined|null)[]){
  const counts = new Map<string,number>();
  for (const raw of tags) {
    const tag = raw?.trim();
    if (tag) counts.set(tag,(counts.get(tag)??0)+1);
  }
  return [...counts.entries()].map(([tag,count])=>({tag,count})).sort((a,b)=>b.count-a.count||a.tag.localeCompare(b.tag));
}

type BulkOutcome = {channelId:string;ok:boolean;status:string;message:string;passed?:number;total?:number};

async function bulkOne(userId:string,channelId:string,action:'test'|'enable'|'disable',reason:string,recent:boolean):Promise<BulkOutcome> {
  if (action==='disable') {
    await changeChannel(userId,channelId,'disable',reason);
    return {channelId,ok:true,status:'disabled',message:'渠道已停用。'};
  }
  const {db} = await store();
  const {rows:[channel]} = await db.query<Channel>(`SELECT id,draft_version_id,active_version_id,enabled
    FROM gateway.channels WHERE id=$1`,[channelId]);
  if (!channel) throw new Fault(404,'channel_not_found','渠道不存在。');
  if (action==='enable') {
    if (!channel.draft_version_id) throw new Fault(409,'channel_binding_required','该渠道还没有可启用的版本。');
    await changeChannel(userId,channelId,'enable',reason,channel.draft_version_id,recent);
    return {channelId,ok:true,status:'enabled',message:'渠道已启用。'};
  }
  const versionId = channel.draft_version_id;
  if (!versionId) throw new Fault(409,'channel_binding_required','该渠道还没有可测试的版本。');
  const {rows:[version]} = await db.query<Version>('SELECT * FROM gateway.channel_versions WHERE id=$1',[versionId]);
  const bindings = version.config.bindings;
  if (!bindings.length) throw new Fault(409,'channel_binding_required','至少绑定一个模型与分组。');
  const registry = await channelCredentials(db);
  if (!registry.some(item=>item.ref===version.credential_ref && item.fingerprint===version.credential_fingerprint)) {
    throw new Fault(409,'channel_credential_changed','原密钥引用已缺失、撤销或变更，请建立新版本。');
  }
  let passed = 0;
  for (const [index] of bindings.entries()) {
    try {
      const result = await probeChannel(userId,channelId,{versionId:version.id,binding:index});
      if (result.status!=='passed') {
        return {channelId,ok:false,status:result.status,passed,total:bindings.length,
          message:`第 ${index+1} 项连接测试未通过（${result.status}），已停止。`};
      }
      passed++;
    } catch (error) {
      if (error instanceof Fault) return {channelId,ok:false,status:error.code,passed,total:bindings.length,message:error.message};
      throw error;
    }
  }
  return {channelId,ok:true,status:'passed',passed,total:bindings.length,message:`测试完成，通过 ${passed} / ${bindings.length}。`};
}

export async function bulkChannels(userId:string,input:z.infer<typeof channelBulkInput>,recent:boolean) {
  const role = await adminRole(userId);
  if (role!=='system_admin') throw new Fault(403,'channel_forbidden','当前账号没有渠道管理权限。');
  if (input.action!=='test' && !recent) throw new Fault(403,'admin_recent_auth_required','请重新登录后再批量启停渠道。');
  const reason = input.action==='test' ? 'bulk_test' : input.reason;
  const registry = await channelCredentials();
  rejectSecretText(reason,registry);
  const results:BulkOutcome[] = [];
  const seen = new Set<string>();
  for (const id of input.channelIds) {
    if (seen.has(id)) { results.push({channelId:id,ok:false,status:'duplicate',message:'重复的渠道。'}); continue; }
    seen.add(id);
    try { results.push(await bulkOne(userId,id,input.action,reason,recent)); }
    catch (error) {
      if (error instanceof Fault) results.push({channelId:id,ok:false,status:error.code,message:error.message});
      else throw error;
    }
  }
  const {db} = await store();
  const {rows:names} = await db.query<{id:string;name:string}>(`SELECT c.id, coalesce(v.name,c.id::text) AS name
    FROM gateway.channels c LEFT JOIN gateway.channel_versions v ON v.id=c.draft_version_id WHERE c.id=ANY($1::uuid[])`,
  [input.channelIds]);
  const byId = new Map(names.map(row=>[row.id,row.name]));
  const items:ChannelBulkResult[] = results.map(item=>({id:item.channelId,name:byId.get(item.channelId)??null,ok:item.ok,
    status:item.status,message:item.message,...(item.passed!==undefined?{passed:item.passed,total:item.total}:{})}));
  return {action:input.action,items,summary:{total:items.length,succeeded:items.filter(item=>item.ok).length,failed:items.filter(item=>!item.ok).length}};
}

export async function probeChannel(userId:string,channelId:string,{versionId,binding:index}:z.infer<typeof channelProbeInput>) {
  const probeId = randomUUID();
  const {candidate,credential,price,version,generation,parameters,headers} = await transaction(async tx=>{
    await requireAdmin(tx,userId);
    await tx.query('SELECT pg_advisory_xact_lock_shared(961020032)');
    const sandbox = await tx.query('SELECT 1 FROM gateway.stripe_sandbox WHERE enabled');
    if (sandbox.rowCount || process.env.ENABLE_OPENAI!=='1') throw new Fault(409,'channel_probe_disabled','当前环境已关闭真实上游请求。');
    const version = await getVersion(tx,channelId,versionId);
    const credential = effectiveCredential(version,await channelCredentials(tx));
    const {rows:[channel]}=await tx.query<Channel>('SELECT routing_generation FROM gateway.channels WHERE id=$1',[channelId]);
    const candidate = index===-1 ? version.config.testModel : version.config.bindings[index];
    if (!candidate) throw new Fault(400,'channel_probe_model_missing','请选择该版本中的测试模型。');
    if (candidate.streaming && process.env.ENABLE_UPSTREAM_STREAMING!=='1') {
      throw new Fault(409,'channel_stream_disabled','当前环境已关闭流式上游请求。');
    }
    const [price] = index<0 ? [] : await resolveBindings(tx,[version.config.bindings[index]]);
    await tx.query(`UPDATE gateway.channel_probes SET status='unverified',finished_at=clock_timestamp()
      WHERE version_id=$1 AND binding=$2 AND status='pending' AND started_at<clock_timestamp()-interval '75 seconds'`,[versionId,index]);
    const {rowCount} = await tx.query(`INSERT INTO gateway.channel_probes(id,version_id,binding,rate_id,status)
      VALUES ($1,$2,$3,$4,'pending') ON CONFLICT DO NOTHING`,[probeId,versionId,index,price?.rate_id??null]);
    if (!rowCount) throw new Fault(409,'channel_probe_pending','该模型已有未完成的测试。');
    await audit(tx,userId,probeId,'probe_started','test_started',{channelId,versionId,probeId,binding:index});
    return {candidate,credential,price,version,generation:channel.routing_generation,parameters:version.config.parameters,headers:version.config.headers};
  });

  const maxTokens = Math.min(price?.max_output_tokens??8,8);
  const upstream:LiveUpstream = {mode:credential.type,organization:version.config.organization,timeoutSeconds:version.config.timeoutSeconds,parameters,headers:headers as Record<string,string>|undefined,endpoint:credential.endpoint,apiKey:credential.apiKey,
    registeredInConsole:credential.registeredInConsole,
    model:candidate.upstreamModel,responseModel:candidate.responseModel??candidate.upstreamModel,tokenField:candidate.tokenField,
    streaming:candidate.streaming,alias:candidate.upstreamModel,groups:[],maxContextTokens:128,maxOutputTokens:maxTokens,
    inputMicros:price?.input_rate??'0',cacheMicros:price?.cache_rate??'0',outputMicros:price?.output_rate??'0'};
  const input = {model:candidate.upstreamModel,messages:[{role:'user',content:'Reply OK.'}],max_completion_tokens:maxTokens};
  const started = Date.now();
  let status = 'passed',hint='',stage='非流式';
  let cacheVerified = false;
  try {
    const completion = await openAiCompletion(input,upstream);
    if(candidate.streaming)stage='流式';
    const streamed = candidate.streaming ? await openAiStream(input,upstream,()=>{}) : null;
    cacheVerified = completion.cacheReported && (!streamed || streamed.cacheReported);
  } catch (error) {
    hint=stage+' · '+(error instanceof UpstreamError && error.hint || '请检查模型响应格式、Token 统计和输出上限。');
    status = error instanceof UpstreamError ? error.category : 'unverified';
  }
  const elapsedMs = Date.now()-started;
  let disabled=false,recovered=false;
  const mayDisable=index>=0&&status==='auth_failed'&&version.config.autoDisable;
  const mayRecover=index>=0&&status==='passed'&&version.config.autoRecover;
  const requestId = randomUUID();
  await transaction(async tx=>{
    if(mayDisable||mayRecover){
      await tx.query('SELECT pg_advisory_xact_lock_shared(961020032)');
      await tx.query('SELECT pg_advisory_xact_lock($1)',[channelRoutingLock]);
    }
    const updated = await tx.query(`UPDATE gateway.channel_probes SET status=$2,elapsed_ms=$3,finished_at=clock_timestamp(),cache_usage_verified=$4
      WHERE id=$1 AND status='pending'`,[probeId,status,elapsedMs,cacheVerified]);
    if (!updated.rowCount) throw new Fault(409,'channel_probe_finished','测试结果已失效，请查询最新状态。');
    if(mayDisable||mayRecover){
      const active=await getChannel(tx,channelId);
      if(active.active_version_id===versionId&&active.routing_generation===generation){
        await requireAdmin(tx,userId);
        if(mayDisable&&active.enabled){
          await tx.query(`UPDATE gateway.channels SET enabled=false,auto_disabled_at=clock_timestamp(),
            routing_generation=routing_generation+1 WHERE id=$1`,[channelId]);
          await audit(tx,userId,randomUUID(),'disable','probe_auth_failed',{channelId,versionId,probeId,before:true,after:false});
          disabled=true;
        }else if(mayRecover&&active.auto_disabled_at){
          recovered=await recoverChannel(tx,active,version,userId);
        }
      }
    }
    await audit(tx,userId,requestId,'probe_finished',status,{channelId,versionId,probeId,binding:index,elapsedMs},status==='passed'?'success':'denied');
  });
  return {probeId,status,elapsedMs,requestId,disabled,recovered,hint};
}

// Restore the same published version after every current binding passes a
// fresh probe. A manual stop clears the marker and always takes precedence.
async function recoverChannel(tx:PoolClient,channel:Channel,version:Version,userId:string) {
  if(process.env.ENABLE_OPENAI!=='1'||(await tx.query('SELECT 1 FROM gateway.stripe_sandbox WHERE enabled')).rowCount)return false;
  let bindings:PricedBinding[];
  try{
    effectiveCredential(version,await channelCredentials(tx));
    await validatePolicy(tx,channel.id,version.config);
    bindings=await resolveBindings(tx,version.config.bindings);
  }catch(error){if(error instanceof Fault)return false;throw error;}
  if(!bindings.length)return false;
  const {rows:probes}=await tx.query<{binding:number;status:string;rate_id:string;cache_usage_verified:boolean;fresh:boolean}>(`
    SELECT DISTINCT ON (binding) binding,status,rate_id,cache_usage_verified,
      started_at >= (SELECT auto_disabled_at FROM gateway.channels WHERE id=$2) AS fresh
    FROM gateway.channel_probes WHERE version_id=$1 ORDER BY binding,started_at DESC,id DESC`,[version.id,channel.id]);
  if(bindings.some(item=>!probes.some(p=>p.binding===item.idx&&p.fresh&&p.status==='passed'&&p.rate_id===item.rate_id&&
    (version.adapter!=='compatible'||item.input_rate===item.cache_rate||p.cache_usage_verified))))return false;
  await tx.query(`UPDATE gateway.channel_failover SET consecutive_failures=0,cooldown_until=NULL,updated_at=clock_timestamp()
    WHERE channel_id=$1`,[channel.id]);
  await tx.query(`UPDATE gateway.channels SET enabled=true,auto_disabled_at=NULL,routing_generation=routing_generation+1
    WHERE id=$1`,[channel.id]);
  await tx.query('SELECT gateway.audit_channel($1,$2,$3,$4,$5,$6)',[userId,randomUUID(),'channel.failover','success','probe_recovered',
    JSON.stringify({channelId:channel.id,versionId:version.id,bindings:bindings.length})]);
  return true;
}

export async function patrolChannels(userId:string,input:z.infer<typeof channelPatrolInput>,recent:boolean) {
  const role = await adminRole(userId);
  if (role!=='system_admin') throw new Fault(403,'channel_forbidden','当前账号没有渠道管理权限。');
  if (!recent) throw new Fault(403,'admin_recent_auth_required','请重新登录后再执行全站巡检。');
  const {db} = await store();
  const {rows:channels} = await db.query<{id:string;enabled:boolean;draft_version_id:string|null;active_version_id:string|null;name:string|null;recoverable:boolean}>(
    `SELECT c.id,c.enabled,c.draft_version_id,c.active_version_id,
       (c.auto_disabled_at IS NOT NULL AND active.config->>'autoRecover'='true') AS recoverable,
       coalesce(CASE WHEN c.enabled OR (c.auto_disabled_at IS NOT NULL AND active.config->>'autoRecover'='true')
         THEN active.name ELSE draft.name END,c.id::text) AS name
     FROM gateway.channels c
     LEFT JOIN gateway.channel_versions active ON active.id=c.active_version_id
     LEFT JOIN gateway.channel_versions draft ON draft.id=c.draft_version_id
     ${input.scope==='enabled'?"WHERE c.enabled OR (c.auto_disabled_at IS NOT NULL AND active.config->>'autoRecover'='true')":''} ORDER BY c.created_at DESC,c.id DESC`);
  const items:ChannelPatrolResult[] = [];
  for (const channel of channels) {
    const name = channel.name ?? channel.id;
    const versionId = channel.enabled||channel.recoverable ? channel.active_version_id : channel.draft_version_id;
    if (!versionId) { items.push({id:channel.id,name,ok:false,status:'channel_binding_required',message:'该渠道没有可巡检的版本。',versionId:null}); continue; }
    let result:ChannelPatrolResult;
    try {
      const {rows:[version]} = await db.query<Version>('SELECT * FROM gateway.channel_versions WHERE channel_id=$1 AND id=$2',[channel.id,versionId]);
      const bindings = version.config.bindings;
      if (!bindings.length) { items.push({id:channel.id,name,ok:false,status:'channel_binding_required',message:'至少绑定一个模型与分组。',versionId}); continue; }
      const registry = await channelCredentials(db);
      if (!registry.some(entry=>entry.ref===version.credential_ref && entry.fingerprint===version.credential_fingerprint)) {
        throw new Fault(409,'channel_credential_changed','原密钥引用已缺失、撤销或变更，请建立新版本。');
      }
      let passed = 0,recovered=false;
      let failure:ChannelPatrolResult|null = null;
      for (const [index] of bindings.entries()) {
        try {
          const probe = await probeChannel(userId,channel.id,{versionId:version.id,binding:index});
          if (probe.status!=='passed') {
            failure = {id:channel.id,name,ok:false,status:probe.status,versionId,
              message:`第 ${index+1} 项连接测试未通过（${probe.status}），已停止。`};
            break;
          }
          passed++;
          recovered ||= probe.recovered;
        } catch (error) {
          if (!(error instanceof Fault)) throw error;
          failure = {id:channel.id,name,ok:false,status:error.code,versionId,message:error.message};
          break;
        }
      }
      result = failure ?? {id:channel.id,name,ok:true,status:'passed',versionId,
        message:`巡检通过，${passed} / ${bindings.length} 项绑定全部通过。${recovered?'渠道已恢复。':''}`};
    } catch (error) {
      if (!(error instanceof Fault)) throw error;
      result = {id:channel.id,name,ok:false,status:error.code,versionId,message:error.message};
    }
    items.push(result);
  }
  return {scope:input.scope,items,summary:{total:items.length,succeeded:items.filter(item=>item.ok).length,
    failed:items.filter(item=>!item.ok).length}} satisfies ChannelPatrol;
}

export async function channelHealth(userId:string,tz:string,days:7|15|30):Promise<ChannelHealth> {
  const role = await adminRole(userId);
  if (role!=='system_admin' && role!=='operator') throw new Fault(403,'channel_forbidden','当前账号没有渠道查看权限。');
  const canPatrol = role==='system_admin';
  const {db} = await store();
  const {rows:[bounds]} = await db.query<{today:string;firstDay:string}>(
    `SELECT to_char((now() AT TIME ZONE $1)::date,'YYYY-MM-DD') AS today,
      to_char((now() AT TIME ZONE $1)::date - ($2::int - 1),'YYYY-MM-DD') AS "firstDay"`,[tz,days]);
  const {rows:probeSeries} = await db.query<{date:string;passed:number;failed:number}>(
    `WITH bounds AS (SELECT $2::date AS today),
     totals AS (SELECT (started_at AT TIME ZONE $1)::date AS day,
       count(*) FILTER (WHERE status='passed')::int AS passed,
       count(*) FILTER (WHERE status NOT IN ('passed','pending'))::int AS failed
       FROM gateway.channel_probes CROSS JOIN bounds
       WHERE started_at >= ((today - ($3::int - 1))::timestamp AT TIME ZONE $1)
         AND started_at < ((today + 1)::timestamp AT TIME ZONE $1)
       GROUP BY 1)
     SELECT to_char(bounds.today - ($3::int - 1) + dates.day_offset,'YYYY-MM-DD') AS date,
       coalesce(totals.passed,0) AS passed,coalesce(totals.failed,0) AS failed
     FROM bounds CROSS JOIN generate_series(0,$3::int - 1) AS dates(day_offset)
     LEFT JOIN totals ON totals.day=bounds.today - ($3::int - 1) + dates.day_offset
     ORDER BY dates.day_offset`,[tz,bounds.today,days]);
  const {rows:usageSeries} = await db.query<{date:string;requests:number;settled:number;released:number;review:number;charged:string;averageMs:number|null}>(
    `WITH bounds AS (SELECT $2::date AS today),
     totals AS (SELECT (created_at AT TIME ZONE $1)::date AS day,count(*)::int AS requests,
       count(*) FILTER (WHERE status='settled')::int AS settled,count(*) FILTER (WHERE status='released')::int AS released,
       count(*) FILTER (WHERE status='review')::int AS review,
       coalesce(sum(charged_micros) FILTER (WHERE status='settled'),0)::text AS charged,
       avg(duration_ms) FILTER (WHERE status='settled')::float8 AS latency
       FROM gateway.usage_requests CROSS JOIN bounds
       WHERE channel_version_id IS NOT NULL
         AND created_at >= ((today - ($3::int - 1))::timestamp AT TIME ZONE $1)
         AND created_at < ((today + 1)::timestamp AT TIME ZONE $1)
       GROUP BY 1)
     SELECT to_char(bounds.today - ($3::int - 1) + dates.day_offset,'YYYY-MM-DD') AS date,
       coalesce(totals.requests,0) AS requests,coalesce(totals.settled,0) AS settled,coalesce(totals.released,0) AS released,
       coalesce(totals.review,0) AS review,coalesce(totals.charged,'0') AS charged,totals.latency AS "averageMs"
     FROM bounds CROSS JOIN generate_series(0,$3::int - 1) AS dates(day_offset)
     LEFT JOIN totals ON totals.day=bounds.today - ($3::int - 1) + dates.day_offset
     ORDER BY dates.day_offset`,[tz,bounds.today,days]);
  const usageByDay = new Map(usageSeries.map(row=>[row.date,row]));
  const series:ChannelHealthDay[] = probeSeries.map(row=>{
    const usage = usageByDay.get(row.date);
    return {date:row.date,probesPassed:row.passed,probesFailed:row.failed,requests:usage?.requests??0,settled:usage?.settled??0,
      released:usage?.released??0,review:usage?.review??0,chargedMicros:usage?.charged??'0',averageMs:usage?.averageMs??null};
  });
  const {rows:channels} = await db.query<{id:string;name:string;enabled:boolean;auto_disabled_at:Date|null;version_id:string|null}>(
    `SELECT c.id,coalesce(v.name,c.id::text) AS name,c.enabled,c.auto_disabled_at,
      coalesce(CASE WHEN c.enabled OR c.auto_disabled_at IS NOT NULL THEN c.active_version_id END,c.draft_version_id) AS version_id
     FROM gateway.channels c LEFT JOIN gateway.channel_versions v
       ON v.id=coalesce(CASE WHEN c.enabled OR c.auto_disabled_at IS NOT NULL THEN c.active_version_id END,c.draft_version_id)
     ORDER BY c.created_at DESC,c.id DESC`);
  const {rows:items} = await db.query<{channel_id:string;version_id:string|null;
    probes_total:number;probes_passed:number;probes_failed:number;probes_avg:number|null;
    last_status:string|null;last_at:Date|string|null;last_elapsed:number|null;
    requests:number;settled:number;released:number;review:number;charged:string;traffic_avg:number|null;timed:number}>(`
    SELECT c.id AS channel_id,coalesce(CASE WHEN c.enabled THEN c.active_version_id END,c.draft_version_id) AS version_id,
      coalesce(p.total,0) AS probes_total,coalesce(p.passed,0) AS probes_passed,coalesce(p.failed,0) AS probes_failed,p.avg AS probes_avg,
      latest.status AS last_status,latest.started_at AS last_at,latest.elapsed_ms AS last_elapsed,
      coalesce(u.requests,0) AS requests,coalesce(u.settled,0) AS settled,coalesce(u.released,0) AS released,coalesce(u.review,0) AS review,
      coalesce(u.charged,'0') AS charged,u.avg AS traffic_avg,coalesce(u.timed,0) AS timed
    FROM gateway.channels c
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE p.status<>'pending')::int AS total,
      count(*) FILTER (WHERE p.status='passed')::int AS passed,
      count(*) FILTER (WHERE p.status NOT IN ('passed','pending'))::int AS failed,
      avg(p.elapsed_ms) FILTER (WHERE p.status<>'pending')::float8 AS avg
      FROM gateway.channel_probes p JOIN gateway.channel_versions v ON v.id=p.version_id
      WHERE v.channel_id=c.id AND p.started_at >= (($2::date - ($3::int - 1))::timestamp AT TIME ZONE $1)
        AND p.started_at < (($2::date + 1)::timestamp AT TIME ZONE $1)) p ON true
    LEFT JOIN LATERAL (SELECT p.status,p.started_at,p.elapsed_ms FROM gateway.channel_probes p
      JOIN gateway.channel_versions v ON v.id=p.version_id
      WHERE v.channel_id=c.id AND p.started_at >= (($2::date - ($3::int - 1))::timestamp AT TIME ZONE $1)
        AND p.started_at < (($2::date + 1)::timestamp AT TIME ZONE $1)
      ORDER BY p.started_at DESC,p.id DESC LIMIT 1) latest ON true
    LEFT JOIN LATERAL (SELECT count(*)::int AS requests,
      count(*) FILTER (WHERE u.status='settled')::int AS settled,count(*) FILTER (WHERE u.status='released')::int AS released,
      count(*) FILTER (WHERE u.status='review')::int AS review,
      coalesce(sum(u.charged_micros) FILTER (WHERE u.status='settled'),0)::text AS charged,
      avg(u.duration_ms) FILTER (WHERE u.status='settled')::float8 AS avg,
      count(u.duration_ms) FILTER (WHERE u.status='settled')::int AS timed
      FROM gateway.usage_requests u JOIN gateway.channel_versions v ON v.id=u.channel_version_id
      WHERE v.channel_id=c.id AND u.created_at >= (($2::date - ($3::int - 1))::timestamp AT TIME ZONE $1)
        AND u.created_at < (($2::date + 1)::timestamp AT TIME ZONE $1)) u ON true
    ORDER BY c.created_at DESC,c.id DESC`,[tz,bounds.today,days]);
  const byChannel = new Map(items.map(row=>[row.channel_id,row]));
  return {days,timeZone:tz,asOf:new Date().toISOString(),fromDay:bounds.firstDay,throughDay:bounds.today,canPatrol,series,
    items:channels.map(channel=>{
      const row = byChannel.get(channel.id);
      const total = row?.probes_total??0;
      const round = (value:unknown) => value===null||value===undefined ? null : Math.round(Number(value));
      return {id:channel.id,name:channel.name,enabled:channel.enabled,autoDisabledAt:channel.auto_disabled_at,versionId:row?.version_id??channel.version_id,
        probes:{total,passed:row?.probes_passed??0,failed:row?.probes_failed??0,
          successRate:total ? Math.round((Number(row!.probes_passed)/total)*1000)/10 : null,
          averageMs:round(row?.probes_avg),
          lastStatus:row?.last_status??null,
          lastAt:row?.last_at instanceof Date ? row.last_at.toISOString() : row?.last_at??null,
          lastElapsedMs:round(row?.last_elapsed)},
        traffic:{requests:row?.requests??0,settled:row?.settled??0,released:row?.released??0,review:row?.review??0,
          chargedMicros:row?.charged!=null ? String(row.charged) : '0',averageMs:round(row?.traffic_avg),
          timedRequests:row?.timed??0}};
    })};
}

export async function changeChannel(userId:string,channelId:string,action:'enable'|'disable'|'rollback',reason:string,
  versionId?:string,recent=false) {
  const requestId = randomUUID();
  return transaction(async tx=>{
    await requireAdmin(tx,userId);
    if (action!=='disable') {
      if (!recent) throw new Fault(403,'admin_recent_auth_required','请重新登录后再发布或回退渠道。');
      await tx.query('SELECT pg_advisory_xact_lock_shared(961020032)');
      const sandbox = await tx.query('SELECT 1 FROM gateway.stripe_sandbox WHERE enabled');
      if (sandbox.rowCount || process.env.ENABLE_OPENAI!=='1') throw new Fault(409,'channel_publish_disabled','当前环境已关闭真实上游请求。');
    }
    const registry=await channelCredentials(tx);
    rejectSecretText(reason,registry);
    await tx.query('SELECT pg_advisory_xact_lock($1)',[channelRoutingLock]);
    const channel = await getChannel(tx,channelId);
    if (action==='disable') {
      await tx.query('UPDATE gateway.channels SET enabled=false,auto_disabled_at=NULL,routing_generation=routing_generation+1 WHERE id=$1',[channelId]);
      await audit(tx,userId,requestId,action,reason,{channelId,versionId:channel.active_version_id,before:channel.enabled,after:false});
      return {id:channelId,enabled:false,requestId};
    }

    const version = await getVersion(tx,channelId,versionId!);
    if (action==='enable' && version.id!==channel.draft_version_id && (channel.enabled || version.id!==channel.active_version_id)) {
      throw new Fault(409,'channel_stale_draft','该草稿已被替换，请刷新后操作。');
    }
    if (action==='rollback' && (!channel.enabled || !version.published_at || version.id===channel.active_version_id)) {
      throw new Fault(409,'channel_rollback_unavailable','仅能对启用的渠道回退到已发布版本。');
    }
    if (!version.config.bindings.length) throw new Fault(409,'channel_binding_required','至少绑定一个模型与分组。');
    effectiveCredential(version,registry);
    await validatePolicy(tx,channelId,version.config);
    const resolved = await resolveBindings(tx,version.config.bindings);
    const {rows:probes} = await tx.query<{binding:number;status:string;rate_id:string|null}>(latestProbes,[version.id]);
    if (resolved.some((item,index)=>!probes.some(probe=>probe.binding===index && probe.status==='passed' && probe.rate_id===item.rate_id))) {
      throw new Fault(409,'channel_probe_required','请完成该版本所有模型绑定的连接测试。');
    }
    const routes = resolved.map(({model_id,group_id,idx})=>{
      const item = version.config.bindings[idx];
      return {model_id,group_id,upstream_model:item.upstreamModel,response_model:item.responseModel??item.upstreamModel,
        streaming:item.streaming,token_field:item.tokenField};
    });
    const records = `jsonb_to_recordset($1::jsonb) AS p(model_id uuid,group_id uuid,upstream_model text,
      response_model text,streaming boolean,token_field text)`;
    const input = JSON.stringify(routes);
    // Each enabled channel owns its own route rows for a pair; priority and
    // weight decide between them at request time. Re-publishing this channel
    // resets its failover counters so the newly activated version starts clean.
    await tx.query(`UPDATE gateway.channel_failover SET consecutive_failures=0,cooldown_until=NULL,updated_at=clock_timestamp()
      WHERE channel_id=$1`,[channelId]);
    await tx.query('UPDATE gateway.channel_routes SET current_binding=false WHERE channel_id=$1',[channelId]);
    await tx.query(`INSERT INTO gateway.channel_routes (model_id,group_id,channel_id,version_id,current_binding,upstream_model,response_model,streaming,token_field)
      SELECT p.model_id,p.group_id,$2,$3,true,p.upstream_model,p.response_model,p.streaming,p.token_field FROM ${records}
      ON CONFLICT (channel_id,model_id,group_id) DO UPDATE SET version_id=excluded.version_id,
        current_binding=true,upstream_model=excluded.upstream_model,response_model=excluded.response_model,
        streaming=excluded.streaming,token_field=excluded.token_field`,[input,channelId,version.id]);
    await tx.query('UPDATE gateway.channel_versions SET published_at=coalesce(published_at,clock_timestamp()) WHERE id=$1',[version.id]);
    await tx.query('UPDATE gateway.channels SET enabled=true,active_version_id=$2,auto_disabled_at=NULL,routing_generation=routing_generation+1 WHERE id=$1',[channelId,version.id]);
    await audit(tx,userId,requestId,action,reason,{channelId,versionId:version.id,previousVersion:channel.active_version_id,bindings:routes.length});
    return {id:channelId,versionId:version.id,enabled:true,requestId};
  }).catch(async (error:unknown)=>{
    if (!(error instanceof Fault)) throw error;
    await transaction(tx=>audit(tx,userId,requestId,action,error.code,{channelId,versionId:versionId??null},'denied'));
    throw new Fault(error.status,error.code,error.message,requestId);
  });
}
