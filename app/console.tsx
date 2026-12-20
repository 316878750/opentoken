'use client';

import type {ApiLine} from '@/lib/console-settings';
import {SiteBrandLink,useSiteBrand} from './site-brand';
import {ThemeSwitch,Glyph} from './workbench';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { CallBucket, DashboardTrend, TrendGranularity, UsageDay } from '@/lib/reports';
import { catalogPrice, guidePath, helpPath, pricingPath, type CatalogSelection } from '@/lib/catalog-display';
import { callExample, type ExampleLanguage } from '@/lib/call-example';
import { ccSwitchImportUrl } from '@/lib/cc-switch';

type Rate = {personal?:boolean;groupId:string;groupName:string;model:string;maxContextTokens:number;maxOutputTokens:number;inputMicros:string;cacheMicros:string;outputMicros:string;groupDescription?:string;multiplierBps:number;upstream:'mock'|'openai'|'compatible';streaming:boolean};
type KeyPolicy = {expiresAt:string|null;allowedIps:string[]};
type KeyRow = KeyPolicy & {id:string;name:string;prefix:string;status:string;groupId:string;groupName:string;rpm:number;capMicros:string|null;spentMicros:string;heldMicros:string;remainingMicros:string|null};
type GuideKey = Pick<KeyRow,'id'|'name'|'prefix'|'groupId'|'groupName'> & {ipRestricted:boolean};
type KeyOptions = {active:GuideKey[];groups:{id:string;name:string}[];ipPolicyAvailable:boolean;ingressBaseUrl:string|null};
type RequestRow = {id:string;prefix:string;model:string;status:string;reservedMicros:string;releasedMicros:string|null;standardMicros:string|null;
  chargedMicros:string|null;ledgerDeltaMicros:string|null;inputTokens:number|null;cachedTokens:number|null;outputTokens:number|null;createdAt:string;updatedAt:string;durationMs:number|null;upstreamRequestId:string|null;executionOutcome?:'success'|'error'|null};
type Wallet = {operations?:{low:string;units:number|null};balanceMicros:string;heldMicros:string;refundHeldMicros?:string;availableMicros:string;asOf:string;activeKeys:number;
  requestsLastMinute:number;accountRpmLimit:number|null;accountTpmLimit:number|null;accountConcurrentLimit:number|null;occupiedKeySlots:number;keySlotLimit:number|null;
  requests:number;todayRequests:number;tokens:string;todayTokens:string;chargedMicros:string;standardMicros:string;
  todayChargedMicros:string;reviewCount:number};
type UsagePage = {items:RequestRow[];nextCursor:string|null;days:UsageDay[]};
type WalletEntry = {id:string;kind:'redemption'|'usage'|'stripe_refund'|'stripe_refund_reversal'|'welcome_credit'|'invite_credit'|'referral_credit';deltaMicros:string;requestId:string|null;createdAt:string};
const ledgerKind:Record<WalletEntry['kind'],string> = {
  redemption:'额度到账',welcome_credit:'新用户初始额度',invite_credit:'受邀奖励',referral_credit:'推荐奖励',usage:'模型扣费',stripe_refund:'充值退款',stripe_refund_reversal:'退款失败返还',
};
type WalletPage = {items:WalletEntry[];nextCursor:string|null};
type CreditReceipt = {receipt:{id:string;amountMicros:string;createdAt:string};replayed:boolean;
  wallet:Pick<Wallet,'balanceMicros'|'heldMicros'|'refundHeldMicros'|'availableMicros'|'operations'>};

export class ApiError extends Error {
  constructor(public status:number, message:string, public requestId?:string, public code?:string) { super(message); }
}

export async function api<T>(url:string, options:RequestInit = {}): Promise<T> {
  const response = await fetch(url,{ ...options,cache:'no-store',headers:{
    ...options.headers,...(options.body ? {'Content-Type':'application/json'} : {}),
  } });
  const data = await response.json();
  if (!response.ok) {
    if (response.status===401 && url.startsWith('/api/') && url!=='/api/session/login') {
      const params = new URLSearchParams(location.search);
      const selection = ['/keys','/help'].includes(location.pathname) && (params.has('model') || params.has('groupId'))
        ? new URLSearchParams({model:params.get('model')??'',groupId:params.get('groupId')??''}) : undefined;
      const pricing=location.pathname==='/pricing' && params.get('model');
      location.replace('/login?redirect='+location.pathname+(pricing?'&'+new URLSearchParams({model:pricing}):selection?'&'+selection:''));
    }
    throw new ApiError(response.status,data.error?.message || '暂时无法完成操作。',data.error?.request_id,data.error?.code);
  }
  return data;
}

export function useData<T>(url:string, interval = 0) {
  const [snapshot,setSnapshot] = useState<{url:string;data:T}>();
  const [error,setError] = useState('');
  const [reload,refresh] = useState(0);
  const revision = useRef(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const current = revision.current;
      try {
        const data = await api<T>(url,{signal:AbortSignal.timeout(12000)});
        if (!stopped && current===revision.current) { setSnapshot({url,data}); setError(''); }
      } catch {
        if (!stopped && current===revision.current) setError('数据暂未更新，请重试。');
      } finally {
        if (!stopped && interval) timer = setTimeout(load,interval);
      }
    }
    void load();
    return () => { stopped = true; clearTimeout(timer); };
  },[url,interval,reload]);
  return {data:snapshot?.url===url ? snapshot.data : undefined,error,refresh:() => refresh(n => n+1),
    replaceAndRefresh:(data:T)=>{
      revision.current++;
      setSnapshot({url,data});setError('');refresh(n=>n+1);
    }};
}

export function money(micros: string | null) {
  if (micros===null) return '待确认';
  const value = BigInt(micros);
  const remainder = (value % 1_000_000n).toString().padStart(6,'0').replace(/0+$/,'').padEnd(2,'0');
  return 'USD '+(value/1_000_000n).toLocaleString('en-US')+'.'+remainder;
}

function statusLabel(status:string) {
  return ({reserved:'处理中',dispatched:'处理中',review:'待核对',settled:'已结算',released:'已释放',
    active:'启用',disabled:'停用',revoked:'已撤销'} as Record<string,string>)[status] || status;
}

function Heading({title,description}:{title:string;description:string}) {
  return <div className="heading"><h1>{title}</h1><p>{description}</p></div>;
}
function ErrorNote({error}:{error:string}) { return error ? <p className="error" role="alert">{error}</p> : null; }
function Placeholder({error}:{error:string}) { return <p className="panel muted">{error ? '暂时无法读取数据。' : '正在读取数据…'}</p>; }

export function Login({selection,pricingModel}:{selection?:CatalogSelection;pricingModel?:string}) {
  const {name}=useSiteBrand();
  const registration=useData<{enabled:boolean}>('/api/registration');
  const [signup,setSignup]=useState(false);
  const [signupNotice,setSignupNotice]=useState('');
  const [challenge,setChallenge]=useState(false);
  const [recovery,setRecovery]=useState(false);
  const [notice,setNotice]=useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [ready,setReady] = useState(false);
  useEffect(()=>setReady(true),[]);
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const element=event.currentTarget,form = new FormData(element);
    setBusy(true); setError('');
    try {
      const result=await api<{ok?:boolean;challenge?:boolean;recovered?:boolean}>('/api/session/login',{
        method:'POST',body:JSON.stringify(Object.fromEntries(form)),signal:AbortSignal.timeout(22000)});
      if(result.challenge){setChallenge(true);setBusy(false);return;}
      if(result.recovered){element.reset();setChallenge(false);setRecovery(false);setBusy(false);
        setNotice('验证器已解除，恢复码已失效。请重新登录并绑定新的验证器。');return;}
      if(!result.ok)throw new Error('login incomplete');
      const destination = new URLSearchParams(location.search).get('redirect');
      const destinations = ['/dashboard','/pricing','/keys','/usage','/redeem','/help','/faq','/api-lines','/status','/admin','/admin/channels','/admin/monitor','/admin/models',
        '/admin/users','/admin/model-discount','/admin/invoices','/admin/settings','/admin/login-logs','/admin/operation-logs','/security'];
      location.replace(destination==='/pricing' && pricingModel ? pricingPath(pricingModel) : destination==='/help' && selection ? helpPath(selection) : destination==='/keys' && selection ? guidePath(selection) :
        destination && destinations.includes(destination) ? destination : '/dashboard');
    } catch (error) {
      setError(error instanceof ApiError ? error.message : '登录请求暂时无法完成。');
      setBusy(false);
    }
  }
  async function register(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy)return;
    const email=new FormData(event.currentTarget).get('email');
    setBusy(true);setError('');setSignupNotice('');
    try{
      await api('/api/registration',{method:'POST',body:JSON.stringify({email})});
      setSignupNotice('申请已受理。请查看收件箱，并通过验证链接设置密码。');
    }catch(e){setError(e instanceof ApiError?e.message:'暂时无法处理注册申请。');}
    finally{setBusy(false);}
  }
  if(signup)return <main className="login"><form className="panel" onSubmit={register}>
    <div className="login-brand"><SiteBrandLink/><ThemeSwitch/></div>
    <Heading title={'注册 '+name} description="用邮箱验证身份并设置密码。"/>
    <label>邮箱<input name="email" type="email" autoComplete="email" maxLength={254} required/></label>
    {signupNotice&&<p role="status">{signupNotice}</p>}
    <ErrorNote error={error}/>
    <button className="primary" disabled={busy}>发送验证邮件</button>
    <button type="button" disabled={busy} onClick={()=>{setSignup(false);setError('');setSignupNotice('');}}>返回登录</button>
  </form></main>;
  return <main className="login"><form className="panel" action="/api/session/login" method="post" onSubmit={submit}>
    <div className="login-brand"><SiteBrandLink/><ThemeSwitch/></div><Heading title="登录控制台" description="登录后可创建 API 密钥并查看每笔调用费用。" />
    <label>邮箱<input type="email" name="email" autoComplete="username" readOnly={challenge} required /></label>
    <label hidden={challenge}>密码<input type="password" name="password" autoComplete="current-password" readOnly={challenge} required /></label>
    {challenge && <><label key={recovery?'recovery':'code'}>{recovery?'一次性恢复码':'验证器验证码'}
      <input name={recovery?'recovery':'code'} type={recovery?'password':'text'} autoComplete="one-time-code" autoFocus
        inputMode={recovery?'text':'numeric'} pattern={recovery?'[a-f0-9]{32}':'[0-9]{6}'} required/></label>
      {recovery && <p>提交恢复码会解除现有验证器，并使其他控制台会话失效。</p>}
      <button type="button" disabled={busy} onClick={()=>{setRecovery(!recovery);setError('');}}>{recovery?'使用验证器':'丢失验证器？使用恢复码'}</button>
      <button type="button" disabled={busy} onClick={()=>{setChallenge(false);setRecovery(false);setError('');}}>返回密码登录</button></>}
    {notice && <p role="status">{notice}</p>}
    <ErrorNote error={error} /><button className="primary" disabled={!ready || busy}>{busy ? '正在验证…' : recovery?'使用恢复码解除验证器':challenge?'验证登录':'登录'}</button>
    {!challenge&&registration.data?.enabled&&<button type="button" disabled={busy} onClick={()=>{setSignup(true);setError('');}}>注册账号</button>}
  </form></main>;
}

