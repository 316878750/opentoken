import {brandDisplay} from '@/lib/admin-site-brand';
import {brandDisplayDefaults} from '@/lib/site-brand';
import {headers} from 'next/headers';
import {consoleDisplay} from '@/lib/admin-console-settings';
import {displayEntries} from '@/lib/admin-directory';
import { catalog } from '@/lib/gateway';
import { marketCatalog } from '@/lib/market-catalog';
import { Market } from './market';
import './market.css';

export const dynamic='force-dynamic';
export async function generateMetadata(){
  const {homeTitle,name}=await brandDisplay().catch(()=>brandDisplayDefaults);
  return {title:{absolute:homeTitle+' · '+name}};
}

async function siteOrigin(){
  const h=await headers();
  const host=(h.get('x-forwarded-host')??h.get('host')??'').split(',')[0].trim();
  if(!/^[A-Za-z0-9.\-:\[\]]{1,255}$/.test(host))return '';
  const forwarded=(h.get('x-forwarded-proto')??'').split(',')[0].trim().toLowerCase();
  const protocol=forwarded==='http'||forwarded==='https'?forwarded:
    /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host)?'http':'https';
  return protocol+'://'+host;
}

export default async function Home() {
  try {
    const [origin,rates,entries,settings]=await Promise.all([siteOrigin(),catalog(),displayEntries(true),consoleDisplay()]);
    return <Market origin={origin} models={marketCatalog(rates,entries)} top={settings.top}/>;
  } catch {
    return <Market origin="" models={null}/>;
  }
}
