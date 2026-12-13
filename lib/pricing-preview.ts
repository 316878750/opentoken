import type {Policy,PriceEdit} from './admin-pricing';

export function units(raw:string){
  const n=BigInt(raw);
  return String(n/1000000n)+('.'+String(n%1000000n).padStart(6,'0')).replace(/\.?0+$/,'');
}
export function micros(raw:string){
  if(!/^\d{1,9}(\.\d{1,6})?$/.test(raw))throw Error('请输入非负美元金额，最多六位小数。');
  const [a,b='']=raw.split('.');
  return BigInt(a+b.padEnd(6,'0'));
}
export function multiplier(raw:string){
  if(!/^\d{1,2}(\.\d{1,4})?$/.test(raw))throw Error('倍率支持 0.0001 至 10，最多四位小数。');
  const value=Math.round(Number(raw)*10000);
  if(value<1||value>100000)throw Error('倍率应在 0.0001 至 10 之间。');
  return value;
}
export function effectivePrice(price:string,bps:number){
  return units(String((micros(price)*BigInt(bps)+9999n)/10000n));
}
export function estimate(r:PriceEdit,bps:number,input:number,cache:number,output:number){
  if(![input,cache,output].every(n=>Number.isSafeInteger(n)&&n>=0)||cache>input)
    throw Error('Token 数量须为非负整数，缓存读取不能超过输入。');
  const weighted=micros(r.inputUsd)*BigInt(input-cache)+micros(r.cachedUsd)*BigInt(cache)+micros(r.outputUsd)*BigInt(output);
  return units(String((weighted*BigInt(bps)+9999999999n)/10000000000n));
}
export function resolveTool(tools:Policy['tools'],tool:string,model:string){
  return tools.filter(t=>t.tool===tool&&model.startsWith(t.prefix)).sort((a,b)=>b.prefix.length-a.prefix.length)[0];
}
export type Quote={model:string;inputUsd:string;cachedUsd:string;outputUsd:string};
export function parseQuotes(raw:string):Quote[]{
  const rows=JSON.parse(raw);
  if(!Array.isArray(rows)||!rows.length||rows.length>500)throw Error('请导入 1–500 项的 JSON 数组。');
  const seen=new Set<string>();
  return rows.map(row=>{
    if(!row||typeof row.model!=='string'||!row.model||seen.has(row.model)||Object.keys(row).some(k=>!['model','inputUsd','cachedUsd','outputUsd'].includes(k)))throw Error('请核对模型名称、重复项和报价字段。');
    seen.add(row.model);
    const quote={model:row.model,inputUsd:String(row.inputUsd),cachedUsd:String(row.cachedUsd),outputUsd:String(row.outputUsd)};
    if(micros(quote.inputUsd)+micros(quote.outputUsd)===0n)throw Error('输入和输出价格不能同时为 0。');
    micros(quote.cachedUsd);
    return quote;
  });
}
