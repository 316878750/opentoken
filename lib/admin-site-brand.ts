import {randomUUID} from 'node:crypto';
import {cache} from 'react';
import sharp from 'sharp';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';
import {brandDefaults,brandDisplayDefaults,brandSettingsInput,type BrandDisplay,type BrandSettings} from './site-brand';

type StoredDisplay=Omit<BrandDisplay,'logoUrl'>&{hasLogo:boolean};
export type SiteBrandPage={canWrite:boolean;version:number;settings:BrandSettings;hasLogo:boolean};
const maxUpload=256*1024;
export const siteBrandChange=z.strictObject({
  expectedVersion:z.int().nonnegative().max(2147483646),reason:z.string().trim().min(3).max(160),
  settings:brandSettingsInput,
  logo:z.discriminatedUnion('action',[
    z.strictObject({action:z.literal('keep')}),z.strictObject({action:z.literal('remove')}),
    z.strictObject({action:z.literal('replace'),data:z.base64().max(Math.ceil(maxUpload/3)*4)}),
  ]),
});

export const brandDisplay=cache(async():Promise<BrandDisplay>=>{
  const {rows:[{display}]}=await store().db.query<{display:StoredDisplay|null}>('SELECT gateway.site_brand_display() AS display');
  if(!display)return brandDisplayDefaults;
  const {hasLogo,...fields}=display;
  return {...fields,logoUrl:hasLogo?'/brand-logo?v='+fields.version:null};
});

export async function brandPolicy(kind:'terms'|'privacy'){
  const {rows:[{policy}]}=await store().db.query<{policy:string|null}>('SELECT gateway.site_brand_policy($1) AS policy',[kind]);
  return policy??'';
}

export async function brandLogo(){
  const {rows:[{logo}]}=await store().db.query<{logo:Buffer|null}>('SELECT gateway.site_brand_logo() AS logo');
  return logo;
}

export async function readSiteBrand(actor:string):Promise<SiteBrandPage>{
  const {rows:[{page}]}=await store().db.query<{page:Omit<SiteBrandPage,'settings'>&{settings:BrandSettings|null}|null}>(
    'SELECT gateway.site_brand_admin($1) AS page',[actor]);
  if(!page)throw new Fault(403,'site_brand_forbidden','无权查看站点个性化设置。');
  return {...page,settings:page.settings??brandDefaults};
}

async function normalizeLogo(base64:string){
  try{
    const input=Buffer.from(base64,'base64');
    if(input.length<12||input.length>maxUpload)throw new Error('image size');
    const png=input.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const jpeg=input[0]===0xff&&input[1]===0xd8&&input[2]===0xff;
    const webp=input.toString('ascii',0,4)==='RIFF'&&input.toString('ascii',8,12)==='WEBP';
    if(!png&&!jpeg&&!webp)throw new Error('image format');
    const image=sharp(input,{limitInputPixels:4_000_000,failOn:'warning'});
    const metadata=await image.metadata();
    if(!metadata.width||!metadata.height||(metadata.pages??1)>1)throw new Error('image metadata');
    const output=await image.rotate().resize({width:256,height:128,fit:'inside',withoutEnlargement:true})
      .webp({quality:82}).toBuffer();
    if(output.length>64*1024)throw new Error('encoded image size');
    return output;
  }catch{throw new Fault(400,'site_brand_logo','请上传 256 KB 以内的静态 PNG、JPEG 或 WebP 图片。');}
}
const secretPattern=/(?:token_hash=|sb_secret_|sk[-_]|mg_|otc_|re_)[\w-]{12,}|\b[a-f0-9]{56,64}\b|https?:\/\/[^\s\/]+:[^\s\/]+@/i;

export async function publishSiteBrand(actor:string,change:z.infer<typeof siteBrandChange>,recent:boolean){
  const current=await readSiteBrand(actor);
  if(!current.canWrite)throw new Fault(403,'site_brand_forbidden','仅系统管理员可发布。');
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再发布。');
  if(current.version!==change.expectedVersion)throw new Fault(409,'site_brand_conflict','站点版本已更新，请重新加载。');
  if(secretPattern.test(change.reason)||secretPattern.test(JSON.stringify(change.settings)))
    throw new Fault(400,'site_brand_secret','请移除凭据后再提交。');
  const logo=change.logo.action==='replace'?await normalizeLogo(change.logo.data):null;
  const requestId=randomUUID();
  const {rows:[{result}]}=await store().db.query<{result:string}>(
    'SELECT gateway.site_brand_publish($1,$2,$3,$4,$5,$6,$7,$8) AS result',
    [actor,requestId,change.expectedVersion,JSON.stringify(change.settings),change.reason,recent,change.logo.action,logo]);
  if(result==='forbidden')throw new Fault(403,'site_brand_forbidden','仅系统管理员可发布。');
  if(result==='conflict')throw new Fault(409,'site_brand_conflict','站点版本已更新，请重新加载。');
  if(result!=='ok')throw new Error('Unknown site brand result');
  return {requestId,version:change.expectedVersion+1};
}
