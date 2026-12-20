import {cookies} from 'next/headers';
import type { Metadata } from 'next';
import {brandDisplay} from '@/lib/admin-site-brand';
import {brandDisplayDefaults} from '@/lib/site-brand';
import {SiteBrandProvider,SiteFooter} from './site-brand';
import './styles.css';
import './workbench.css';

const readBrand=()=>brandDisplay().catch(()=>brandDisplayDefaults);
export async function generateMetadata():Promise<Metadata> {
  const brand=await readBrand();
  return {
    title:{default:brand.name,template:'%s · '+brand.name},
    description:'模型接入和用量核对控制台',
    robots:{index:false,follow:false},
    ...(brand.logoUrl?{icons:{icon:brand.logoUrl}}:{}),
  };
}

export default async function Layout({ children }: { children: React.ReactNode }) {
  const [requestCookies,brand]=await Promise.all([cookies(),readBrand()]);
  const dark=requestCookies.get('ot_theme')?.value==='dark';
  return <html lang="zh-CN" data-theme={dark?'dark':'light'}><body>
    <SiteBrandProvider brand={brand}>{children}<SiteFooter brand={brand}/></SiteBrandProvider>
  </body></html>;
}
