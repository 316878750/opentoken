'use client';

import { useState,type ReactNode } from 'react';
import type { AdminRole } from '@/lib/admin';
import { NavigationMenu } from '../navigation-menu';
import './admin.css';

const modules = [
  ['/admin/channels','渠道管理','M3 5h18v5H3zM3 14h18v5H3zM6 7.5h1M6 16.5h1'],
  ['/admin/models','模型管理','M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10'],
  ['/admin/users','用户管理','M15 21v-2a6 6 0 0 0-12 0v2M9 3a4 4 0 1 0 .01 0M16 4q6 3 0 7M17 14q5 1 4 7'],
  ['/admin/model-discount','模型折扣','M4 20 20 4M7 3a3 3 0 1 0 .01 0M17 15a3 3 0 1 0 .01 0'],
  ['/admin/invoices','发票管理','M5 3h14v18l-4-2-3 2-3-2-4 2zM9 8h6M9 13h4'],
  ['/admin','兑换码管理','M2 5h20v5a2 2 0 0 0 0 4v5H2v-5a2 2 0 0 0 0-4zM15 6v2m0 3v2m0 3v2'],
  ['/admin/login-logs','登录日志','M3 5h18v16H3zM3 10h18M7 3v4M17 3v4M8 15h3'],
  ['/admin/operation-logs','操作日志','M4 4h16v16H4zM8 8h8M8 12h8M8 16h5'],
  ['/admin/settings','系统设置','M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z'],
] as const;
const roleNames = {system_admin:'系统管理员',operator:'运营人员',auditor:'审计员'};

export function AdminShell({role,path,children}:{
  role:AdminRole;path:typeof modules[number][0];children:ReactNode;
}) {
  const [collapsed,setCollapsed]=useState(false);
  const visible = modules.filter(([href])=>{
    if (href==='/admin' || href==='/admin/operation-logs') return true;
    if (href==='/admin/invoices') return role==='system_admin';
    return href==='/admin/login-logs' ? role!=='operator' : role!=='auditor';
  });
  return <div className="shell admin-shell" data-admin-entry data-collapsed={collapsed}>
    <header className="admin-header">
      <a className="brand" href="/">OpenToken</a>
      <div><a href="/">模型广场</a><a href="/dashboard">控制台</a></div>
      <form action="/logout" method="post"><span>{roleNames[role]}</span><button>退出登录</button></form>
    </header>
    <aside>
      <strong className="admin-section">管理员</strong>
      <NavigationMenu><nav aria-label="管理员后台">
        {visible.map(([href,label,icon])=><a key={href} href={href} title={label} aria-label={label} aria-current={path===href?'page':undefined}>
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={icon}/></svg>
          <span>{label}</span></a>)}
        <a className="console-return" href="/dashboard" aria-label="返回用户控制台" title="返回用户控制台">↩ <span>返回用户控制台</span></a>
      </nav></NavigationMenu>
      <button className="collapse-nav" aria-expanded={!collapsed} onClick={()=>setCollapsed(!collapsed)}
        aria-label={collapsed?'展开侧边栏':'收起侧边栏'}>{collapsed?'»':'«  收起侧边栏'}</button>
    </aside>
    <main><div className="workspace">{children}</div></main>
  </div>;
}
