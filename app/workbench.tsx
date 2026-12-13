'use client';

import {useEffect,useState,type ReactNode} from 'react';
import {NavigationMenu} from './navigation-menu';

export function Glyph({path}:{path:string}){
  return <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={path}/></svg>;
}

export function ThemeSwitch(){
  const [dark,setDark]=useState(false);
  useEffect(()=>setDark(document.documentElement.dataset.theme==='dark'),[]);
  const title=dark?'切换至浅色模式':'切换至石墨模式';
  return <button type="button" className="theme-switch" aria-label={title} title={title} onClick={()=>{
    const theme=dark?'light':'dark';
    document.documentElement.dataset.theme=theme;
    document.cookie='ot_theme='+theme+'; Max-Age=31536000; Path=/; SameSite=Lax';
    setDark(!dark);
  }}>
    <Glyph path={dark?'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5':'M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z'}/>
  </button>;
}

export function SiteBar({area,role}:{area:'market'|'console'|'admin';role?:string}){
  return <header className="site-bar">
    <a className="brand" href="/" aria-label="OpenToken 大模型广场">OpenToken</a>
    <div className="site-links">
      <a aria-current={area==='market'?'page':undefined} href="/">模型广场</a>
      <a aria-current={area==='console'?'page':undefined} href="/dashboard">控制台</a>
      <a href="/help">接入帮助</a>
    </div>
    <div className="site-actions">
      <ThemeSwitch/>
      {area==='market'?<a className="action primary console-entry" href="/dashboard">进入控制台 <Glyph path="M5 12h14m-6-6 6 6-6 6"/></a>:
        <form action="/logout" method="post">{role&&<span className="role-name">{role}</span>}<button>退出登录</button></form>}
    </div>
  </header>;
}

export function Workbench({role,nav,children}:{role?:string;nav:ReactNode;children:ReactNode}){
  const [collapsed,setCollapsed]=useState(false);
  useEffect(()=>{try{setCollapsed(localStorage.getItem('ot-sidebar')==='compact')}catch{}},[]);
  const label=collapsed?'展开侧边栏':'收起侧边栏';
  return <div className={'shell workbench '+(role?'admin-shell':'user-shell')} data-admin-entry={role?true:undefined} data-collapsed={collapsed}>
    <SiteBar area={role?'admin':'console'} role={role}/>
    <aside>
      <strong className="section-name">{role?'管理员':'用户控制台'}</strong>
      <NavigationMenu>{nav}</NavigationMenu>
      <button className="collapse-nav" aria-expanded={!collapsed} title={label} aria-label={label} onClick={()=>{
        setCollapsed(!collapsed);
        try{localStorage.setItem('ot-sidebar',collapsed?'full':'compact')}catch{}
      }}><Glyph path="M3 4h18v16H3zM9 4v16m7-11-3 3 3 3"/><span>{label}</span></button>
    </aside>
    <main><div className="workspace">{children}</div></main>
  </div>;
}
