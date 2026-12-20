'use client';

import { useEffect, useMemo, useState } from 'react';
import { api, ApiError, money, useData } from '../../console';
import { Drawer } from '../drawer';
import type {MonitorPage} from '@/lib/admin-monitor';
import {BillingAlerts,Performance} from './performance';
import { ActionFeedback } from '../list-controls';

const endpoint = '/api/admin/channels';
const refreshMs = 15000;
const probeLabels: Record<string, string> = { pending: '测试中', passed: '通过', auth_failed: '鉴权失败',
  model_unavailable: '模型不可用', timeout: '超时', upstream_unavailable: '上游不可用', unverified: '结果待确认' };
const statusLabels: Record<string, string> = { ...probeLabels, passed_all: '通过', disabled: '已停用', enabled: '已启用' };

type HealthDay = { date: string; probesPassed: number; probesFailed: number; requests: number; settled: number;
  released: number; review: number; chargedMicros: string; averageMs: number | null };
type HealthItem = { id: string; name: string; enabled: boolean; autoDisabledAt: string|null; versionId: string | null;
  probes: { total: number; passed: number; failed: number; successRate: number | null; averageMs: number | null;
    lastStatus: string | null; lastAt: string | null; lastElapsedMs: number | null };
  traffic: { requests: number; settled: number; released: number; review: number; chargedMicros: string;
    averageMs: number | null; timedRequests: number } };
type Health = { days: 7 | 15 | 30; timeZone: string; asOf: string; fromDay: string; throughDay: string;
  canPatrol: boolean; series: HealthDay[]; items: HealthItem[] };
type PatrolItem = { id: string; name: string; ok: boolean; status: string; message: string; versionId: string | null };
type Patrol = { scope: 'all' | 'enabled'; items: PatrolItem[];
  summary: { total: number; succeeded: number; failed: number } };

const chartMetrics = ['requests', 'probesPassed', 'probesFailed', 'chargedMicros', 'averageMs'] as const;
type ChartMetric = typeof chartMetrics[number];
const metricLabels: Record<ChartMetric, string> = { requests: '请求数', probesPassed: '测试通过数',
  probesFailed: '测试失败数', chargedMicros: '实际扣费', averageMs: '平均响应时间' };

const dayValue = (day: HealthDay, metric: ChartMetric): number => {
  if (metric === 'chargedMicros') return Number(day.chargedMicros) / 1_000_000;
  if (metric === 'averageMs') return day.averageMs ?? 0;
  return day[metric];
};
const formatDay = (day: HealthDay, metric: ChartMetric) => {
  if (metric === 'chargedMicros') return money(day.chargedMicros);
  if (metric === 'averageMs') return day.averageMs === null ? '无耗时样本' : Math.round(day.averageMs) + ' ms';
  return day[metric].toLocaleString('zh-CN');
};
const timeLabel = (iso: string | null) => iso ? new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '—';

