import * as z from 'zod';

export const topLabels={market:'模型广场',dashboard:'控制台',help:'接入帮助',faq:'常见问题',status:'服务状态'} as const;
export const sideLabels={dashboard:'概览',pricing:'模型价格',keys:'API 密钥',usage:'使用记录',redeem:'兑换与流水',
  help:'接入帮助',security:'账号安全',faq:'常见问题','api-lines':'API 线路',status:'服务状态'} as const;
const top=z.enum(Object.keys(topLabels) as [keyof typeof topLabels,...(keyof typeof topLabels)[]]);
const side=z.enum(Object.keys(sideLabels) as [keyof typeof sideLabels,...(keyof typeof sideLabels)[]]);
const text=(max:number)=>z.string().trim().min(1).max(max).refine(value=>!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value));
const menu=<T extends string>(id:z.ZodType<T>,length:number)=>z.array(z.strictObject({id,visible:z.boolean()}))
  .length(length).refine(rows=>new Set(rows.map(row=>row.id)).size===length);
export const consoleSettingsInput=z.strictObject({
  faq:z.array(z.strictObject({question:text(100),answer:text(900)})).max(20)
    .refine(rows=>new Set(rows.map(row=>row.question.toLowerCase())).size===rows.length),
  lines:z.array(z.strictObject({id:z.enum(['direct','trusted']),label:text(40),visible:z.boolean()}))
    .length(2).refine(rows=>new Set(rows.map(row=>row.id)).size===2&&rows.some(row=>row.id==='direct'&&row.visible)),
  top:menu(top,Object.keys(topLabels).length),
  side:menu(side,Object.keys(sideLabels).length)
    .refine(rows=>['dashboard','security'].every(id=>rows.some(row=>row.id===id&&row.visible))),
  maintenance:z.string().trim().max(600).refine(value=>!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)),
});
export type ConsoleSettings=z.infer<typeof consoleSettingsInput>;
export type ApiLine={id:'direct'|'trusted';label:string;url:string};
export const consoleSettingsDefaults:ConsoleSettings={
  faq:[
    {question:'首次接入需要准备什么？',answer:'登录后选择模型与分组，创建 API 密钥，再到接入帮助复制调用示例。'},
    {question:'在哪里核对某次调用的扣费？',answer:'从响应中复制请求 ID，到使用记录查询，再对照钱包流水。账单待核对时可保留编号联系运营。'},
  ],
  lines:[{id:'direct',label:'站点直连',visible:true},{id:'trusted',label:'可信 Worker 入口',visible:true}],
  top:(Object.keys(topLabels) as (keyof typeof topLabels)[]).map(id=>({id,visible:id!=='faq'})),
  side:(Object.keys(sideLabels) as (keyof typeof sideLabels)[]).map(id=>({id,visible:true})),
  maintenance:'',
};
