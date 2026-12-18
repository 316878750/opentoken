import type {ChannelData,Draft} from './channel-manager';

export function Advanced({data,editing,draft,setDraft}:{data:ChannelData;editing:string;draft:Draft;setDraft:(d:Draft)=>void}){
  const {policy}=draft;
  return <>
        <h2>高级设置</h2>
        <label>渠道标签<input maxLength={48} value={draft.tag??''} onChange={e=>setDraft({...draft,tag:e.target.value})}/></label>
        <label>备注<input maxLength={300} value={draft.notes??''} onChange={e=>setDraft({...draft,notes:e.target.value})}/></label>
        <p>优先级与权重对已发布渠道即时生效：同一模型与分组仅在最高可用优先级内按权重分流。自动切换在渠道连续失败达到阈值后让其进入冷却，并把后续请求切换给候选渠道；自动上线策略仅保存配置，尚未自动上架。</p>
        <div className="filters"><label>优先级<input type="number" min={0} max={1000} value={policy.priority}
          onChange={e=>setDraft({...draft,policy:{...policy,priority:Number(e.target.value)}})}/></label>
          <label>流量权重<input type="number" min={1} max={100} value={policy.weight}
          onChange={e=>setDraft({...draft,policy:{...policy,weight:Number(e.target.value)}})}/></label>
          <label><input type="checkbox" checked={policy.automaticFailover} onChange={e=>setDraft({...draft,policy:{...policy,automaticFailover:e.target.checked}})}/> 自动切换策略</label>
          <label>候选渠道<select value={policy.standbyChannelId??''} onChange={e=>setDraft({...draft,policy:{...policy,standbyChannelId:e.target.value||undefined}})}>
            <option value="">未配置</option>{data.items.filter(item=>item.id!==editing).map(item=><option key={item.id} value={item.id}>{(item.active??item.draft)?.name}</option>)}</select></label>
          {policy.automaticFailover && <><label>连续失败次数<input type="number" min={1} max={20} value={policy.failoverThreshold??3}
            onChange={e=>setDraft({...draft,policy:{...policy,failoverThreshold:Number(e.target.value)}})}/></label>
            <label>切换冷却时间（秒）<input type="number" min={10} max={3600} value={policy.failoverCooldownSeconds??60}
              onChange={e=>setDraft({...draft,policy:{...policy,failoverCooldownSeconds:Number(e.target.value)}})}/></label></>}
          <label>自动上线分组<select value={policy.autoPublishGroup??''} onChange={e=>setDraft({...draft,
            policy:{...policy,autoPublishGroup:e.target.value||undefined,autoPublishModels:[]}})}>
            <option value="">未配置</option>{[...new Set(draft.bindings.map(row=>row.group).filter(Boolean))].map(group=><option key={group} value={group}>{group}</option>)}</select></label>
          {policy.autoPublishGroup && <label>目录检查间隔（分钟）<input type="number" min={5} max={1440} value={policy.discoveryIntervalMinutes??60}
            onChange={e=>setDraft({...draft,policy:{...policy,discoveryIntervalMinutes:Number(e.target.value)}})}/></label>}
        </div>
        {[...new Set(draft.bindings.filter(row=>row.group===policy.autoPublishGroup).map(row=>row.upstreamModel).filter(Boolean))].map(model=>
          <label key={model}><input type="checkbox" checked={policy.autoPublishModels.includes(model)} onChange={e=>setDraft({...draft,
            policy:{...policy,autoPublishModels:e.target.checked?[...policy.autoPublishModels,model]:policy.autoPublishModels.filter(item=>item!==model)}})}/>{model}</label>)}

        <h3>请求设置</h3>
        <p className="muted">单独指定各绑定的返回模型、输出上限字段和流式能力。流式测试会先发一笔非流式请求。</p>
        {draft.bindings.map((row,i)=><fieldset key={row.model+':'+row.group}>
          <legend>{row.model} · {row.group}</legend>
          <label>返回模型 ID（可选）<input value={row.responseModel??''} placeholder={row.upstreamModel}
            onChange={e=>update(i,{responseModel:e.target.value||undefined})}/></label>
          <label>输出上限字段<select value={row.tokenField} onChange={e=>update(i,{tokenField:e.target.value==='max_tokens'?'max_tokens':'max_completion_tokens'})}>
            <option>max_tokens</option><option>max_completion_tokens</option></select></label>
          <label><input type="checkbox" checked={row.streaming} onChange={e=>update(i,{streaming:e.target.checked})}/>支持流式</label>
        </fieldset>)}
  </>;
  function update(i:number,patch:Partial<Draft['bindings'][number]>){
    setDraft({...draft,bindings:draft.bindings.map((b,j)=>j===i?{...b,...patch}:b)});
  }
}
