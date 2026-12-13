import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { siteDisplay } from '@/lib/admin-settings';
import { adminRole } from '@/lib/admin';
import { sessionCookie, sessionUser } from '@/lib/session';
import { Dashboard, IntegrationHelp, Keys, Login, Pricing, Redeem, Usage } from '../console';
import { guidePath, helpPath, pricingPath } from '@/lib/catalog-display';
import { Glyph, Workbench } from '../workbench';
import {AccountSecurity} from '../account-security';

const screens = ['dashboard','pricing','keys','usage','redeem','help','security'] as const;
const labels = ['概览','模型价格','API 密钥','使用记录','兑换与流水','接入帮助','账号安全'];

const icons=[
  'M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z',
  'M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5',
  'M11 13a6 6 0 1 1 2 2L7 21H3v-4zM17 7h.1',
  'M3 20h18M5 16V9m7 7V3m7 13v-5',
  'M20 7H4a1 1 0 0 1 0-3h13v3M3 6v13a1 1 0 0 0 1 1h16V7m0 4h-6v5h6',
  'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  'M12 2l8 3v7q0 5-8 10-8-5-8-10V5zM8 12l3 3 5-6'
];
export default async function Screen({ params,searchParams }: {
  params:Promise<{screen:string}>;searchParams:Promise<Record<string,string|string[]|undefined>>;
}) {
  const { screen } = await params;
  if (screen !== 'login' && !screens.some(item => item === screen)) notFound();
  const user = await sessionUser((await cookies()).get(sessionCookie)?.value);
  const query = await searchParams;
  const pricing=screen==='pricing' || (screen==='login' && query.redirect==='/pricing');
  const pricingModel=pricing && typeof query.model==='string'?query.model:'';
  const help=screen==='help' || (screen==='login' && query.redirect==='/help');
  const selection = (help || screen==='keys' || (screen==='login' && query.redirect==='/keys')) &&
    (query.model!==undefined || query.groupId!==undefined) ? {
      model:typeof query.model==='string'?query.model:'',groupId:typeof query.groupId==='string'?query.groupId:'',
      ...(query.keyId!==undefined?{keyId:typeof query.keyId==='string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(query.keyId)?query.keyId:'unavailable'}:{}),
    } : undefined;
  if (screen === 'login') return user ? redirect(pricing?(pricingModel?pricingPath(pricingModel):'/pricing'):help?(selection?helpPath(selection):'/help'):selection?guidePath(selection):'/dashboard') : <Login selection={selection} pricingModel={pricingModel}/>;
  if (!user) redirect('/login?redirect=/' + screen+(pricingModel?'&'+new URLSearchParams({model:pricingModel}):selection?'&'+new URLSearchParams(selection):''));
  const [role,display] = await Promise.all([adminRole(user),siteDisplay()]);
  return <Workbench nav={<nav aria-label="控制台">
        {screens.map((item,i) => <a key={item} href={'/'+item} title={labels[i]} aria-label={labels[i]} aria-current={item===screen ? 'page' : undefined}><Glyph path={icons[i]}/><span>{labels[i]}</span></a>)}
        {role && <a className="console-return" href="/admin" title="管理员后台" aria-label="管理员后台"><Glyph path="M4 20v-9m0-5V4m8 16v-3m0-5V4m8 16v-9m0-5V4M2 7h4v4H2zm8 6h4v4h-4zm8-6h4v4h-4z"/><span>管理员后台</span></a>}
      </nav>}>
        {display.announcement && <section className="panel" aria-label="站点公告">{display.announcement}</section>}
        {display.supportUrl && <a href={display.supportUrl} rel="noreferrer">联系支持</a>}
        {screen==='dashboard' && <Dashboard tz={display.timeZone} />}
        {screen==='keys' && <Keys selection={selection}/>}
        {screen==='pricing' && <Pricing initialModel={pricingModel}/>}
        {screen==='usage' && <Usage tz={display.timeZone} />}
        {screen==='redeem' && <Redeem tz={display.timeZone} />}
        {screen==='help' && <IntegrationHelp selection={selection}/>}
        {screen==='security' && <AccountSecurity/>}
  </Workbench>;
}
