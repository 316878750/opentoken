import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { siteDisplay } from '@/lib/admin-settings';
import { adminRole } from '@/lib/admin';
import { sessionCookie, sessionUser } from '@/lib/session';
import { Dashboard, IntegrationHelp, Keys, Login, Pricing, Redeem, Usage } from '../console';
import { guidePath, helpPath, pricingPath } from '@/lib/catalog-display';
import { NavigationMenu } from '../navigation-menu';
import {AccountSecurity} from '../account-security';

const screens = ['dashboard','pricing','keys','usage','redeem','help','security'] as const;
const labels = ['概览','模型价格','API 密钥','使用记录','兑换与流水','接入帮助','账号安全'];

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
  return <div className="shell">
    <aside>
      <a className="brand" href="/" aria-label="OpenToken 大模型广场">OpenToken</a>
      <span className="badge">试点控制台</span>
      <NavigationMenu><nav aria-label="控制台">
        {screens.map((item,i) => <a key={item} href={'/'+item} aria-current={item===screen ? 'page' : undefined}>{labels[i]}</a>)}
        {role && <a href="/admin">管理员后台</a>}
      </nav></NavigationMenu>
    </aside>
    <main>
      <header className="top"><span>模型接入控制台</span><form action="/logout" method="post"><button>退出登录</button></form></header>
      <div className="workspace">
        {display.announcement && <section className="panel" aria-label="站点公告">{display.announcement}</section>}
        {display.supportUrl && <a href={display.supportUrl} rel="noreferrer">联系支持</a>}
        {screen==='dashboard' && <Dashboard tz={display.timeZone} />}
        {screen==='keys' && <Keys selection={selection}/>}
        {screen==='pricing' && <Pricing initialModel={pricingModel}/>}
        {screen==='usage' && <Usage tz={display.timeZone} />}
        {screen==='redeem' && <Redeem tz={display.timeZone} />}
        {screen==='help' && <IntegrationHelp selection={selection}/>}
        {screen==='security' && <AccountSecurity/>}
      </div>
    </main>
  </div>;
}
