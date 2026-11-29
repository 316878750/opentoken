import { isIP } from 'node:net';
import { createCipheriv,createDecipheriv,randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import * as z from 'zod';
import { digest,store } from './data';

export const channelRoutingLock = 961020036;

const keyRef = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const keyEnv = z.string().regex(/^CHANNEL_[A-Z0-9_]{1,70}$/).refine(name=>name!=='CHANNEL_CREDENTIALS_JSON');
const credentialSchema = z.record(keyRef,z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('official'),env:keyEnv}),
  z.strictObject({type:z.literal('compatible'),env:keyEnv,baseUrl:z.url().max(500)}),
]));

export function completionEndpoint(baseUrl:string) {
  const url = new URL(baseUrl);
  const host = url.hostname.replace(/\.$/,'');
  if (url.protocol!=='https:' || url.port || url.username || url.password || url.search || url.hash ||
      !host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') || isIP(host) ||
      host==='api.openai.com' || url.hostname!==host) throw new Error('Invalid approved channel destination');
  const path = url.pathname.replace(/\/+$/,'');
  url.pathname = path.endsWith('/chat/completions') ? path : path+'/chat/completions';
  return url.href;
}

export function environmentCredentials() {
  let source:unknown;
  try { source = JSON.parse(process.env.CHANNEL_CREDENTIALS_JSON?.trim() || '{}'); }
  catch { throw new Error('Invalid channel credential registry'); }
  const registered = credentialSchema.safeParse(source);
  if (!registered.success) throw new Error('Invalid channel credential registry');
  const destinations = new Map<string,string>();
  return Object.entries(registered.data).map(([ref,entry])=>{
    const apiKey = process.env[entry.env]?.trim() || '';
    const endpoint = entry.type==='official' ? 'https://api.openai.com/v1/chat/completions' : completionEndpoint(entry.baseUrl);
    const registeredDestination = destinations.get(entry.env);
    if (registeredDestination && registeredDestination!==endpoint) throw new Error('A channel credential must have one destination');
    destinations.set(entry.env,endpoint);
    const fingerprint = apiKey ? digest('channel-credential',JSON.stringify([ref,entry.type,endpoint,apiKey])).toString('hex') : null;
    return {ref,type:entry.type,endpoint,apiKey,fingerprint,registeredInConsole:false};
  });
}

export type ChannelCredential = ReturnType<typeof environmentCredentials>[number];
type Stored = {ref:string;adapter:'official'|'compatible';endpoint:string;ciphertext:Buffer;fingerprint:string};
type CredentialRef=Pick<ChannelCredential,'ref'|'fingerprint'>;
export async function channelCredentialRefs(db:Pick<PoolClient,'query'>=store().db):Promise<CredentialRef[]> {
  const {rows}=await db.query<CredentialRef>('SELECT ref,fingerprint FROM gateway.channel_secrets');
  const envRefs=environmentCredentials().map(({ref,fingerprint})=>({ref,fingerprint}));
  const refs=[...envRefs,...rows];
  if(new Set(refs.map(item=>item.ref)).size!==refs.length)throw new Error('Duplicate channel credential reference');
  return refs;
}
function vaultKey() { return digest('channel-vault-key','AES-256-GCM-v1'); }
function identity(ref:string,type:string,endpoint:string) {return Buffer.from(JSON.stringify([ref,type,endpoint]));}

export function sealCredential(ref:string,type:string,endpoint:string,key:string) {
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',vaultKey(),iv);
  cipher.setAAD(identity(ref,type,endpoint));
  const payload=Buffer.concat([cipher.update(key,'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),payload]);
}

export async function channelCredentials(db:Pick<PoolClient,'query'>=store().db):Promise<ChannelCredential[]> {
  const registered=environmentCredentials();
  const {rows}=await db.query<Stored>('SELECT ref,adapter,endpoint,ciphertext,fingerprint FROM gateway.channel_secrets');
  for(const row of rows) {
    if(registered.some(item=>item.ref===row.ref)) throw new Error('Duplicate channel credential reference');
    registered.push({ref:row.ref,type:row.adapter,endpoint:row.endpoint,fingerprint:row.fingerprint,registeredInConsole:true,
      get apiKey(){
        const data=row.ciphertext;
        const decipher=createDecipheriv('aes-256-gcm',vaultKey(),data.subarray(0,12));
        decipher.setAAD(identity(row.ref,row.adapter,row.endpoint));
        decipher.setAuthTag(data.subarray(12,28));
        return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
      }});
  }
  return registered;
}
