'use client';

import {useEffect,useRef,type ReactNode} from 'react';

export function Drawer({title,children,onClose,busy=false,tools,badge,directory}:{directory?:boolean;tools?:ReactNode;badge?:string;title:string;children:ReactNode;onClose:()=>void;busy?:boolean}) {
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return <dialog className={directory?"admin-drawer directory-editor":"admin-drawer"} aria-label={title} ref={ref} onCancel={e=>{
    e.preventDefault();if(!busy)onClose();
  }}>
    <header>{badge && <span className="drawer-badge">{badge}</span>}<strong>{title}</strong>{tools}<button type="button" aria-label="关闭面板" disabled={busy} onClick={onClose}>×</button></header>
    {children}
  </dialog>;
}