const trendMetrics = {requests:'请求数',tokens:'计费 Token',chargedMicros:'实际扣费',rpm:'RPM',tpm:'TPM',averageMs:'平均响应时间'} as const;

function CostSources({data,tz}:{data:DashboardTrend;tz:string}) {
  const fromDay=data.items[0].date, throughDay=data.items[data.items.length-1].date;
  const charged=data.items.reduce((sum,day)=>sum+BigInt(day.chargedMicros),0n);
  return <>
    <section className="panel" aria-labelledby="model-costs"><h2 id="model-costs">模型费用来源</h2>
      <p>{fromDay} 至 {throughDay}（{tz}） · 同期实际扣费 <strong>{money(String(charged))}</strong></p>
      {data.models.length ? <div className="table-wrap"><table className="phone-records" aria-label="各模型用量和费用">
        <thead><tr>{['模型','请求数','输入 Token','其中缓存读取','输出 Token','总 Token','实际扣费','在途预占'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{data.models.map(row=><tr key={row.model}>
          <th scope="row"><a href={'/usage?'+new URLSearchParams({model:row.model,fromDay,throughDay,tz})}>{row.model}</a></th>
          <td data-label="请求数">{row.requests}</td><td data-label="输入 Token">{row.inputTokens}</td>
          <td data-label="其中缓存读取">{row.cachedTokens}</td><td data-label="输出 Token">{row.outputTokens}</td>
          <td data-label="总 Token">{row.tokens}</td><td data-label="实际扣费">{money(row.chargedMicros)}</td>
          <td data-label="在途预占">{money(row.heldMicros)}</td>
        </tr>)}</tbody></table></div> : <p className="muted">所选日期范围内没有模型调用。</p>}
    </section>
    <section className="panel" aria-labelledby="recent-usage"><h2 id="recent-usage">最近请求</h2>
      {data.recent.length ? <div className="table-wrap"><table className="phone-records" aria-label="最近请求">
        <thead><tr>{['请求编号','模型','时间','状态','实际扣费'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{data.recent.map(row=><tr key={row.id}>
          <th scope="row"><a href={'/usage?'+new URLSearchParams({request_id:row.id,tz})+'#bill-'+row.id}>{row.id}</a></th>
          <td data-label="模型">{row.model}</td><td data-label="时间">{new Date(row.createdAt).toLocaleString('zh-CN',{timeZone:tz})}</td>
          <td data-label="状态">{statusLabel(row.status)}</td>
          <td data-label="实际扣费">{row.status==='released'?'无扣费':money(row.chargedMicros)}</td>
        </tr>)}</tbody></table></div> : <p className="muted">这段时间没有请求明细。</p>}
    </section>
  </>;
}

function UsageTrend({tz}:{tz:string}) {
  const [days,setDays] = useState<'7'|'30'>('7');
  const [metric,setMetric] = useState<keyof typeof trendMetrics>('requests');
  const [grain,setGrain] = useState<TrendGranularity>('day');
  const [hourDay,setHourDay] = useState('');
  const {data,error,refresh} = useData<DashboardTrend>('/api/usage-trend?sources=1&granularity='+grain+'&days='+days+'&tz='+encodeURIComponent(tz),15000);
  const currentDay=data?.items.some(d=>d.date===hourDay) ? hourDay : data?.items.at(-1)?.date;
  const buckets=data?.buckets?.filter(b=>grain==='day' || b.date===currentDay) ?? [];
  const hourFormat=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:tz,timeZoneName:'shortOffset'});
  const label=(b:CallBucket)=>grain==='day' ? b.date : hourFormat.format(new Date(b.start));
  const number=(n:number)=>n.toLocaleString('zh-CN',{maximumSignificantDigits:4});
  const format=(b:CallBucket)=>{
    if (metric==='chargedMicros') return money(b.chargedMicros);
    if (metric==='tokens') return BigInt(b.tokens).toLocaleString('zh-CN');
    if (metric==='averageMs') return b.averageMs===null ? '无耗时样本' : number(b.averageMs)+' ms';
    return number(b[metric]);
  };
  const peak=buckets.reduce<CallBucket|undefined>((best,b)=>b[metric]!==null && (!best || Number(b[metric])>Number(best[metric])) ? b : best,undefined);
  const hasRequests=buckets.some(b=>b.requests>0);
  return <><section className="panel" aria-labelledby="trend-title">
    <h2 id="trend-title">用量趋势</h2>
    <div className="filters">
      <label>时间范围<select value={days} onChange={e=>setDays(e.target.value==='30' ? '30' : '7')}>
        <option value="7">最近 7 天</option><option value="30">最近 30 天</option>
      </select></label>
      <label>统计粒度<select value={grain} onChange={e=>setGrain(e.target.value==='hour'?'hour':'day')}>
        <option value="day">按日</option><option value="hour">按小时</option></select></label>
      {grain==='hour' && data && <label>查看日期<select value={currentDay} onChange={e=>setHourDay(e.target.value)}>
        {data.items.map(d=><option key={d.date}>{d.date}</option>)}</select></label>}
      <label>指标<select value={metric} onChange={e=>setMetric(e.target.value as keyof typeof trendMetrics)}>
        {Object.entries(trendMetrics).map(([key,title])=><option key={key} value={key}>{title}</option>)}
      </select></label>
      <button type="button" onClick={refresh}>刷新趋势</button>
    </div>
    <ErrorNote error={error} />
    <p className="muted">按请求创建时间归入 {tz} 的日期。RPM 为全部已记录请求数除以区间分钟数，TPM 为已结算输入与输出 Token 之和除以相同分钟数。当前区间按已过时间计算。</p>
    <p className="muted">平均响应时间只计有耗时记录的已结算请求，从网关开始准备预占到写入结算时计时，流式调用包含生成过程。失败和待核对请求计入请求数。</p>
    {data ? <>
      {hasRequests ? <><p className="muted trend-summary">{grain==='day'?'单日':'小时'}峰值 · {peak?format(peak):'无耗时样本'}</p>
        <div className="trend-chart" aria-hidden="true">{buckets.map(b=>
          <div key={b.start} title={label(b)+' · '+trendMetrics[metric]+' '+format(b)}
            style={{height:(peak && Number(peak[metric])>0 ? Number(b[metric])/Number(peak[metric])*100 : 0)+'%'}} />)}</div>
        <div className="trend-dates" aria-hidden="true"><span>{label(buckets[0])}</span><span>{label(buckets[buckets.length-1])}</span></div>
      </> : <p className="muted trend-summary">这段时间没有请求。</p>}
      <details className="trend-details">
        <summary>查看按{grain==='day'?'日':'小时'}明细</summary>
        <div className="table-wrap"><table className="phone-records"><thead><tr>
          {[grain==='day'?'日期':'小时','请求数','计费 Token','实际扣费','RPM','TPM','平均响应时间','耗时样本'].map(title=><th key={title} scope="col">{title}</th>)}
          </tr></thead><tbody>{buckets.map(b=><tr key={b.start}><th scope="row">{label(b)}</th>
            <td data-label="请求数">{b.requests}</td><td data-label="计费 Token">{BigInt(b.tokens).toLocaleString('zh-CN')}</td>
            <td data-label="实际扣费">{money(b.chargedMicros)}</td><td data-label="RPM">{number(b.rpm)}</td><td data-label="TPM">{number(b.tpm)}</td>
            <td data-label="平均响应时间">{b.averageMs===null?'—':number(b.averageMs)+' ms'}</td><td data-label="耗时样本">{b.timedRequests}</td>
          </tr>)}</tbody></table></div>
      </details>
    </> : !error && <p className="muted trend-summary">正在读取趋势…</p>}
  </section>{data && <CostSources data={data} tz={tz}/>}</>;
}

function BalanceNotice({wallet,link=false}:{wallet:Pick<Wallet,'operations'|'availableMicros'>;link?:boolean}){
  const policy=wallet.operations;
  if(!policy)return null;
  const available=BigInt(wallet.availableMicros);
  const low=BigInt(policy.low)>0n&&available<BigInt(policy.low);
  const units=policy.units===null?null:available*BigInt(policy.units);
  const suffix=units===null?'':String(units%1000000n).padStart(6,'0').replace(/0+$/,'');
  return <>
    {units!==null&&<p className="muted">可用额度 {(units/1000000n).toLocaleString('zh-CN')}{suffix&&'.'+suffix} 单位（每美元 {policy.units?.toLocaleString('zh-CN')} 单位）</p>}
    {low&&<p className="tip" role="status">可用余额低于 {money(policy.low)}。{link?<a href="/redeem">查看兑换与流水</a>:'有试点兑换码时可在下方兑换。'}</p>}
  </>;
}

export function Dashboard({tz}:{tz:string}) {
  const {data,error,refresh} = useData<Wallet>('/api/dashboard?tz='+encodeURIComponent(tz),1200);
  return <><div className="dashboard-heading"><Heading title="概览" description="核对可用额度、预占和已结算费用。" />
    <div className="actions"><a className="action primary" href="/keys">管理密钥</a><a className="action" href="/usage">查看使用记录</a>
      <a className="action" href="/redeem">兑换额度</a>
      <button type="button" onClick={refresh}><Glyph path="M20 10a8 8 0 1 0-1 7M20 4v6h-6"/>刷新余额和汇总</button></div></div>
    <ErrorNote error={error} />
    {data ? <><section className="panel wallet-summary" aria-labelledby="wallet-title"><div className="wallet-heading"><h2 id="wallet-title">余额</h2><small className="muted">更新于 {new Date(data.asOf).toLocaleTimeString('zh-CN',{timeZone:tz})}</small></div>
      <dl className="metrics">
        <div><dt>可用余额</dt><dd data-testid="available">{money(data.availableMicros)}</dd></div>
        <div><dt>账面余额</dt><dd data-testid="balance">{money(data.balanceMicros)}</dd></div>
        <div><dt>预占金额</dt><dd data-testid="held">{money(data.heldMicros)}</dd></div>
        {data.refundHeldMicros && data.refundHeldMicros!=='0' && <div><dt>退款冻结</dt><dd>{money(data.refundHeldMicros)}</dd></div>}
      </dl>
      <BalanceNotice wallet={data} link/>
      <p className="muted">{data.heldMicros!=='0' ? '预占额度暂留给处理中或待核对的请求。' : '当前没有预占额度。'}</p>
      {data.reviewCount>0 && <p><a href="/usage?status=review">查看 {data.reviewCount} 笔待核对请求</a></p>}
    </section>
    {data.requests===0 && <section className="panel first-call" aria-labelledby="first-call-title">
      <h2 id="first-call-title">发起第一次调用</h2>
      <ol className="setup-steps">
        <li><strong>准备额度</strong><p>{BigInt(data.availableMicros)>0n ? '已有可用余额，可用于请求预占。' : '可用余额为零。有兑换码时可先兑换试点额度。'}</p>
          <a href="/redeem">查看额度与流水</a></li>
        <li><strong>保存分组密钥</strong><p>{data.activeKeys>0 ? '已有启用的密钥，可使用已保存的完整值。' : '创建一把 API 密钥，并保存仅显示一次的完整值。'}</p>
          <a href="/keys">{data.activeKeys>0 ? '管理密钥' : '创建第一把密钥'}</a></li>
        <li><strong>运行示例并查账</strong><p>使用密钥所属分组的模型调用一次，再用响应里的请求 ID 查账。</p>
          <a href="/keys#connection-guide">查看接入示例</a></li>
      </ol>
    </section>}
    <section className="panel" aria-labelledby="account-limits"><h2 id="account-limits">账号限额与用量</h2>
      <dl className="metrics">
        <div><dt>最近 60 秒请求数</dt><dd>{data.requestsLastMinute}</dd></div>
        <div><dt>账号 RPM 上限</dt><dd>{data.accountRpmLimit ?? '未配置'}</dd></div>
        {data.accountTpmLimit!=null&&<div><dt>账号 TPM 上限</dt><dd>{data.accountTpmLimit.toLocaleString('zh-CN')}</dd></div>}
        {data.accountConcurrentLimit!=null&&<div><dt>账号并发上限</dt><dd>{data.accountConcurrentLimit}</dd></div>}
        <div><dt>已占用密钥名额</dt><dd>{data.occupiedKeySlots}</dd></div>
        <div><dt>密钥名额上限</dt><dd>{data.keySlotLimit ?? '未配置'}</dd></div>
        <div><dt>启用且未到期的密钥</dt><dd>{data.activeKeys}</dd></div>
      </dl>
      {data.occupiedKeySlots>data.activeKeys && <p>已到期的启用密钥仍占用名额。可在<a href="/keys">密钥管理</a>中停用或撤销。</p>}
    </section>
    <section className="panel"><h2>用量与已结算费用</h2><p>统计时区 {tz}</p>
      <dl className="metrics">
        <div><dt>今日 / 累计请求</dt><dd>{data.todayRequests} / {data.requests}</dd></div>
        <div><dt>今日 / 累计计费 Token</dt><dd>{data.todayTokens} / {data.tokens}</dd></div>
        <div><dt>今日实际扣费</dt><dd>{money(data.todayChargedMicros)}</dd></div>
        <div><dt>累计实际扣费</dt><dd>{money(data.chargedMicros)}</dd></div>
        <div><dt>累计标准费用</dt><dd>{money(data.standardMicros)}</dd></div>
      </dl>
    </section></> : <Placeholder error={error} />}
    <UsageTrend tz={tz} />
  </>;
}

export function Pricing({initialModel=''}:{initialModel?:string}) {
  const {data,error,refresh} = useData<{rates:Rate[]}>('/api/catalog');
  const [search,setSearch] = useState('');
  const [group,setGroup] = useState('');
  const [provider,setProvider] = useState('');
  const [streaming,setStreaming] = useState(false);
  const [compare,setCompare] = useState(initialModel);
  const [basis,setBasis] = useState('group');
  const providers = {mock:'模拟',compatible:'兼容上游',openai:'OpenAI'};
  const rates = data?.rates ?? [];
  const groups = new Map(rates.map(rate=>[rate.groupId,rate.groupName]));
  const modelCounts = new Map<string,number>();
  for (const rate of rates) modelCounts.set(rate.model,(modelCounts.get(rate.model)??0)+1);
  const rows = rates.filter(rate=>compare ? rate.model===compare :
    rate.model.toLowerCase().includes(search.trim().toLowerCase()) && (!group || rate.groupId===group) &&
    (!provider || rate.upstream===provider) && (!streaming || rate.streaming))
    .sort((a,b)=>a.model.localeCompare(b.model) || a.groupName.localeCompare(b.groupName,'zh-CN'));
  return <><Heading title="模型价格" description="按模型与分组比较每百万 Token 的单价，选择后查看接入示例。" />
    <section className="panel catalog" aria-label="模型目录">
      {compare ? <div className="actions"><h2>{compare} · 分组比价</h2>
        <button onClick={()=>setCompare('')}>返回筛选结果</button></div> :
        <div className="filters">
          <label>模型名称<input type="search" value={search} onChange={e=>setSearch(e.target.value)} /></label>
          <label>分组<select value={group} onChange={e=>setGroup(e.target.value)}><option value="">全部分组</option>
            {[...groups].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <label>上游<select value={provider} onChange={e=>setProvider(e.target.value)}><option value="">全部上游</option>
            {Object.entries(providers).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <label className="check"><input type="checkbox" checked={streaming} onChange={e=>setStreaming(e.target.checked)}/>支持流式</label>
          <button disabled={!search && !group && !provider && !streaming} onClick={()=>{
            setSearch('');setGroup('');setProvider('');setStreaming(false);
          }}>重置筛选</button>
        </div>}
      <div className="filters catalog-basis">
        <label>价格口径<select value={basis} onChange={e=>setBasis(e.target.value)}>
          <option value="group">分组单价（已计倍率）</option><option value="base">基础单价（乘倍率前）</option>
        </select></label><button onClick={refresh}>刷新目录</button>
      </div>
      <ErrorNote error={error}/>
      {!data ? <p role="status">{error?'暂时无法读取目录，请刷新重试。':'正在读取目录…'}</p> :
        !rows.length ? <p className="list-empty">{!rates.length?'暂无可用模型。':compare?'该模型已退出目录。':'没有符合条件的模型，可重置筛选。'}</p> :
        <div className="table-wrap" role="region" aria-label="费率表格" tabIndex={0}><table className="phone-records" aria-label={compare?'模型分组比价':'模型费率'}>
          <caption>{basis==='group'?'分组单价':'基础单价'} · 美元 / 百万 Token</caption>
          <thead><tr>{['模型','分组','输入','缓存读取','输出','倍率','请求方式','接入'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{rows.map(rate=>{
            const multiplier = basis==='group'?rate.multiplierBps:10000;
            return <tr key={rate.groupId+rate.model}><th scope="row"><code>{rate.model}</code><br/><small>{providers[rate.upstream]}</small></th>
              <td data-label="分组">{rate.groupName}</td><td data-label="输入">{catalogPrice(rate.inputMicros,multiplier)}</td><td data-label="缓存读取">{catalogPrice(rate.cacheMicros,multiplier)}</td>
              <td data-label="输出">{catalogPrice(rate.outputMicros,multiplier)}</td><td data-label="倍率">{rate.multiplierBps/10000}×{rate.personal?' · 个人':''}</td><td data-label="请求方式">{rate.streaming?'流式 / 非流式':'非流式'}</td>
              <td data-label="接入" className="record-wide"><a href={guidePath({model:rate.model,groupId:rate.groupId})}>接入此模型</a>
                {!compare && (modelCounts.get(rate.model)??0)>1 && <button onClick={()=>setCompare(rate.model)}>比较分组</button>}</td>
            </tr>;
          })}</tbody></table></div>}
    </section>
  </>;
}

type NewKey = {id:string;secret:string;name:string;groupId:string;groupName:string;ipRestricted:boolean};
type Step = 'form' | 'secret' | 'confirm';

function CallExample({endpoint,rate,initialLanguage='PowerShell'}:{endpoint:string;rate:Rate;initialLanguage?:ExampleLanguage}) {
  const [notice,setNotice] = useState('');
  const [language,setLanguage]=useState<ExampleLanguage>(initialLanguage);
  const [stream,setStream]=useState(false);
  const canStream=rate.streaming && language!=='PowerShell';
  const example=callExample(endpoint,rate,language,stream);
  async function copy() {
    try { await navigator.clipboard.writeText(example); setNotice('已复制 '+language+' 示例。'); }
    catch { setNotice('请选中下方示例，手动复制。'); }
  }
  return <>
    <div className="filters"><label>示例语言<select value={language} onChange={e=>{setLanguage(e.target.value as ExampleLanguage);setNotice('');}}>
      {['cURL','Python','PowerShell'].map(l=><option key={l}>{l}</option>)}</select></label>
      {canStream && <label>响应方式<select value={stream?'stream':'json'} onChange={e=>{setStream(e.target.value==='stream');setNotice('');}}>
        <option value="json">非流式 JSON</option><option value="stream">流式 SSE</option></select></label>}</div>
    <p>{language==='cURL'?'在 Bash 中运行（需安装 curl）。':language==='Python'?'保存为 example.py，使用 Python 3 运行。':'在 PowerShell 中运行。'}
      示例从环境变量 <code>OPENTOKEN_API_KEY</code> 或终端的隐藏输入读取本组密钥。每次运行会发起一笔{rate.upstream==='mock'?'模拟':'上游'}调用。</p>
    <div className="example-bar"><strong>{language} · {canStream && stream?'流式':'非流式'}</strong><button onClick={copy}>复制示例</button></div>
    <pre className="call-example" tabIndex={0} aria-label={language+' 调用示例'}><code>{example}</code></pre>
    <p role="status">{notice}</p>
    <p>复制{language==='cURL'?'响应头 X-Request-Id':'输出的 OpenToken request ID'}，到<a href="/usage">使用记录</a>查询预占、扣费和释放金额。</p>
  </>;
}

function ClientImport({endpoint,rate,apiKey}:{endpoint:string;rate:Rate;apiKey:GuideKey}) {
  const [open,setOpen]=useState(false);
  const [notice,setNotice]=useState('');
  const savedKey=useRef<HTMLInputElement>(null);
  return <div><button type="button" aria-expanded={open} onClick={()=>{setNotice('');setOpen(!open);}}>导入 CC Switch</button>
    {open && <>
      <p>在桌面端 CC Switch 4.0.44 中核对地址和模型，并选择写入 OpenCode 配置。客户端会在本机保存你输入的密钥。</p>
      {rate.streaming ? <details><summary>用 OpenCode 发起第一笔文本调用</summary>
        <p>在导入模型的配置中将 <code>limit.output</code> 设为 {rate.maxOutputTokens}，将 <code>limit.context</code> 设为 {rate.maxContextTokens}。
          使用单步、关闭工具的文本代理。运行 <code>opencode models</code> 查到实际的供应商 ID，再在终端运行：</p>
        <pre className="call-example"><code>{'opencode run --agent text-only -m "供应商ID/'+rate.model+'" "Hello"'}</code></pre>
        <p>在独立的 OpenCode 配置中加入以下 <code>agent</code> 条目，关闭自动标题和摘要调用。</p>
        <pre className="call-example"><code>{JSON.stringify({'text-only':{description:'单步文本调用',mode:'primary',prompt:'Answer the text message directly.',permission:{'*':'deny'},steps:1},title:{disable:true},summary:{disable:true}},null,2)}</code></pre>
      </details> : <p>此模型只支持非流式调用。导入后可使用上方的非流式示例验证接入。</p>}
    <form onSubmit={e=>{
      e.preventDefault();
      const form=e.currentTarget;
      const value=savedKey.current?.value.trim() || '';
      const url=ccSwitchImportUrl(endpoint,rate.model,apiKey.prefix,value);
      if (!url) {
        setNotice('请输入与所选前缀匹配的完整密钥。');return;
      }
      form.reset();setNotice('请在 CC Switch 确认。若未打开，请检查桌面客户端是否已安装。');
      window.location.assign(url);
    }}>
      <label>已保存的密钥（{apiKey.prefix}…）<input ref={savedKey} type="password" autoComplete="off" required /></label>
      <button type="submit">在 CC Switch 中导入</button>
    </form><p role="status">{notice}</p></>}
  </div>;
}

export function IntegrationHelp({selection,lines=[]}:{selection?:CatalogSelection;lines?:ApiLine[]}) {
  const catalog=useData<{rates:Rate[]}>('/api/catalog');
  const options=useData<KeyOptions>('/api/keys/options');
  const [choice,setChoice]=useState(selection?selection.groupId+'/'+selection.model:'');
  const [endpoint,setEndpoint]=useState('');
  const [lineId,setLineId]=useState('direct');
  useEffect(()=>setEndpoint(location.origin+'/v1'),[]);
  const rates=catalog.data?.rates??[];
  const selected=choice?rates.find(r=>r.groupId+'/'+r.model===choice):rates[0];
  const boundKey=options.data?.active.find(k=>k.id===selection?.keyId && k.groupId===selected?.groupId);
  const exampleEndpoint=selection?.keyId && !boundKey ? '' : boundKey?.ipRestricted ? options.data?.ingressBaseUrl : (lineId==='trusted'?lines.find(line=>line.id==='trusted')?.url:endpoint);
  return <><Heading title="接入帮助" description="选定模型和分组，运行一次调用，再按请求编号核对账单。"/>
    <section className="panel connection-guide"><h2>选择模型与分组</h2>
      <ErrorNote error={catalog.error}/>
      {catalog.error && <button onClick={catalog.refresh}>重新加载目录</button>}
      {catalog.data ? rates.length ? <>
        <label>模型与分组<select value={selected?selected.groupId+'/'+selected.model:''} onChange={e=>{
          const next=rates.find(r=>r.groupId+'/'+r.model===e.target.value);
          if (next && selection?.keyId) location.assign(helpPath({...next,keyId:selection.keyId}));
          else setChoice(e.target.value);
        }}>
          {!selected && <option value="">原选择已不可用，请重新选择</option>}
          {rates.filter(r=>!selection?.keyId || r.groupId===selection.groupId).map(r=><option key={r.groupId+'/'+r.model} value={r.groupId+'/'+r.model}>{r.model} · {r.groupName}</option>)}</select></label>
        {selected && <p>使用「{selected.groupName}」的启用密钥。完整值只在创建时显示一次。<a href={guidePath({...selected,keyId:selection?.keyId})}>创建或选择该分组密钥</a></p>}
      </> : <p>当前没有可用模型。</p> : !catalog.error && <p>正在读取模型目录…</p>}
    </section>
    {selected && exampleEndpoint && <section className="panel connection-guide"><h2>运行调用示例</h2>
      {!boundKey?.ipRestricted&&lines.length>1&&<label>调用线路<select value={lineId} onChange={e=>setLineId(e.target.value)}>
        {lines.map(line=><option key={line.id} value={line.id}>{line.label}</option>)}
      </select></label>}
      <CallExample key={selected.groupId+'/'+selected.model+'/'+exampleEndpoint} rate={selected} endpoint={exampleEndpoint} initialLanguage="cURL"/></section>}
    {selected && selection?.keyId && options.data && !exampleEndpoint && <p>所选密钥或可信 API 入口不可用，请返回密钥列表核对。</p>}
    <section className="panel"><h2>查账与错误处理</h2>
      <p>在<a href="/usage">使用记录</a>输入网关返回的请求 ID。已结算请求的预占减去释放金额，等于<a href="/redeem">钱包流水</a>中同编号的扣款。</p>
      <h3>余额不足（402）</h3><p><code>insufficient_balance</code> 表示可用余额不足以预占本次费用，请核对<a href="/dashboard">可用余额和在途预占</a>，或前往<a href="/redeem">兑换额度</a>。
        如果错误码为 <code>key_budget_exceeded</code>，请在<a href="/keys">密钥管理</a>核对累计额度。</p>
      <h3>请求限流（429）</h3><p><code>rate_limit</code> 对应该密钥的 RPM，<code>account_rate_limit</code> 对应账号共享的上限。降低请求频率，等最近一分钟的计数回落后再发起调用。</p>
      <h3>账单待核对</h3><p>收到 <code>billing_review</code>、流中出现错误或连接中断时，请保留响应头或错误体中的请求 ID，先到<a href="/usage?status=review">待核对记录</a>或按编号查账。保留的预占会在结算或释放后更新。结果未确认时重复提交可能产生另一笔费用。</p>
    </section></>;
}

function localExpiry(value?:string|null) {
  if (!value) return '';
  const date=new Date(value);
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

function KeyAccessFields({policy,available}:{policy?:KeyPolicy;available:boolean}) {
  return <>
    <label>到期时间（本地时间，可选）<input type="datetime-local" name="expiresAt" defaultValue={localExpiry(policy?.expiresAt)}/></label>
    <label>允许的 IP 或 CIDR（每行一个）<textarea name="allowedIps" rows={2} maxLength={3200}
      defaultValue={policy?.allowedIps.join('\n')} disabled={!available && !policy?.allowedIps.length}
      placeholder="例如 192.0.2.8 或 2001:db8::/48"/></label>
    <p className="muted">到期时间留空表示长期有效。{available?'IP 列表留空表示不限来源，最多 64 项。':'当前入口尚未启用来源验证，已有限制可清空。'}</p>
  </>;
}

function readKeyPolicy(form:FormData,existing?:KeyPolicy):Partial<KeyPolicy> {
  const changes:Partial<KeyPolicy>={};
  const local=String(form.get('expiresAt')??'');
  if (local!==localExpiry(existing?.expiresAt)) {
    const timestamp=local ? new Date(local).getTime() : null;
    if (timestamp!==null && !(timestamp>Date.now())) throw new Error('请选择未来的到期时间。');
    changes.expiresAt=timestamp!==null?new Date(timestamp).toISOString():null;
  }
  const ips=String(form.get('allowedIps')??'').split(/\r?\n/).map(ip=>ip.trim()).filter(Boolean);
  if (ips.length>64) throw new Error('IP 允许列表最多 64 项。');
  if (JSON.stringify(ips)!==JSON.stringify(existing?.allowedIps??[])) changes.allowedIps=ips;
  return changes;
}

function readKeyCap(form:FormData) {
  const cap = String(form.get('cap') || '').trim();
  if (!cap) return null;
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(cap) || Number(cap)<=0) throw new Error('累计额度必须大于零，且最多六位小数。');
  const [whole,dec=''] = cap.split('.');
  return String(BigInt(whole)*1_000_000n+BigInt(dec.padEnd(6,'0')));
}

export function Keys({selection}:{selection?:CatalogSelection}) {
  const keys = useData<KeyOptions>('/api/keys/options');
  const [search,setSearch] = useState('');
  const [filters,setFilters] = useState({q:'',status:'',groupId:''});
  const [cursors,setCursors] = useState<string[]>([]);
  const query = new URLSearchParams({limit:'10'});
  for (const [name,value] of Object.entries(filters)) if (value) query.set(name,value);
  if (cursors.length) query.set('cursor',cursors.at(-1)!);
  const [detailKey,setDetailKey]=useState('');
  const page = useData<{items:KeyRow[];nextCursor:string|null}>('/api/keys?'+query,detailKey?1200:0);
  const [editing,setEditing] = useState<KeyRow>();
  const [editError,setEditError] = useState('');
  const [saving,setSaving] = useState(false);
  const editDialog = useRef<HTMLDialogElement>(null);
  function refreshKeys() { keys.refresh(); page.refresh(); }
  function filterBy(change:Partial<typeof filters>) {
    setFilters(previous=>({...previous,...change})); setCursors([]); setDetailKey('');
  }
  const catalog = useData<{rates:Rate[]}>('/api/catalog');
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const keyField = useRef<HTMLInputElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const open = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController>(null);
  const [step,setStep] = useState<Step>('form');
  const [created,setCreated] = useState<NewKey>();
  const [saved,setSaved] = useState(false);
  const [creating,setCreating] = useState(false);
  const [unknown,setUnknown] = useState(false);
  const [formError,setFormError] = useState('');
  const [notice,setNotice] = useState('');
  const [pageError,setPageError] = useState('');
  const [demoBusy,setDemoBusy] = useState(false);
  const lastDemo = useRef<string>(null);
  const [revoke,setRevoke] = useState<KeyRow>();
  const revokeDialog = useRef<HTMLDialogElement>(null);
  const revokeTrigger = useRef<HTMLButtonElement>(null);
  const [endpoint,setEndpoint] = useState('');
  const [guideKeyId,setGuideKeyId] = useState(selection?.keyId??'');
  const [guideModel,setGuideModel] = useState(selection?.model??'');
  const guideTitle = useRef<HTMLHeadingElement>(null);
  const focusGuideOnClose = useRef(false);
  const targetRate = selection && catalog.data?.rates.find(rate=>rate.groupId===selection.groupId && rate.model===selection.model);
  const activeKeys = keys.data?.active.filter(key=>!selection || key.groupId===targetRate?.groupId) ?? [];
  const guideKey = guideKeyId ? activeKeys.find(key=>key.id===guideKeyId) : activeKeys[0];
  const guideRates = catalog.data?.rates.filter(rate=>rate.groupId===guideKey?.groupId && (!selection || selection.keyId || rate.model===selection.model)) ?? [];
  const guideRate = guideRates.find(rate=>rate.model===guideModel) ?? guideRates[0];
  const helpRate=guideRate || targetRate || selection;
  const helpSelection=helpRate && {...helpRate,keyId:guideKey?.id || selection?.keyId};
  const guideEndpoint=!keys.data || (guideKeyId && !guideKey) ? null :
    guideKey?.ipRestricted ? keys.data.ingressBaseUrl : endpoint;
  const groups = selection ? (targetRate?[targetRate]:[]) : [...new Map(catalog.data?.rates.map(rate => [rate.groupId,rate])).values()];
  const demoAllowed = !created?.ipRestricted && (!selection || selection.model==='mock-text') &&
    catalog.data?.rates.some(rate=>rate.groupId===created?.groupId && rate.model==='mock-text');
  const clear = useCallback(() => {
    request.current?.abort();
    if (keyField.current) keyField.current.value = '';
    setCreated(undefined); setSaved(false); setStep('form'); setFormError(''); setNotice('');
    setUnknown(false); setCreating(false);
  },[]);
  useEffect(() => {
    setEndpoint(location.origin+'/v1');
    const hide = () => { clear(); dialog.current?.close(); };
    window.addEventListener('pagehide',hide);
    return () => { window.removeEventListener('pagehide',hide); request.current?.abort(); };
  },[clear]);
  useEffect(() => {
    if (!dialog.current?.open) return;
    if (step==='confirm') keep.current?.focus();
    else if (step==='secret') title.current?.focus();
    else nameField.current?.focus();
  },[step]);

  function dismiss() {
    clear();
    dialog.current?.close();
  }
  function startCreate() {
    clear(); nameField.current?.form?.reset(); dialog.current?.showModal(); nameField.current?.focus();
  }
  function showGuide() {
    if (!created || !saved) return;
    setGuideKeyId(created.id); setGuideModel('');
    focusGuideOnClose.current = true;
    dismiss();
  }
  function close() {
    if (creating) return;
    if (step==='secret' && !saved) setStep('confirm');
    else if (step==='confirm') setStep('secret');
    else dismiss();
  }
  async function create(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || unknown) return;
    const form = new FormData(event.currentTarget);
    let capMicros,policy;
    try { capMicros = readKeyCap(form); policy=readKeyPolicy(form); }
    catch (error) {
      setFormError((error as Error).message);
      return;
    }
    const controller = new AbortController();
    const groupId = String(form.get('groupId'));
    request.current = controller;
    setCreating(true); setFormError('');
    try {
      const result = await api<Pick<NewKey,'id'|'secret'|'name'>>('/api/keys',{method:'POST',body:JSON.stringify({
        name:form.get('name'),groupId,rpm:Number(form.get('rpm')),capMicros,...policy,
      }),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])});
      if (!controller.signal.aborted) {
        setCreated({...result,groupId,groupName:groups.find(rate=>rate.groupId===groupId)?.groupName || '',ipRestricted:!!policy.allowedIps?.length});
        setStep('secret'); setCursors([]); refreshKeys();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status<500) setFormError(error.message);
      else { setUnknown(true); setFormError('创建结果未确认。请先刷新列表，确认是否已创建。'); }
    } finally { if (!controller.signal.aborted) setCreating(false); }
  }
  async function copyKey() {
    try { await navigator.clipboard.writeText(created!.secret); setNotice('已复制密钥。'); }
    catch { keyField.current?.select(); setNotice('复制失败，已选中密钥，可手动复制。'); }
  }
  async function demo() {
    if (!created || !demoAllowed || demoBusy || lastDemo.current===created.id) return;
    lastDemo.current = created.id;
    setDemoBusy(true);
    setNotice('调用已发起。可在新标签页查看实时余额和请求。');
    try {
      const result = await api<{id:string}>('/v1/chat/completions',{method:'POST',
        headers:{Authorization:'Bearer '+created.secret,'Idempotency-Key':crypto.randomUUID()},
        body:JSON.stringify({model:'mock-text',messages:[{role:'user',content:'运行本地演示'}],max_completion_tokens:128})});
      setNotice('调用已结算。请求编号：'+result.id);
    } catch (error) {
      setNotice(error instanceof ApiError ? error.message+(error.requestId ? ' 请求编号：'+error.requestId : '') : '调用结果未确认，请到使用记录核对。');
    } finally { setDemoBusy(false); }
  }
  async function changeKey(row:KeyRow, remove = false) {
    setPageError('');
    try {
      await api('/api/keys/'+row.id,remove ? {method:'DELETE'} : {method:'PATCH',
        body:JSON.stringify({status:row.status==='active'?'disabled':'active'})});
      refreshKeys();
    } catch (error) { setPageError(error instanceof ApiError ? error.message : '暂时无法更新密钥。'); }
  }
  async function saveKey(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || saving) return;
    const form = new FormData(event.currentTarget);
    const edit:Partial<KeyPolicy> & {name?:string;rpm?:number;capMicros?:string|null} = {};
    setSaving(true); setEditError('');
    try {
      const name = String(form.get('name')).trim(), rpm = Number(form.get('rpm')), cap = readKeyCap(form);
      Object.assign(edit,readKeyPolicy(form,editing));
      if (name!==editing.name) edit.name=name;
      if (rpm!==editing.rpm) edit.rpm=rpm;
      if (cap!==editing.capMicros) edit.capMicros=cap;
      if (Object.keys(edit).length) {
        await api('/api/keys/'+editing.id,{method:'PATCH',body:JSON.stringify(edit)});
        refreshKeys(); setNotice('密钥设置已保存。');
      }
      editDialog.current?.close();
    } catch (error) { setEditError(error instanceof Error ? error.message : '暂时无法保存密钥。'); }
    finally { setSaving(false); }
  }
  return <><Heading title="API 密钥" description="创建分组密钥，将模型接入本地兼容客户端。" />
    <div className="actions">
      <button ref={open} className="primary" disabled={!groups.length} onClick={startCreate}>创建密钥</button>
      <button onClick={() => {refreshKeys();catalog.refresh();}}>刷新列表</button>
    </div>
    <ErrorNote error={keys.error || catalog.error || pageError} />
    <section className="panel"><h2>接入地址</h2><p><code>{guideEndpoint || '暂无可用入口'}</code></p>
      <button disabled={!guideEndpoint} onClick={async () => {try { await navigator.clipboard.writeText(guideEndpoint!); setPageError(''); setNotice('已复制接入地址。'); }
        catch {setPageError('复制失败，可选中地址后手动复制。');}}}>复制接入地址</button>
      <p className="muted">密钥只能使用所属分组的模型。可用模型及流式支持见 <a href="/pricing">模型价格</a>。</p>
      {!created && notice && <p role="status">{notice}</p>}
    </section>
    <section id="connection-guide" className="panel connection-guide">
      <h2 ref={guideTitle} tabIndex={-1}>首次调用示例</h2>
      <a href={helpSelection?helpPath(helpSelection):'/help'}>查看接入帮助与查账说明</a>
      {targetRate && <p>当前选择 <strong>{targetRate.model}</strong> · {targetRate.groupName}。<a href="/pricing">更换模型或分组</a></p>}
      {!keys.data || !catalog.data ? <p>{keys.error || catalog.error ? '无法读取分组或密钥，请刷新列表。' : '正在读取分组与密钥…'}</p> :
        selection && !targetRate ? <p className="list-empty">所选模型与分组当前不可用，请<a href="/pricing">返回模型目录</a>重新选择。</p> :
        !guideKey ? <><p>{targetRate?'该分组暂无启用的密钥。':'请先创建或恢复一把密钥。'}保存完整值后即可查看调用示例。</p>
          {targetRate && <button onClick={startCreate}>为此分组创建密钥</button>}</> :
        <><div className="filters"><label>使用密钥<select value={guideKey.id} onChange={e=>{
          if (selection?.keyId && guideRate) location.assign(guidePath({...guideRate,keyId:e.target.value}));
          else {setGuideKeyId(e.target.value);setGuideModel(guideRate?.model??'');}
        }}>
          {activeKeys.map(key=><option key={key.id} value={key.id}>{key.name} · {key.prefix}… · {key.groupName}</option>)}
        </select></label>
        {guideRate && <label>调用模型<select value={guideRate.model} onChange={e=>{
          if (selection?.keyId) location.assign(guidePath({model:e.target.value,groupId:guideKey.groupId,keyId:guideKey.id}));
          else setGuideModel(e.target.value);
        }}>
          {guideRates.map(rate=><option key={rate.model} value={rate.model}>{rate.model}</option>)}
        </select></label>}</div>
        {guideRate && guideEndpoint ? <><CallExample key={guideKey.id+guideRate.model} endpoint={guideEndpoint} rate={guideRate} />
          <ClientImport key={guideKey.id+guideRate.model+guideEndpoint} endpoint={guideEndpoint} rate={guideRate} apiKey={guideKey}/></> :
          guideRate ? <p>此密钥需要可信 API 入口，请联系管理员完成配置。</p> :
          <p>当前分组暂无可调用模型，请查看<a href="/pricing">模型价格</a>或选择其他密钥。</p>}</>}
    </section>
    <section className="panel table-wrap"><h2>密钥列表</h2>
      <form className="filters" onSubmit={e=>{e.preventDefault();const term=search.trim();
        const q=/^mg_[A-Za-z0-9_-]{43}$/.test(term)?term.slice(0,12):term;
        setSearch(q);filterBy({q});}}>
        <label>名称或公开前缀<input type="search" maxLength={80} value={search} onChange={e=>setSearch(e.target.value)} /></label>
        <button type="submit">搜索</button>
        <label>密钥状态<select value={filters.status} onChange={e=>filterBy({status:e.target.value})}>
          <option value="">全部状态</option>{['active','disabled','revoked'].map(s=><option key={s} value={s}>{statusLabel(s)}</option>)}</select></label>
        <label>所属分组<select value={filters.groupId} onChange={e=>filterBy({groupId:e.target.value})}>
          <option value="">全部分组</option>{keys.data?.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
        <button type="button" onClick={()=>{setSearch('');filterBy({q:'',status:'',groupId:''});}}>重置筛选</button>
      </form>
      <ErrorNote error={page.error}/>
      {!page.data ? <Placeholder error={page.error}/> : page.data.items.length ? <table className="phone-records" aria-label="密钥列表"><thead><tr><th scope="col">名称与前缀</th><th scope="col">分组</th><th scope="col">状态</th><th scope="col">额度 / RPM</th><th scope="col">操作</th></tr></thead>
        <tbody>{page.data.items.map(row => {
          const rates=catalog.data?.rates.filter(r=>r.groupId===row.groupId);
          const rate=rates?.find(r=>r.model===(guideRate?.model || selection?.model)) ?? rates?.[0];
          const canUse=keys.data?.active.some(k=>k.id===row.id);
          return <tr key={row.id}><td data-label="名称与前缀" className="record-wide">{row.name}<br/><code>{row.prefix}…</code></td><td data-label="分组">{row.groupName}</td>
          <td data-label="状态"><span className="badge">{statusLabel(row.status)}</span>
            {row.expiresAt && <div>{Date.parse(row.expiresAt)<=Date.now()?'已到期':'到期于'} {new Date(row.expiresAt).toLocaleString()}
              {row.status==='active' && Date.parse(row.expiresAt)<=Date.now() && ' · 停用可释放名额'}</div>}
            {row.allowedIps.length>0 && <div>{row.allowedIps.length} 项 IP 限制</div>}</td><td data-label="额度 / RPM">
            {row.capMicros===null?'未配置':money(row.capMicros)} / {row.rpm}
            <div><button type="button" aria-expanded={detailKey===row.id} aria-controls={'quota-'+row.id}
              onClick={()=>setDetailKey(detailKey===row.id?'':row.id)}>额度详情</button></div>
            <dl id={'quota-'+row.id} hidden={detailKey!==row.id}>
              <dt>累计额度</dt><dd>{row.capMicros===null?'未配置':money(row.capMicros)}</dd>
              <dt>已消费</dt><dd>{money(row.spentMicros)}</dd>
              <dt>在途预占</dt><dd>{money(row.heldMicros)}</dd>
              <dt>剩余额度</dt><dd>{row.remainingMicros===null?'未配置':money(row.remainingMicros)}</dd>
            </dl></td>
          <td data-label="操作" className="record-wide">{row.status!=='revoked' && <div className="actions">
            {canUse && rate && <a href={guidePath({...rate,keyId:row.id})}>使用此密钥</a>}
            <button onClick={()=>{setEditing(row);setEditError('');editDialog.current?.showModal();}}>编辑</button>
            <button onClick={() => void changeKey(row)}>{row.status==='active'?'停用':'恢复'}</button>
            <button onClick={e => { revokeTrigger.current=e.currentTarget; setRevoke(row); revokeDialog.current?.showModal(); }}>撤销</button></div>}</td></tr>;
        })}</tbody></table>
        : <p>{Object.values(filters).some(Boolean)||cursors.length?'没有匹配的密钥。':'还没有密钥。创建一把密钥即可发起第一次调用。'}</p>}
      <div className="actions"><button disabled={!cursors.length} onClick={()=>{setDetailKey('');setCursors(cursors.slice(0,-1));}}>上一页</button>
        <span>第 {cursors.length+1} 页</span><button disabled={!page.data?.nextCursor} onClick={()=>{setDetailKey('');setCursors([...cursors,page.data!.nextCursor!]);}}>下一页</button></div>
    </section>
    <dialog ref={editDialog} aria-labelledby="edit-key-title" onClose={()=>setEditing(undefined)} onCancel={e=>{if(saving)e.preventDefault();}}>
      <h2 id="edit-key-title">编辑密钥</h2>{editing && <form key={editing.id} onSubmit={saveKey}>
        <p>{editing.groupName} · <code>{editing.prefix}…</code></p>
        <label>名称<input name="name" required maxLength={80} defaultValue={editing.name}/></label>
        <label>累计额度（USD，可选）<input name="cap" inputMode="decimal" placeholder="留空表示不限"
          defaultValue={editing.capMicros===null?'':money(editing.capMicros).slice(4).replaceAll(',','')}/></label>
        <p className="muted">已消费 {money(editing.spentMicros)}，在途预占 {money(editing.heldMicros)}。保存时按最新金额核对下限。</p>
        <label>每分钟请求上限<input name="rpm" type="number" min={1} max={600} required defaultValue={editing.rpm}/></label>
        <KeyAccessFields policy={editing} available={!!keys.data?.ipPolicyAvailable}/>
        <ErrorNote error={editError}/><div className="actions"><button className="primary" disabled={saving}>{saving?'正在保存…':'保存'}</button>
          <button type="button" disabled={saving} onClick={()=>editDialog.current?.close()}>取消</button></div>
      </form>}
    </dialog>
    <dialog ref={dialog} aria-labelledby="key-title" onCancel={event => {event.preventDefault();close();}}
      onClose={() => {
        clear();
        (focusGuideOnClose.current ? guideTitle.current : open.current)?.focus();
        focusGuideOnClose.current = false;
      }}>
      <h2 id="key-title" tabIndex={-1} ref={title}>{step==='form'?'创建密钥':step==='secret'?'保存 API 密钥':'关闭密钥窗口？'}</h2>
      <form onSubmit={create} hidden={step!=='form'}>
        <p>完整密钥只在创建成功后显示一次。</p>
        <label>名称<input ref={nameField} name="name" required maxLength={80} placeholder="例如：本机测试" /></label>
        <label>分组<select name="groupId" required>{groups.map(rate =>
          <option key={rate.groupId} value={rate.groupId}>{rate.groupName}{rate.groupDescription?` · ${rate.groupDescription}`:''}</option>)}</select></label>
        <p className="muted">更换分组需要新建密钥。</p>
        <label>累计额度（USD，可选）<input name="cap" inputMode="decimal" placeholder="留空时受钱包可用余额约束" /></label>
        <label>每分钟请求上限<input name="rpm" type="number" min={1} max={600} defaultValue={20} required /></label>
        <KeyAccessFields available={!!keys.data?.ipPolicyAvailable}/>
        <ErrorNote error={formError} />
        <div className="actions">
          {unknown ? <button type="button" onClick={() => {refreshKeys();dialog.current?.close();}}>刷新列表</button> :
            <button className="primary" disabled={creating}>{creating?'正在创建…':'创建'}</button>}
          <button type="button" disabled={creating} onClick={close}>取消</button>
        </div>
      </form>
      {step==='secret' && created && <div><p>请保存此密钥。退出此窗口后只能查看前缀。</p>
        <p className="muted">{created.name} · {created.groupName}</p>
        <label>完整密钥<input ref={keyField} readOnly autoComplete="off" spellCheck={false} value={created.secret} /></label>
        <div className="actions"><button onClick={copyKey}>复制密钥</button>
          {demoAllowed && <button onClick={demo} disabled={demoBusy || lastDemo.current===created.id}>{demoBusy?'模拟调用进行中…':lastDemo.current===created.id?'已发起模拟调用':'模拟调用一次'}</button>}</div>
        <div className="actions"><a href="/dashboard" target="_blank" rel="noreferrer">在新标签页看余额</a>
          <a href={'/usage?key_id='+created.id} target="_blank" rel="noreferrer">在新标签页看请求</a></div>
        <p role="status">{notice}</p>
        <label className="check"><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />我已保存密钥</label>
        <div className="actions"><button className="primary" disabled={!saved} onClick={showGuide}>查看调用示例</button>
          <button onClick={close}>关闭</button></div>
      </div>}
      {step==='confirm' && <div><p>关闭后无法再次查看这把密钥的完整值。</p><div className="actions">
        <button ref={keep} onClick={() => setStep('secret')}>继续保存</button>
        <button className="danger" onClick={dismiss}>关闭并隐藏密钥</button></div></div>}
    </dialog>
    <dialog ref={revokeDialog} aria-label="撤销密钥" onClose={() => {revokeTrigger.current?.focus();setRevoke(undefined);}}>
      <h2>撤销密钥</h2><p>撤销后，使用「{revoke?.name}」的新请求将被拒绝。</p>
      <div className="actions"><button autoFocus onClick={() => revokeDialog.current?.close()}>取消</button>
        <button className="danger" onClick={() => {if (revoke) void changeKey(revoke,true);revokeDialog.current?.close();}}>确认撤销</button></div>
    </dialog>
  </>;
}

const recordMetrics = {requests:'请求数',inputTokens:'输入 Token',cachedTokens:'其中缓存读取',outputTokens:'输出 Token',
  tokens:'总 Token',chargedMicros:'实际扣费',heldMicros:'在途预占'} as const;
const emptyUsageFilter = {key_id:'',request_id:'',model:'',status:'',from:'',to:''};

function RecordTrend({data,from,to,tz}:{data?:UsageDay[];from:string;to:string;tz:string}) {
  const [metric,setMetric] = useState<keyof typeof recordMetrics>('requests');
  const days = data??[];
  const values = days.map(day=>BigInt(day[metric]));
  const peak = values.reduce((max,n)=>n>max?n:max,0n);
  const total = values.reduce((sum,n)=>sum+n,0n);
  const format = (n:bigint)=>metric==='chargedMicros'||metric==='heldMicros'?money(String(n)):n.toLocaleString('zh-CN');
  const start = from||days[0]?.date||'', end = to||days.at(-1)?.date||'';
  const dayNumber = (day:string)=>Date.parse(day+'T00:00:00Z')/86_400_000;
  const span = days.length ? dayNumber(end)-dayNumber(start) : 0;
  const x = (offset:number)=>span ? 8+984*offset/span : 500;
  const points = days.map((day,i)=>({offset:dayNumber(day.date)-dayNumber(start),
    y:96-(peak ? Number(values[i]*9200n/peak)/100 : 0)}));
  const line:string[] = [];
  let nextDay=0;
  for (const point of points) {
    if (point.offset>nextDay) line.push(x(nextDay)+',96',x(point.offset-1)+',96');
    line.push(x(point.offset)+','+point.y);
    nextDay=point.offset+1;
  }
  if (nextDay<=span) line.push(x(nextDay)+',96',x(span)+',96');
  return <section className="panel"><h2>筛选结果趋势</h2>
    <label>趋势指标<select value={metric} onChange={e=>setMetric(e.target.value as keyof typeof recordMetrics)}>
      {Object.entries(recordMetrics).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
    {days.length ? <>
      <p className="trend-summary">全部匹配记录 · {recordMetrics[metric]}合计 <strong>{format(total)}</strong></p>
      <svg className="usage-day-chart" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
        <polyline points={line.join(' ')} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
        {points.map((point,i)=><circle key={days[i].date} cx={x(point.offset)} cy={point.y} r="3">
          <title>{days[i].date} · {format(values[i])}</title></circle>)}
      </svg>
      <div className="trend-dates"><span>{start}</span><span>{end}</span></div>
      <p className="muted">按 {tz} 自然日统计。输入已包含缓存读取，总 Token 为输入加输出。实际扣费仅含已结算请求。</p>
      <details className="trend-details"><summary>查看按日明细</summary><table aria-label="筛选结果按日明细"><thead><tr>
        <th scope="col">有请求的日期</th><th scope="col">{recordMetrics[metric]}</th></tr></thead><tbody>
        {days.map((day,i)=><tr key={day.date}><th scope="row">{day.date}</th><td>{format(values[i])}</td></tr>)}
      </tbody></table></details>
    </> : <p className="muted">{data?'没有符合条件的趋势数据。':'等待请求明细…'}</p>}
  </section>;
}

export function Usage({tz:siteZone}:{tz:string}) {
  const [tz,setZone] = useState(siteZone);
  const [deviceZone,setDeviceZone] = useState('');
  const [filter,setFilter] = useState(emptyUsageFilter);
  const [requestInput,setRequestInput] = useState('');
  const [cursors,setCursors] = useState<string[]>([]);
  const [copyNotice,setCopyNotice] = useState('');
  const query = new URLSearchParams({trend:'1',tz});
  if (filter.key_id) query.set('key_id',filter.key_id);
  if (filter.request_id) query.set('request_id',filter.request_id);
  if (filter.status) query.set('status',filter.status);
  if (filter.model) query.set('model',filter.model);
  if (filter.from) query.set('fromDay',filter.from);
  if (filter.to) query.set('throughDay',filter.to);
  if (cursors.length) query.set('cursor',cursors.at(-1)!);
  const keys = useData<{items:KeyRow[]}>('/api/keys');
  const models = useData<{models:string[]}>('/api/usage/models');
  const records = useData<UsagePage>('/api/usage?'+query,5000);
  const openedBill = useRef('');
  useEffect(() => {
    const initial = new URLSearchParams(location.search);
    setRequestInput(initial.get('request_id') || '');
    setDeviceZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const linkedZone=initial.get('tz');
    if (linkedZone && !/^[+-]/.test(linkedZone)) {
      try { new Intl.DateTimeFormat('en',{timeZone:linkedZone}); setZone(linkedZone); }
      catch { /* Keep the configured time zone for an invalid link. */ }
    }
    setFilter({key_id:initial.get('key_id')||'',request_id:initial.get('request_id')||'',status:initial.get('status')||'',
      model:initial.get('model')||'',from:initial.get('fromDay')||'',to:initial.get('throughDay')||''});
  },[]);
  useEffect(()=>{
    const id=filter.request_id;
    if (!id || openedBill.current===id || location.hash!=='#bill-'+id) return;
    const summary=document.getElementById('bill-'+id)?.querySelector('summary');
    if (summary && records.data?.items.some(row=>row.id===id)) { summary.focus(); summary.scrollIntoView({block:'start'}); openedBill.current=id; }
  },[filter.request_id,records.data]);
  function update(name:keyof typeof filter,value:string) {
    setFilter(f => ({...f,[name]:value}));setCursors([]);
  }
  return <><Heading title="使用记录" description="按密钥和日期核对单次请求的预占、费用及 Token。" />
    <form className="request-search filters" onSubmit={e=>{
      e.preventDefault();
      setFilter({...emptyUsageFilter,request_id:requestInput.trim()});
      setCursors([]); setCopyNotice('');
    }}>
      <label>按 OpenToken 请求 ID 查询<input type="search" value={requestInput} required
        placeholder="粘贴响应中的请求 ID" pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
        title="请输入完整的 OpenToken 请求 ID（UUID）" onChange={e=>setRequestInput(e.target.value.trim())} /></label>
      <button className="primary">查询请求</button>
    </form>
    <div className="filters">
      <label>密钥<select value={filter.key_id} onChange={e => update('key_id',e.target.value)}><option value="">全部密钥</option>
        {keys.data?.items.map(k => <option key={k.id} value={k.id}>{k.name} · {k.prefix}…</option>)}</select></label>
      <label>模型<select value={filter.model} onChange={e=>update('model',e.target.value)}><option value="">全部模型</option>
        {[...new Set([...(models.data?.models??[]),filter.model].filter(Boolean))].map(model=><option key={model}>{model}</option>)}</select></label>
      <label>状态<select value={filter.status} onChange={e => update('status',e.target.value)}><option value="">全部状态</option>
        {['reserved','dispatched','review','settled','released'].map(s => <option key={s} value={s}>{s==='reserved'?'已预占':s==='dispatched'?'已发送':statusLabel(s)}</option>)}</select></label>
      <label>统计时区<select value={tz} onChange={e=>{setZone(e.target.value);setCursors([]);}}>
        {[...new Set([siteZone,deviceZone,tz,'UTC','Asia/Shanghai'].filter(Boolean))].map(zone=><option key={zone}>{zone}</option>)}</select></label>
      <label>开始日期（{tz}）<input type="date" value={filter.from} max={filter.to||undefined} onChange={e => update('from',e.target.value)} /></label>
      <label>结束日期<input type="date" value={filter.to} min={filter.from||undefined} onChange={e => update('to',e.target.value)} /></label>
      <button onClick={()=>{records.refresh();models.refresh();keys.refresh();}}>刷新</button>
      <button onClick={() => {setFilter(emptyUsageFilter);setZone(siteZone);setRequestInput('');setCopyNotice('');setCursors([]);}}>清空筛选</button>
    </div>
    <ErrorNote error={records.error || keys.error || models.error} />
    <RecordTrend data={records.data?.days} from={filter.from} to={filter.to} tz={tz}/>
    {records.data ? <section className="panel"><h2>请求明细</h2>
      {filter.request_id && <p className="muted">当前查询 <code>{filter.request_id}</code></p>}
      {records.data.items.length ? records.data.items.map(row => <details key={row.id} id={'bill-'+row.id} open={filter.request_id ? true : undefined} className="request-row">
        <summary><span>{new Date(row.createdAt).toLocaleString('zh-CN',{timeZone:tz})}</span><code>{row.model} · {row.prefix}…</code>
          <span className="badge" data-status={row.status}>{statusLabel(row.status)}</span>
          <strong data-testid="request-fee">{row.status==='released'?'无扣费':row.status==='settled'?money(row.chargedMicros):
            row.status==='review'?'待确认':'结算中'}</strong>
        </summary>
        <p>请求编号 <code>{row.id}</code></p>
        {row.upstreamRequestId && <p>上游请求编号 <code>{row.upstreamRequestId}</code></p>}
        <button onClick={async () => {
          try {await navigator.clipboard.writeText(row.id);setCopyNotice('已复制请求编号。');}
          catch {setCopyNotice('复制失败，可选中编号后手动复制。');}
        }}>复制请求编号</button>
        <dl className="metrics settlement">
          <div><dt>请求预占</dt><dd>{money(row.reservedMicros)}</dd></div>
          <div><dt>实际扣费</dt><dd>{row.status==='released' ? money('0') : money(row.chargedMicros)}</dd></div>
          <div><dt>释放预占</dt><dd>{money(row.releasedMicros)}</dd></div>
        </dl>
        {row.status==='settled' && <><p>标准费用 {money(row.standardMicros)} · 输入 {row.inputTokens} · 缓存读取 {row.cachedTokens} · 输出 {row.outputTokens}</p>
          {row.ledgerDeltaMicros!==null && <p>账本已入账，扣除 {money(String(-BigInt(row.ledgerDeltaMicros)))}</p>}</>}
        {row.status==='review' && <p className="review-note">费用待核对。预占额度暂时保留，核对完成后会显示最终扣费和释放金额。</p>}
        {(row.status==='reserved' || row.status==='dispatched') && <p className="muted">请求处理中，结算后会显示实际扣费和释放金额。</p>}
        {row.status==='released' && <p>本次请求已结束，预占额度已全部释放。</p>}
        <p>网关响应时间 {row.durationMs==null?'未记录':row.durationMs+' ms'}</p>
        {row.executionOutcome&&<p>网关结果 {row.executionOutcome==='success'?'成功':'失败'}</p>}
        <p className="muted">最近更新 {new Date(row.updatedAt).toLocaleString('zh-CN',{timeZone:tz})}</p>
      </details>) : <p>{filter.request_id ? '没有找到这笔请求。请核对当前账号和响应中的 OpenToken 请求 ID。' :
        <>没有符合条件的请求。可清空筛选，或按<a href="/keys#connection-guide">接入示例</a>发起首次调用。</>}</p>}
      <p role="status">{copyNotice}</p>
      <div className="actions"><button disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0,-1))}>上一页</button>
        <button disabled={!records.data.nextCursor} onClick={() => setCursors([...cursors,records.data!.nextCursor!])}>下一页</button></div>
    </section> : <Placeholder error={records.error} />}
  </>;
}

type CheckoutKind = 'credit'|'subscription';
type TestOrder = {
  id:string;kind:CheckoutKind;amountCents:number;state:string;subscriptionStatus:string|null;periodEnd:string|null;createdAt:string;
  refundedCents:number;refundPending:boolean;
};
type TestInvoice = {id:string;amountCents:number;reason:string;periodStart:string;periodEnd:string};
const centsLabel=(cents:number)=>money(String(BigInt(cents)*10000n));
const paymentStatus:Record<string,string> = {
  open:'待支付',paid:'已确认',expired:'已过期',active:'生效中',trialing:'试用中',
  past_due:'续费异常',unpaid:'未支付',incomplete:'待激活',incomplete_expired:'未激活',
  canceled:'已取消',paused:'已暂停',
};

function TestBilling({refreshWallet,tz}:{refreshWallet:()=>void;tz:string}) {
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState('');
  const [returned,setReturned] = useState<string|null>(null);
  const nonces = useRef<Partial<Record<string,string>>>({});
  useEffect(() => { setReturned(new URLSearchParams(location.search).get('checkout')); },[]);
  const {data,error,refresh} = useData<{enabled:boolean;orders:TestOrder[];canManage:boolean;invoices:TestInvoice[];
    rechargeOptions:number[];limits:{rpm:number;activeKeys:number}}>(
    '/api/billing',returned==='success' ? 8000 : 0);

  function checkoutNonce(kind:string) {
    let nonce = nonces.current[kind] ?? crypto.randomUUID();
    try {
      const key = 'opentoken:stripe-test:'+kind;
      const saved = sessionStorage.getItem(key);
      if (saved && /^[a-f0-9-]{36}$/.test(saved)) nonce = saved;
      sessionStorage.setItem(key,nonce);
    } catch { /* The request can still be retried in this page. */ }
    nonces.current[kind] = nonce;
    return nonce;
  }

  async function open(kind:CheckoutKind|'portal',amountCents?:number) {
    if (busy) return;
    setBusy(true); setFeedback('');
    const choice=amountCents===undefined || amountCents===500 ? kind : 'credit:'+amountCents;
    try {
      const result = kind==='portal' ? await api<{url:string}>('/api/billing/portal',{method:'POST'}) :
        await api<{url:string}>('/api/billing/checkout',{method:'POST',
          body:JSON.stringify({kind,nonce:checkoutNonce(choice),amountCents}),signal:AbortSignal.timeout(22000)});
      location.assign(result.url);
    } catch (error) {
      if (kind!=='portal' && error instanceof ApiError && error.status===409) {
        delete nonces.current[choice];
        try { sessionStorage.removeItem('opentoken:stripe-test:'+choice); } catch {}
      }
      setFeedback(error instanceof ApiError ? error.message : '连接 Stripe 超时。可重试同一结账请求。');
      setBusy(false);
    }
  }

  if (!data?.enabled) return null;
  return <section className="panel" aria-labelledby="test-billing-title">
    <h2 id="test-billing-title">Stripe 测试支付</h2>
    <div className="actions">
      {data.rechargeOptions.map(cents=><button key={cents} disabled={busy} onClick={()=>void open('credit',cents)}>
        测试充值 {centsLabel(cents)}
      </button>)}
      <button disabled={busy} onClick={()=>void open('subscription')}>测试 Pro · $10/月</button>
      {data.canManage && <button disabled={busy} onClick={()=>void open('portal')}>管理测试订阅</button>}
      <button onClick={()=>{refresh();refreshWallet();}}>刷新订单和余额</button>
    </div>
    <p>当前套餐：{data.limits.rpm===60?'Pro':'基础版'}，每分钟 {data.limits.rpm} 次调用，可用密钥 {data.limits.activeKeys} 把。</p>
    {returned==='success' && <p role="status">已从 Stripe 返回。到账以订单和钱包流水为准。</p>}
    {returned==='cancel' && <p role="status">结账尚未完成。可重开同一笔结账继续。</p>}
    <ErrorNote error={feedback || error} />
    {data.orders.length ? <div className="table-wrap"><table>
      <thead><tr><th>订单</th><th>金额</th><th>支付状态</th><th>订阅状态</th></tr></thead>
      <tbody>{data.orders.map(order=><tr key={order.id}>
        <td>{order.kind==='credit'?'测试充值':'测试订阅'}<br/><small>{new Date(order.createdAt).toLocaleString('zh-CN',{timeZone:tz})}</small></td>
        <td>{money(String(BigInt(order.amountCents)*10000n))}</td>
        <td>{paymentStatus[order.state] ?? '待确认'}
          {order.refundedCents>0 && <><br/><small>已退款 {centsLabel(order.refundedCents)}</small></>}
          {order.refundPending && <><br/><small>退款处理中</small></>}
        </td>
        <td>{order.subscriptionStatus ? paymentStatus[order.subscriptionStatus] ?? '待确认' : '—'}
          {order.periodEnd && <><br/><small>账期截止 {new Date(order.periodEnd).toLocaleDateString('zh-CN',{timeZone:tz})}</small></>}</td>
      </tr>)}</tbody>
    </table></div> : <p className="muted">还没有测试订单。</p>}
    {data.invoices.length>0 && <div className="table-wrap"><table>
      <thead><tr><th>订阅账单</th><th>金额</th><th>已付账期</th></tr></thead>
      <tbody>{data.invoices.map(invoice=><tr key={invoice.id}>
        <td>{invoice.reason==='subscription_cycle'?'续费':'开通'}</td>
        <td>{centsLabel(invoice.amountCents)}</td>
        <td>{new Date(invoice.periodStart).toLocaleDateString('zh-CN',{timeZone:tz})} 至 {new Date(invoice.periodEnd).toLocaleDateString('zh-CN',{timeZone:tz})}</td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}

export function Redeem({tz}:{tz:string}) {
  const wallet = useData<CreditReceipt['wallet']>('/api/dashboard');
  const field = useRef<HTMLInputElement>(null);
  const [code,setCode] = useState('');
  const [receipt,setReceipt] = useState<CreditReceipt>();
  const [feedback,setFeedback] = useState('');
  const [busy,setBusy] = useState(false);
  const [kind,setKind] = useState('');
  const [cursors,setCursors] = useState<string[]>([]);
  const query = new URLSearchParams();
  if (kind) query.set('kind',kind);
  if (cursors.length) query.set('cursor',cursors.at(-1)!);
  const history = useData<WalletPage>('/api/wallet/entries?'+query);
  const balances = wallet.data;

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !code.trim()) return;
    setBusy(true); setFeedback(''); setReceipt(undefined);
    try {
      const result = await api<CreditReceipt>('/api/redeem',{
        method:'POST',body:JSON.stringify({code}),signal:AbortSignal.timeout(15000),
      });
      setReceipt(result); setCode(''); setKind(''); setCursors([]);
      wallet.replaceAndRefresh({...result.wallet,operations:wallet.data?.operations}); history.refresh();
    } catch (error) {
      setFeedback(error instanceof ApiError && error.status<500 ? error.message :
        '提交结果暂未确认。可以用同一码重试，已到账的额度只会记一次。');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { if (feedback) field.current?.focus(); },[feedback]);

  return <><Heading title="兑换与流水" description="兑换试点额度，核对到账和已结算扣费。" />
    <section className="panel" aria-labelledby="redeem-balance"><h2 id="redeem-balance">余额</h2>
      {wallet.data&&<BalanceNotice wallet={wallet.data}/> }
      {balances ? <dl className="metrics">
        <div><dt>可用余额</dt><dd>{money(balances.availableMicros)}</dd></div>
        <div><dt>账面余额</dt><dd>{money(balances.balanceMicros)}</dd></div>
        <div><dt>预占金额</dt><dd>{money(balances.heldMicros)}</dd></div>
        {balances.refundHeldMicros && balances.refundHeldMicros!=='0' && <div><dt>退款冻结</dt><dd>{money(balances.refundHeldMicros)}</dd></div>}
      </dl> : <p className="muted">{wallet.error ? '暂时无法读取余额。' : '正在读取余额…'}</p>}
      <ErrorNote error={wallet.error} />
      {wallet.error && <button onClick={wallet.refresh}>刷新余额</button>}
    </section>
    <TestBilling tz={tz} refreshWallet={()=>{wallet.refresh();history.refresh();}} />
    <section className="panel" aria-labelledby="redeem-title"><h2 id="redeem-title">兑换额度</h2>
      <form onSubmit={submit} action="/api/redeem" method="post" aria-busy={busy}>
        <div className="filters">
          <label>兑换码<input ref={field} name="code" type="password" value={code}
            autoComplete="off" autoCapitalize="none" spellCheck={false} required readOnly={busy} maxLength={128}
            aria-invalid={feedback ? true : undefined} aria-describedby={feedback ? 'redeem-feedback' : undefined}
            onChange={e=>{setCode(e.target.value);setFeedback('');}} /></label>
          <button className="primary" disabled={busy || !code.trim()}>{busy ? '正在兑换…' : '兑换'}</button>
        </div>
      </form>
      {feedback && <p className="error" id="redeem-feedback" role="alert">{feedback}</p>}
      <div role="status">{receipt && <>
        <p><strong>{receipt.replayed ? '该额度已到账' : '兑换成功'} · {money(receipt.receipt.amountMicros)}</strong></p>
        <p>收据编号 <code>{receipt.receipt.id}</code></p>
        <p className="muted">到账时间 {new Date(receipt.receipt.createdAt).toLocaleString('zh-CN',{timeZone:tz})}</p>
      </>}</div>
    </section>
    <section className="panel" aria-labelledby="wallet-history"><h2 id="wallet-history">钱包流水</h2>
      <div className="filters"><label>流水类型<select value={kind} onChange={e=>{setKind(e.target.value);setCursors([]);}}>
        <option value="">全部流水</option>{Object.entries(ledgerKind).map(([value,label])=>
          <option key={value} value={value}>{label}</option>)}
      </select></label><button onClick={()=>{history.refresh();wallet.refresh();}}>刷新余额与流水</button></div>
      <ErrorNote error={history.error} />
      {history.data ? history.data.items.length ? <>
        <div className="table-wrap"><table className="phone-records" aria-label="钱包流水"><thead><tr><th scope="col">时间</th><th scope="col">类型</th><th scope="col">金额</th><th scope="col">编号</th></tr></thead>
          <tbody>{history.data.items.map(item=><tr key={item.id}>
            <td data-label="时间">{new Date(item.createdAt).toLocaleString('zh-CN',{timeZone:tz})}</td>
            <td data-label="类型">{ledgerKind[item.kind]}</td>
            <td data-label="金额">{BigInt(item.deltaMicros)>0n ? '+'+money(item.deltaMicros) : '−'+money(String(-BigInt(item.deltaMicros)))}</td>
            <td data-label="编号" className="record-wide">{item.requestId ? <a href={'/usage?request_id='+item.requestId}><code>{item.requestId}</code></a> : <code>{item.id}</code>}</td>
          </tr>)}</tbody></table></div>
        <div className="actions"><button disabled={!cursors.length} onClick={()=>setCursors(cursors.slice(0,-1))}>上一页</button>
          <button disabled={!history.data.nextCursor} onClick={()=>setCursors([...cursors,history.data!.nextCursor!])}>下一页</button></div>
      </> : <p>{kind ? '没有符合筛选条件的流水。' : '还没有钱包流水。兑换额度或完成模型调用后会在这里显示。'}</p>
      : <p className="muted">{history.error ? '暂时无法读取流水。' : '正在读取流水…'}</p>}
    </section>
  </>;
}
