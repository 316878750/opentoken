import { cookies } from 'next/headers';
import { notFound,redirect } from 'next/navigation';
import { adminAccess } from '@/lib/admin';
import { siteDisplay } from '@/lib/admin-settings';
import { store } from '@/lib/data';
import { sessionCookie } from '@/lib/session';
import { AdminShell } from '../admin-shell';

const path='/admin/invoices';
type Query={q?:string;kind?:string;page?:string};

export default async function InvoicePage({searchParams}:{searchParams:Promise<Query>}) {
  const {userId,role}=await adminAccess((await cookies()).get(sessionCookie)?.value,'admin.page');
  if(!userId)redirect('/login?redirect='+path);
  if(role!=='system_admin')notFound();
  const {timeZone}=await siteDisplay();
  const query=await searchParams;
  const q=typeof query.q==='string'?query.q.trim().slice(0,128):'';
  const kind=query.kind==='subscription_cycle'||query.kind==='subscription_create'?query.kind:'';
  const page=Math.min(100000,Math.max(1,Math.trunc(Number(query.page))||1));
  const {rows}=await store().db.query<{stripe_id:string;order_id:string;amount_cents:number;period_start:Date;period_end:Date;reason:string}>(`
    SELECT i.stripe_id,i.order_id,i.amount_cents,i.period_start,i.period_end,i.reason
    FROM gateway.stripe_invoices i
    WHERE EXISTS (SELECT 1 FROM gateway.stripe_sandbox WHERE enabled)
      AND gateway.admin_role_for($1)='system_admin'
      AND ($2='' OR strpos(i.stripe_id,$2)>0 OR strpos(i.order_id::text,$2)>0)
      AND ($3='' OR i.reason=$3)
    ORDER BY i.period_start DESC,i.stripe_id LIMIT 11 OFFSET $4`,[userId,q,kind,(page-1)*10]);
  const link=(index:number)=>path+'?'+new URLSearchParams({q,kind,page:String(index)});
  const date=(value:Date)=>new Date(value).toLocaleDateString('zh-CN',{timeZone});
  return <AdminShell role={role} path={path}>
    <section className="panel">
      <h1>发票管理</h1>
      <p className="tip">仅供核对 Stripe 沙盒订阅账单。正式开票、审核与文件上传未开放。</p>
      <form className="filters" action={path} key={q+':'+kind}>
        <label>申请来源<select name="kind" defaultValue={kind}><option value="">全部</option>
          <option value="subscription_create">首次订阅</option><option value="subscription_cycle">续费</option>
        </select></label>
        <label>账单号或订单号<input name="q" type="search" defaultValue={q} maxLength={128}/></label>
        <button className="primary">查询</button><a className="action" href={path}>重置</a>
      </form>
      {!rows.length?<p className="list-empty">没有匹配的沙盒账单。</p>:
      <div className="table-wrap"><table className="phone-records">
        <thead><tr><th>账单号</th><th>来源</th><th>金额</th><th>账期（{timeZone}）</th><th>操作</th></tr></thead>
        <tbody>{rows.slice(0,10).map(row=><tr key={row.stripe_id}>
          <td className="record-wide" data-label="账单号">{row.stripe_id}</td>
          <td data-label="来源">{row.reason==='subscription_create'?'首次订阅':'续费'}</td>
          <td data-label="金额">USD {(row.amount_cents/100).toFixed(2)}</td>
          <td className="record-wide" data-label="账期">{date(row.period_start)} – {date(row.period_end)}</td>
          <td className="record-wide" data-label="操作"><details><summary>查看详情</summary>订单号 <code>{row.order_id}</code></details></td>
        </tr>)}</tbody>
      </table></div>}
      <div className="list-pager">第 {page} 页
        {page>1 && <a href={link(page-1)}>上一页</a>}
        {rows.length>10 && <a href={link(page+1)}>下一页</a>}
      </div>
    </section>
  </AdminShell>;
}
