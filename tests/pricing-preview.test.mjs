import test from 'node:test';
import assert from 'node:assert/strict';
import {parseQuotes,multiplier,units,micros,resolveTool,estimate,effectivePrice} from '../lib/pricing-preview.ts';

test('pricing preview uses microdollars, cache included in input and one final ceiling',()=>{
  const rate={inputUsd:'2',cachedUsd:'0.04',outputUsd:'8'};
  assert.equal(estimate(rate,5000,1000,200,100),'0.001204');
  assert.equal(estimate(rate,1,1,0,0),'0.000001');
  assert.throws(()=>estimate(rate,5000,1,2,3));
  assert.equal(effectivePrice('0.04',2500),'0.01');
  assert.equal(units(micros('999999999.999999')),'999999999.999999');
  assert.equal(multiplier('0.1234'),1234);
  for(const value of ['0','11','-1','1e2','1.00001'])assert.throws(()=>multiplier(value));
});
test('pricing import rejects duplicate or malformed quotes and tools match longest prefix',()=>{
  const q={model:'text',inputUsd:2,cachedUsd:0.04,outputUsd:8};
  assert.equal(parseQuotes(JSON.stringify([q]))[0].cachedUsd,'0.04');
  for(const rows of [[q,q],[{...q,surplus:1}],[{...q,outputUsd:-1}],[]])assert.throws(()=>parseQuotes(JSON.stringify(rows)));
  const tools=['','abc','ab'].map(prefix=>({tool:'search',prefix,usd:'1'}));
  assert.equal(resolveTool(tools,'search','abcd').prefix,'abc');
  assert.equal(resolveTool(tools,'search','xyz').prefix,'');
  assert.equal(resolveTool(tools,'other','abc'),undefined);
});
