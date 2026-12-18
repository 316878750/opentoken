import {headers} from 'next/headers';
import {displayEntries} from '@/lib/admin-directory';
import { catalog } from '@/lib/gateway';
import { marketCatalog } from '@/lib/market-catalog';
import { Market } from './market';
import './market.css';

export const dynamic='force-dynamic';
export const metadata={title:'大模型广场 · OpenToken'};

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
    return <Market origin={await siteOrigin()} models={marketCatalog(await catalog(),await displayEntries(true))}/>;
  } catch {
    return <Market origin="" models={null}/>;
  }
}
