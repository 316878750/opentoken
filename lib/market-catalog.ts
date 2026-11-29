type BaseRate = {
  model:string; maxContextTokens:number; maxOutputTokens:number; streaming:boolean;
  inputMicros:string; cacheMicros:string; outputMicros:string; upstream:string;
};

function standardPrice(values:string[]) {
  const sorted=values.map(BigInt).sort((a,b)=>a<b?-1:a>b?1:0);
  return {low:String(sorted[0]),high:String(sorted[sorted.length-1])};
}

export function marketCatalog(rates:BaseRate[]) {
  const models=new Map<string,BaseRate[]>();
  for(const rate of rates){
    const rows=models.get(rate.model)??[];
    rows.push(rate);
    models.set(rate.model,rows);
  }
  return Array.from(models,([model,rows])=>({
    model, maxContextTokens:rows[0].maxContextTokens, maxOutputTokens:rows[0].maxOutputTokens,
    mock:rows[0].upstream==='mock', streaming:rows.some(r=>r.streaming),
    input:standardPrice(rows.map(r=>r.inputMicros)),
    cached:standardPrice(rows.map(r=>r.cacheMicros)),
    output:standardPrice(rows.map(r=>r.outputMicros)),
  })).sort((a,b)=>Number(a.mock)-Number(b.mock)||a.model.localeCompare(b.model));
}

export type MarketModel = ReturnType<typeof marketCatalog>[number];

export const priceLabels={input:'输入',cached:'缓存读取',output:'输出'} as const;
export type PriceField=keyof typeof priceLabels;
export const priceFields:PriceField[]=['input','cached','output'];

// Null is an unrestricted field, undefined is an invalid monetary input.
export function maxPriceMicros(text:string):bigint|null|undefined {
  const value=text.trim();
  if(!value)return null;
  if(!/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(value))return undefined;
  const [whole,fraction='']=value.split('.');
  return BigInt((whole||'0')+fraction.padEnd(6,'0'));
}

export function pricedModels(models:MarketModel[],limits:Record<PriceField,string>,sortField:PriceField|'',descending:boolean) {
  const caps=priceFields.map(field=>maxPriceMicros(limits[field]));
  const filtered=models.filter(model=>priceFields.every((field,i)=>{
    const cap=caps[i];
    return cap===null || (cap!==undefined && BigInt(model[field].high)<=cap);
  }));
  if(sortField)filtered.sort((a,b)=>{
    const left=BigInt(a[sortField].high),right=BigInt(b[sortField].high);
    if(left===right)return a.model.localeCompare(b.model);
    return (left<right?-1:1)*(descending?-1:1);
  });
  return filtered;
}
