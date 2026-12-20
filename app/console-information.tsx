'use client';

import {useEffect,useState} from 'react';
import {useData} from './console';
import type {ApiLine,ConsoleSettings} from '@/lib/console-settings';

export function Faq({items}:{items:ConsoleSettings['faq']}){
  return <section className="panel"><h1>常见问题</h1>
    {items.length?items.map(item=><details key={item.question}><summary>{item.question}</summary>
      <p style={{whiteSpace:'pre-line',overflowWrap:'anywhere'}}>{item.answer}</p></details>):<p>暂无常见问题。</p>}
    <p><a href="/help">查看接入帮助</a></p>
  </section>;
}

export function ApiLines({lines}:{lines:ApiLine[]}){
  const [origin,setOrigin]=useState('');
  const [notice,setNotice]=useState('');
  useEffect(()=>setOrigin(location.origin),[]);
  return <section className="panel"><h1>API 线路</h1>
    <p>以下为 API 基础地址。启用来源 IP 限制的密钥须走可信入口。</p>
    {lines.map(line=>{
      const url=line.id==='direct'?origin+line.url:line.url;
      return <div key={line.id} className="tool-row">
        <strong>{line.label}</strong> <code style={{overflowWrap:'anywhere'}}>{url}</code>
        <button type="button" disabled={line.id==='direct'&&!origin} onClick={async()=>{
          try{await navigator.clipboard.writeText(url);setNotice('已复制 '+line.label+' 地址。');}
          catch{setNotice('复制未完成，请选中地址手动复制。');}
        }}>复制地址</button>
      </div>;
    })}
    <p role="status">{notice}</p><a href="/help">前往接入示例</a>
  </section>;
}

export function ServiceStatus({maintenance}:{maintenance:string}){
  const health=useData<{status:'ok'}>('/api/health',30000);
  return <section className="panel"><h1>服务状态</h1>
    {maintenance&&<section aria-label="维护公告"><h2>维护公告</h2>
      <p style={{whiteSpace:'pre-line',overflowWrap:'anywhere'}}>{maintenance}</p>
    </section>}
    <h2>平台健康检查</h2>
    <p role="status">{health.error?'暂未通过健康检查':health.data?.status==='ok'?'平台健康检查正常':'正在检查平台状态…'}</p>
    <p className="muted">此状态来自站点健康接口。单次模型调用结果请以调用响应及使用记录为准。</p>
    <div className="tool-row"><button type="button" onClick={health.refresh}>刷新状态</button><a href="/api-lines">查看 API 线路</a></div>
  </section>;
}
