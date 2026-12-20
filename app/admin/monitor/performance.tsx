'use client';

import {useState,type FormEvent} from 'react';
import type {AlertPage,BillingAlert,MonitorPage,MonitorTotals} from '@/lib/admin-monitor';
import {api,money,useData} from '../../console';
import {Drawer} from '../drawer';
import {ActionFeedback} from '../list-controls';

const path='/api/admin/monitor';
const alertsPath=path+'/billing-alerts';
const errorRate=(value:MonitorTotals)=>{
  const n=value.errors+value.successes;
  return n?(value.errors*100/n).toFixed(2)+'%':'—';
};
const milliseconds=(value:number|null)=>value===null?'—':value+' ms';

export function Performance({value,error}:{value?:MonitorPage;error:string}){
  return <section className="panel" aria-labelledby="performance-title">
    <h2 id="performance-title">全站请求性能</h2>
    <p className="muted">按请求创建时间统计网关受理的请求，包含环境路由和模拟调用。错误率为网关错误数除以已知结果数。预占前拒绝、在途和结果未知的请求不计入错误率分母。</p>
    {error&&<ActionFeedback busy={false} error={error}/>}
    {!value&&!error&&<p role="status">正在读取性能指标…</p>}
    {value&&<>
      <p>{value.fromDay} 至 {value.throughDay}（{value.timeZone}）</p>
      <dl className="metrics">
        <div><dt>受理请求</dt><dd>{value.totals.requests}</dd></div>
        <div><dt>错误率</dt><dd>{errorRate(value.totals)}<small> {value.totals.errors} / {value.totals.errors+value.totals.successes}</small></dd></div>
        <div><dt>平均响应时间</dt><dd>{milliseconds(value.totals.averageMs)}</dd></div>
        <div><dt>P95 响应时间</dt><dd>{milliseconds(value.totals.p95Ms)}</dd></div>
        <div><dt>耗时样本</dt><dd>{value.totals.timed}</dd></div>
        <div><dt>结果未知或在途</dt><dd>{value.totals.unknown}</dd></div>
        <div><dt>待核对请求</dt><dd>{value.totals.review}</dd></div>
        <div><dt>实际扣费</dt><dd>{money(value.totals.chargedMicros)}</dd></div>
      </dl>
      <details>
        <summary>查看全站按日明细</summary>
        <div className="table-wrap"><table className="phone-records" aria-label="全站请求按日明细">
          <thead><tr>{['日期','受理','错误','错误率','未知或在途','平均响应','P95','样本','待核对','实扣'].map(label=><th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{value.series.map(row=><tr key={row.date}>
            <th scope="row">{row.date}</th><td data-label="受理">{row.requests}</td>
            <td data-label="错误">{row.errors}</td><td data-label="错误率">{errorRate(row)}</td>
            <td data-label="未知或在途">{row.unknown}</td><td data-label="平均响应">{milliseconds(row.averageMs)}</td>
            <td data-label="P95">{milliseconds(row.p95Ms)}</td><td data-label="样本">{row.timed}</td>
            <td data-label="待核对">{row.review}</td><td data-label="实扣">{money(row.chargedMicros)}</td>
          </tr>)}</tbody>
        </table></div>
      </details>
      <p className="muted">响应时间按有耗时的已知结果计算。流式调用包含生成过程，账务核对结果与调用执行结果分别统计。</p>
    </>}
  </section>;
}

const alertLabels:Record<string,string>={
  wallet_balance:'钱包余额不一致',wallet_hold:'钱包预占不一致',key_hold:'密钥预占不一致',
  key_spent:'密钥累计扣费不一致',request_ledger:'请求扣费流水不一致',
  reservation_inconsistent:'预占状态异常',review_stale:'待核对超时',
};
const when=(iso:string|null,tz:string)=>iso?new Intl.DateTimeFormat('zh-CN',{
  timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
}).format(new Date(iso)):'—';
const amount=(value:string|null,kind:string)=>{
  if(value===null)return '—';
  if(kind==='review_stale')return value+' 秒';
  const micros=BigInt(value);
  return micros<0n?'−'+money((-micros).toString()):money(value);
};
const resolutionLabels:Record<string,string>={settle:'核对结算',release:'核对释放',expire:'过期释放'};

export function BillingAlerts({timeZone}:{timeZone:string}){
  const [state,setState]=useState<'open'|'resolved'>('open');
  const [search,setSearch]=useState('');
  const [entity,setEntity]=useState('');
  const [selected,setSelected]=useState<BillingAlert|null>(null);
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [message,setMessage]=useState('');
  const list=useData<AlertPage>(alertsPath+'?'+new URLSearchParams({state,...(entity?{entity}:{})}));

  function filter(event:FormEvent){
    event.preventDefault();
    const id=search.trim();
    if(id&&!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)){setError('请输入完整 UUID。');return;}
    setError('');setEntity(id);
    if(entity===id)list.refresh();
  }
  async function scan(){
    if(busy)return;
    setBusy(true);setError('');setMessage('');
    try{
      const result=await api<{openAlerts:number;requestId:string}>(alertsPath+'/scan',{method:'POST'});
      setMessage('扫描完成，未解决告警 '+result.openAlerts+' 条。操作编号 '+result.requestId);
      setConfirm(false);list.refresh();
    }catch(e){setError(e instanceof Error?e.message:'无法确认扫描结果，请刷新告警。');}
    finally{setBusy(false);}
  }
  return <section className="panel" aria-labelledby="billing-alerts-title">
    <h2 id="billing-alerts-title">账务告警</h2>
    <p>未解决告警 {list.data?.openCount??'—'} 条 · 上次人工扫描 {when(list.data?.lastScanAt??null,timeZone)}</p>
    <form className="filters" onSubmit={filter}>
      <label>告警状态<select value={state} onChange={e=>setState(e.target.value==='resolved'?'resolved':'open')}>
        <option value="open">未解决</option><option value="resolved">已恢复</option>
      </select></label>
      <label>对象 UUID<input value={search} onChange={e=>setSearch(e.target.value)} maxLength={36}/></label>
      <button type="submit">查询告警</button>
      <button type="button" disabled={busy} onClick={()=>{setError('');setConfirm(true);}}>扫描账务</button>
    </form>
    {!confirm&&<ActionFeedback busy={busy} error={error||list.error} message={message}/>}
    {list.data&&(list.data.items.length?<div className="table-wrap"><table className="phone-records" aria-label="账务告警记录">
      <thead><tr>{['类型','对象','最近发现','恢复时间','操作'].map(text=><th scope="col" key={text}>{text}</th>)}</tr></thead>
      <tbody>{list.data.items.map(item=><tr key={item.kind+item.entityId}>
        <th scope="row">{alertLabels[item.kind]??item.kind}</th>
        <td data-label="对象" style={{overflowWrap:'anywhere'}}>{item.entityId}</td>
        <td data-label="最近发现">{when(item.lastSeenAt,timeZone)}</td>
        <td data-label="恢复时间">{when(item.resolvedAt,timeZone)}</td>
        <td data-label="操作"><button type="button" onClick={()=>setSelected(item)}>查看告警</button></td>
      </tr>)}</tbody>
    </table></div>:<p>当前筛选没有告警。</p>)}
    {list.data&&!list.data.lastScanAt&&<p className="muted">暂无人工扫描记录。</p>}
    <p className="muted">最多显示最近 50 条，可按对象 UUID 精确查询。</p>
    {confirm&&<Drawer title="确认扫描账务" busy={busy} onClose={()=>{setError('');setConfirm(false);}}>
      <div className="panel">
        <p>按当前余额、预占、流水和待核对请求检查差异。扫描只更新告警记录。</p>
        <button type="button" className="primary" disabled={busy} onClick={()=>void scan()}>确认扫描</button>
        <ActionFeedback busy={busy} error={error}/>
      </div>
    </Drawer>}
    {selected&&<Drawer title="账务告警详情" onClose={()=>setSelected(null)}>
      <div className="panel" style={{overflowWrap:'anywhere'}}>
        <h2>{alertLabels[selected.kind]??selected.kind}</h2>
        <dl>
          <dt>对象 UUID</dt><dd>{selected.entityId}</dd>
          <dt>预期值</dt><dd>{amount(selected.expected,selected.kind)}</dd>
          <dt>观测值</dt><dd>{amount(selected.actual,selected.kind)}</dd>
          <dt>首次发现</dt><dd>{when(selected.openedAt,timeZone)}</dd>
          <dt>最近发现</dt><dd>{when(selected.lastSeenAt,timeZone)}</dd>
          <dt>恢复时间</dt><dd>{when(selected.resolvedAt,timeZone)}</dd>
        </dl>
        {selected.request&&<><h3>关联请求</h3><dl>
          <dt>请求 ID</dt><dd>{selected.request.id}</dd>
          <dt>账单状态</dt><dd>{({reserved:'已预占',dispatched:'已派发',review:'待核对',settled:'已结算',released:'已释放'} as Record<string,string>)[selected.request.status]??selected.request.status}</dd>
          <dt>记录扣费</dt><dd>{selected.request.chargedMicros===null?'—':money(selected.request.chargedMicros)}</dd>
          <dt>钱包流水</dt><dd>{amount(selected.request.ledgerDeltaMicros,'request_ledger')}</dd>
          <dt>账务核对</dt><dd>{selected.request.resolution?(resolutionLabels[selected.request.resolution]??selected.request.resolution)+' · '+when(selected.request.resolvedAt,timeZone):'暂无核对操作'}</dd>
        </dl></>}
      </div>
    </Drawer>}
  </section>;
}
