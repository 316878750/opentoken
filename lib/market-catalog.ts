import { catalogPrice } from './catalog-display';

type BaseRate = {
  model:string; maxContextTokens:number; maxOutputTokens:number; streaming:boolean;
  inputMicros:string; cacheMicros:string; outputMicros:string; upstream:string;
};

function standardPrice(values:string[]) {
  const sorted=values.map(BigInt).sort((a,b)=>a<b?-1:a>b?1:0);
  const low=catalogPrice(sorted[0].toString(),10000);
  const high=catalogPrice(sorted[sorted.length-1].toString(),10000);
  return low===high?low:low+' – '+high;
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