export function MonitorManager({ timeZone }: { timeZone: string }) {
  const [days, setDays] = useState<'7' | '15' | '30'>('7');
  const [metric, setMetric] = useState<ChartMetric>('requests');
  const [auto, setAuto] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [base, setBase] = useState<{ asOf: string; url: string; at: number } | null>(null);
  const url = endpoint + '/health?days=' + days + '&tz=' + encodeURIComponent(timeZone);
  const health = useData<Health>(url, auto ? refreshMs : 0);
  const performance=useData<MonitorPage>('/api/admin/monitor?days='+days+'&tz='+encodeURIComponent(timeZone),auto?refreshMs:0);
  const data = health.data;

  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [auto]);
  useEffect(() => {
    if (data) setBase({ asOf: data.asOf, url, at: Date.now() });
  }, [data?.asOf, url]); // eslint-disable-line react-hooks/exhaustive-deps
  const remaining = useMemo(() => {
    if (!auto || !base || base.url !== url) return 0;
    return Math.max(0, Math.ceil((base.at + refreshMs - now) / 1000));
  }, [auto, base, now, url]);

  const [patrolScope, setPatrolScope] = useState<'enabled' | 'all'>('enabled');
  const [patrolAsk, setPatrolAsk] = useState(false);
  const [patrolling, setPatrolling] = useState(false);
  const [patrol, setPatrol] = useState<Patrol | null>(null);
  const [patrolNotice, setPatrolNotice] = useState('');
  const [patrolError, setPatrolError] = useState('');

  async function runPatrol() {
    setPatrolling(true); setPatrolNotice(''); setPatrolError('');
    try {
      const result = await api<Patrol>(endpoint + '/patrol', { method: 'POST',
        body: JSON.stringify({ scope: patrolScope }), signal: AbortSignal.timeout(600000) });
      setPatrol(result);
      setPatrolNotice('巡检完成：通过 ' + result.summary.succeeded + ' 个，未通过 ' + result.summary.failed + ' 个。');
      setPatrolAsk(false);
    } catch (error) {
      setPatrolError(error instanceof ApiError ? error.message : '巡检结果暂未确认，请刷新核对上次测试记录。');
    } finally { setPatrolling(false); health.refresh(); }
  }

  const summary = useMemo(() => {
    const rows = data?.items ?? [];
    return {
      probesPassed: rows.reduce((n, item) => n + item.probes.passed, 0),
      probesFailed: rows.reduce((n, item) => n + item.probes.failed, 0),
      requests: rows.reduce((n, item) => n + item.traffic.requests, 0),
      settled: rows.reduce((n, item) => n + item.traffic.settled, 0),
      released: rows.reduce((n, item) => n + item.traffic.released, 0),
      review: rows.reduce((n, item) => n + item.traffic.review, 0),
      charged: rows.reduce((n, item) => n + BigInt(item.traffic.chargedMicros || '0'), 0n).toString(),
    };
  }, [data]);

  const series = data?.series ?? [];
  const values = series.map(day => dayValue(day, metric));
  const peak = Math.max(0, ...values);
  const hasValue = values.some(value => value > 0);
  const totalText = (() => {
    if (metric === 'chargedMicros') return money(series.reduce((n, day) => n + BigInt(day.chargedMicros || '0'), 0n).toString());
    if (metric === 'averageMs') {
      const sampled = series.filter(day => day.averageMs !== null);
      return sampled.length ? Math.round(sampled.reduce((n, day) => n + (day.averageMs ?? 0), 0) / sampled.length) + ' ms（按有样本天数平均）' : '无耗时样本';
    }
    return values.reduce((n, value) => n + value, 0).toLocaleString('zh-CN');
  })();

  return <>
    <section className="panel" aria-labelledby="monitor-title">
      <h1 id="monitor-title">渠道状态</h1>
      <div className="filters">
        <label>时间范围<select value={days} onChange={e => setDays(e.target.value === '30' ? '30' : e.target.value === '15' ? '15' : '7')}>
          <option value="7">最近 7 天</option><option value="15">最近 15 天</option><option value="30">最近 30 天</option>
        </select></label>
        <label>图表指标<select value={metric} onChange={e => setMetric(e.target.value as ChartMetric)}>
          {chartMetrics.map(key => <option key={key} value={key}>{metricLabels[key]}</option>)}
        </select></label>
        <button type="button" onClick={()=>{health.refresh();performance.refresh();}}>刷新</button>
        <button type="button" aria-pressed={auto} onClick={() => setAuto(!auto)}>{auto ? '暂停自动刷新' : '开启自动刷新'}</button>
        {data?.canPatrol && <button type="button" className="push primary" onClick={() => { setPatrolAsk(true); setPatrolError(''); setPatrolNotice(''); }}>
          全站巡检</button>}
      </div>
      <p className="muted" role="status" aria-live="off">
        {data ? `统计区间 ${data.fromDay} 至 ${data.throughDay}（${data.timeZone}） · 数据时间 ${timeLabel(data.asOf)} · ` : '正在读取渠道状态…'}
        {auto ? (auto && remaining > 0 ? `自动刷新倒计时 ${remaining} 秒` : '自动刷新已启用') : '自动刷新已暂停，点击「刷新」立即更新。'}
      </p>
      {health.error && <p className="error" role="alert">{health.error}</p>}
      {data && <>
        <dl className="metrics">
          <div><dt>连接测试通过</dt><dd>{summary.probesPassed}</dd></div>
          <div><dt>连接测试未通过</dt><dd>{summary.probesFailed}</dd></div>
          <div><dt>请求数</dt><dd>{summary.requests.toLocaleString('zh-CN')}</dd></div>
          <div><dt>已结算 / 释放 / 待核对</dt><dd>{summary.settled} / {summary.released} / {summary.review}</dd></div>
          <div><dt>实际扣费</dt><dd>{money(summary.charged)}</dd></div>
          <div><dt>渠道数（启用）</dt><dd>{data.items.length}（{data.items.filter(item => item.enabled).length}）</dd></div>
        </dl>
      </>}
    </section>

    <Performance value={performance.data} error={performance.error}/>
    {performance.data?.canSeeAlerts&&<BillingAlerts timeZone={timeZone}/>}

    <section className="panel" aria-labelledby="monitor-trend-title">
      <h2 id="monitor-trend-title">按日趋势 · {metricLabels[metric]}</h2>
      <p className="muted">按请求创建时间与测试开始时间归入 {data?.timeZone ?? timeZone} 的日期。连接测试统计该渠道所有版本的探针（含独立测试与批量测试）；流量只统计已记录渠道版本的请求，进行中的请求会在结算或释放后计入。</p>
      {data ? <>
        {hasValue ? <>
          <p className="muted trend-summary">区间合计 {totalText}</p>
          <div className="trend-chart" aria-hidden="true">{series.map((day, index) =>
            <div key={day.date} title={day.date + ' · ' + metricLabels[metric] + ' ' + formatDay(day, metric)}
              style={{ height: (peak > 0 ? values[index] / peak * 100 : 0) + '%' }} />)}</div>
          <div className="trend-dates" aria-hidden="true"><span>{series[0]?.date}</span><span>{series[series.length - 1]?.date}</span></div>
        </> : <p className="muted trend-summary">这段时间没有{metricLabels[metric]}记录。</p>}
        <details className="trend-details">
          <summary>查看按日明细</summary>
          <div className="table-wrap"><table className="phone-records" aria-label="渠道按日明细">
            <thead><tr>{['日期', '测试通过', '测试失败', '请求数', '已结算', '已释放', '待核对', '实际扣费', '平均响应时间'].map(title => <th key={title} scope="col">{title}</th>)}</tr></thead>
            <tbody>{series.map(day => <tr key={day.date}>
              <th scope="row">{day.date}</th>
              <td data-label="测试通过">{day.probesPassed}</td><td data-label="测试失败">{day.probesFailed}</td>
              <td data-label="请求数">{day.requests}</td><td data-label="已结算">{day.settled}</td>
              <td data-label="已释放">{day.released}</td><td data-label="待核对">{day.review}</td>
              <td data-label="实际扣费">{money(day.chargedMicros)}</td>
              <td data-label="平均响应时间">{day.averageMs === null ? '—' : Math.round(day.averageMs) + ' ms'}</td>
            </tr>)}</tbody></table></div>
        </details>
      </> : !health.error && <p className="muted trend-summary">正在读取趋势…</p>}
    </section>

    <section className="panel" aria-labelledby="monitor-list-title">
      <h2 id="monitor-list-title">渠道健康度</h2>
      {data && data.items.length > 0 ? <div className="table-wrap">
        <table className="phone-records" aria-label="渠道健康度">
          <thead><tr>{['渠道', '状态', '测试（通过 / 总数）', '成功率', '探针平均耗时', '最近测试', '请求数', '实际扣费', '平均响应时间'].map(title =>
            <th key={title} scope="col">{title}</th>)}</tr></thead>
          <tbody>{data.items.map((item, index) => {
            const last = item.probes.lastStatus;
            const ok = last === 'passed';
            return <tr key={item.id}>
              <th scope="row" data-label="渠道">{item.name}{data.items[index] && !item.versionId && <div className="muted">尚未发布版本</div>}</th>
              <td data-label="状态"><span className={'tag ' + (item.enabled ? 'ok' : 'off')}>{item.enabled ? '已启用' : item.autoDisabledAt?'自动禁用':'已停用'}</span></td>
              <td data-label="测试（通过 / 总数）">{item.probes.passed} / {item.probes.total}{item.probes.failed > 0 && <>（未通过 {item.probes.failed}）</>}</td>
              <td data-label="成功率">{item.probes.successRate === null ? '—' : item.probes.successRate.toFixed(1) + '%'}</td>
              <td data-label="探针平均耗时">{item.probes.averageMs === null ? '—' : item.probes.averageMs + ' ms'}</td>
              <td data-label="最近测试">{last ? <span className={'tag ' + (ok ? 'ok' : 'off')}>{probeLabels[last] ?? last}</span> : <span className="muted">未测试</span>}
                {item.probes.lastAt && <div className="muted">{timeLabel(item.probes.lastAt)}{item.probes.lastElapsedMs !== null && ' · ' + item.probes.lastElapsedMs + ' ms'}</div>}</td>
              <td data-label="请求数">{item.traffic.requests}</td>
              <td data-label="实际扣费">{money(item.traffic.chargedMicros)}</td>
              <td data-label="平均响应时间">{item.traffic.averageMs === null ? '—' : item.traffic.averageMs + ' ms'}
                {item.traffic.released + item.traffic.review > 0 && <div className="muted">释放 {item.traffic.released} · 待核对 {item.traffic.review}</div>}</td>
            </tr>;
          })}</tbody>
        </table>
      </div> : data && <p className="list-empty">暂无后台渠道。添加并测试渠道后，这里会显示最近 {data.days} 天的测试与流量。</p>}
      {!data && !health.error && <p role="status">正在读取渠道健康度…</p>}
      <p className="muted">成功率按区间内已完成的连接测试计算，进行中的测试暂不计入分母。探针平均耗时取完成测试的耗时；平均响应时间只计已结算且有耗时记录的请求。同一模型与分组可由多个已启用渠道按优先级与权重分流，自动切换中的渠道不参与常规分流。</p>
      {data && !data.canPatrol && <p className="tip">当前账号可以查看渠道状态，全站巡检仅系统管理员可执行。</p>}
    </section>

    {data?.canPatrol && <>
      {patrolNotice && <p className="feedback-result" role="status">{patrolNotice}</p>}
      <ActionFeedback busy={patrolling} error={patrolError} />
      {patrol && <section className="panel" aria-labelledby="patrol-result-title">
        <h2 id="patrol-result-title">最近一次巡检结果（{patrol.scope === 'all' ? '全部渠道' : '已启用渠道'}）</h2>
        <ul>{patrol.items.map(item => <li key={item.id}>
          <span className={'tag ' + (item.ok ? 'ok' : 'off')}>{item.ok ? '通过' : (probeLabels[item.status] ?? statusLabels[item.status] ?? item.status)}</span>
          <strong>{item.name}</strong> · {item.message}
        </li>)}</ul>
      </section>}
      {patrolAsk && <Drawer title="确认全站巡检" busy={patrolling} onClose={() => setPatrolAsk(false)}>
        <section className="panel">
          <p>将按顺序测试渠道当前版本的每个模型绑定，遇到首个未通过绑定即停止该渠道，并继续下一个渠道。</p>
          <label>巡检范围<select value={patrolScope} onChange={e => setPatrolScope(e.target.value === 'all' ? 'all' : 'enabled')}>
            <option value="enabled">已启用及等待自动恢复的渠道</option><option value="all">全部渠道（含草稿与停用）</option>
          </select></label>
          {patrolScope === 'all' && <p className="tip">全部渠道包含草稿和已停用渠道，草稿或旧版本同样会向供应商发送真实测试请求。</p>}
          <p className="tip">每项绑定发送一笔普通请求，声明支持流式时再发送一笔流式请求，每笔最多 8 个输出 Token，可能产生供应商费用。每个渠道最多测试其全部绑定。鉴权失败会停用启用了自动禁用的渠道。启用自动恢复的渠道须在禁用后通过全部绑定测试。</p>
          <p>巡检需要最近一次管理员登录验证。结果会刷新页面上的健康度与最近测试状态。</p>
          <div className="actions">
            <button className="primary" disabled={patrolling} onClick={() => void runPatrol()}>确认巡检</button>
            <button disabled={patrolling} onClick={() => setPatrolAsk(false)}>取消</button>
          </div>
        </section>
      </Drawer>}
    </>}
  </>;
}
