import {randomUUID} from 'node:crypto';
import * as z from 'zod';
import {store} from './data';
import {Fault} from './gateway';
import {adminRole} from './admin';

export type MonitorTotals={
  requests:number;successes:number;errors:number;unknown:number;settled:number;released:number;review:number;
  chargedMicros:string;timed:number;averageMs:number|null;p95Ms:number|null;
};
export type MonitorPage={
  asOf:string;fromDay:string;throughDay:string;timeZone:string;canSeeAlerts:boolean;totals:MonitorTotals;
  series:(MonitorTotals&{date:string})[];
};
export type BillingAlert={
  kind:string;entityId:string;expected:string|null;actual:string|null;openedAt:string;lastSeenAt:string;resolvedAt:string|null;
  request:{id:string;status:string;createdAt:string;chargedMicros:string|null;ledgerDeltaMicros:string|null;
    resolution:string|null;resolvedAt:string|null}|null;
};
export type AlertPage={openCount:number;lastScanAt:string|null;items:BillingAlert[]};
export const alertFilter=z.strictObject({
  state:z.enum(['open','resolved']).default('open'),entity:z.uuid().optional(),
});

const counts=`count(*)::int AS requests,
  count(*) FILTER(WHERE execution='success')::int AS successes,
  count(*) FILTER(WHERE execution='error')::int AS errors,
  count(*) FILTER(WHERE execution IS NULL)::int AS unknown,
  count(*) FILTER(WHERE status='settled')::int AS settled,
  count(*) FILTER(WHERE status='released')::int AS released,
  count(*) FILTER(WHERE status='review')::int AS review,
  coalesce(sum(charged_micros) FILTER(WHERE status='settled'),0)::text AS "chargedMicros",
  count(duration_ms) FILTER(WHERE execution IS NOT NULL)::int AS timed,
  round(avg(duration_ms) FILTER(WHERE execution IS NOT NULL))::int AS "averageMs",
  percentile_disc(0.95) WITHIN GROUP(ORDER BY duration_ms) FILTER(WHERE execution IS NOT NULL) AS "p95Ms"`;

export async function monitorOverview(actor:string,days:7|15|30,tz:string):Promise<MonitorPage>{
  const role=await adminRole(actor);
  if(role!=='system_admin'&&role!=='operator')throw new Fault(403,'monitor_forbidden','无权查看性能监控。');
  const {rows:[row]}=await store().db.query<Omit<MonitorPage,'timeZone'|'canSeeAlerts'>>(`
    WITH boundaries AS (
      SELECT now() AS snapshot,(now() AT TIME ZONE $1)::date AS today
    ), bounds AS (
      SELECT *, today-($2::int-1) AS first FROM boundaries
    ), source AS (
      SELECT (u.created_at AT TIME ZONE $1)::date AS day,u.status,u.charged_micros,u.duration_ms,
        gateway.request_outcome(u.execution_outcome,u.status,u.terminal_reason,u.duration_ms) AS execution
      FROM gateway.usage_requests u CROSS JOIN bounds
      WHERE u.created_at >= (bounds.first::timestamp AT TIME ZONE $1)
        AND u.created_at < least(bounds.snapshot,((bounds.today+1)::timestamp AT TIME ZONE $1))
    ), aggregates AS (
      SELECT day,${counts} FROM source GROUP BY GROUPING SETS ((),(day))
    ), calendar AS (
      SELECT bounds.first+offsets.n AS date FROM bounds CROSS JOIN generate_series(0,$2::int-1) offsets(n)
    )
    SELECT bounds.snapshot AS "asOf",to_char(bounds.first,'YYYY-MM-DD') AS "fromDay",
      to_char(bounds.today,'YYYY-MM-DD') AS "throughDay",to_jsonb(totals)-'day' AS totals,
      (SELECT jsonb_agg(jsonb_build_object('date',to_char(calendar.date,'YYYY-MM-DD')) ||
        coalesce(to_jsonb(a)-'day', '{"requests":0,"successes":0,"errors":0,"unknown":0,"settled":0,"released":0,"review":0,"chargedMicros":"0","timed":0,"averageMs":null,"p95Ms":null}'::jsonb)
        ORDER BY calendar.date) FROM calendar LEFT JOIN aggregates a ON a.day=calendar.date) AS series
    FROM bounds JOIN aggregates totals ON totals.day IS NULL`,[tz,days]);
  return {...row,timeZone:tz,canSeeAlerts:role==='system_admin'};
}

export async function billingAlerts(actor:string,filter:z.infer<typeof alertFilter>){
  const {rows:[{report}]}=await store().db.query<{report:AlertPage|null}>(
    'SELECT gateway.monitor_billing_alerts($1,$2,$3) AS report',[actor,filter.state==='resolved',filter.entity??null]);
  if(!report)throw new Fault(403,'monitor_alerts_forbidden','账务告警仅系统管理员可查看。');
  return report;
}

export async function scanMonitorBilling(actor:string,recent:boolean){
  if(!recent)throw new Fault(403,'admin_recent_auth_required','请重新登录后再扫描。');
  const requestId=randomUUID();
  const {rows:[{scan}]}=await store().db.query<{scan:{result:string;openAlerts:number;scannedAt:string}}>(
    'SELECT gateway.monitor_billing_scan($1,$2,$3) AS scan',[actor,requestId,recent]);
  if(scan.result==='forbidden')throw new Fault(403,'monitor_alerts_forbidden','仅系统管理员可以扫描账务告警。');
  if(scan.result==='busy')throw new Fault(409,'monitor_scan_busy','账务正在处理，请稍后重试。');
  if(scan.result!=='ok')throw new Error('Unknown billing alert scan result');
  return {...scan,requestId};
}
