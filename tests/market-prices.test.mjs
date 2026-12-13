import assert from 'node:assert/strict';
import test from 'node:test';
import {marketCatalog,maxPriceMicros,pricedModels} from '../lib/market-catalog.ts';

const rate={model:'a',maxContextTokens:8192,maxOutputTokens:128,streaming:true,upstream:'compatible',
  inputMicros:'100000',cacheMicros:'0',outputMicros:'2000000',groupName:'private group',multiplierBps:8700};
const models=marketCatalog([rate,{...rate,inputMicros:'100001',cacheMicros:'1'},
  {...rate,model:'b',inputMicros:'10000000',cacheMicros:'0',outputMicros:'1000000'}]);
const empty={input:'',cached:'',output:''};
test('public price caps are inclusive, exact to one micro-dollar, and bound the entire range',()=>{
  assert.deepEqual(models[0].input,{low:'100000',high:'100001'});
  assert.deepEqual(pricedModels(models,{...empty,input:'.100000'},'',false),[]);
  assert.deepEqual(pricedModels(models,{...empty,input:'.100001',cached:'0.000001',output:'2'},'',false),[models[0]]);
  assert.deepEqual(pricedModels(models,{...empty,cached:'0'},'',false),[models[1]]);
  assert.equal(maxPriceMicros(''),null);
  for(const invalid of ['-1','NaN','1e2','.','0.0000001'])assert.equal(maxPriceMicros(invalid),undefined);
  assert.equal(maxPriceMicros('9007199254.740993'),9007199254740993n);
  assert.doesNotMatch(JSON.stringify(models),/private group|multiplierBps|groupName|groupId/);
});
test('every public price sorts numerically by the upper bound in both directions',()=>{
  for(const [field,first] of [['input','a'],['cached','b'],['output','b']]){
    const ordered=pricedModels(models,empty,field,false);
    assert.equal(ordered[0].model,first);
    assert.deepEqual(pricedModels(models,empty,field,true),ordered.toReversed());
  }
});

test('market metadata uses the strongest match without changing rates or publishing inactive models',()=>{
  const model='demo-large-v1';
  const rows=[{...rate,model},{...rate,model:'abc'}];
  const rule=(name,match,weight=1)=>({kind:'model',name,body:{description:name,enabled:true,featured:true,match,weight}});
  const entries=[rule('large','包含'),rule('v1','后缀'),rule('demo','前缀'),rule('demo-large','前缀'),rule(model,'精确')];
  for(const expected of [model,'demo-large','demo','v1','large']){
    const result=marketCatalog(rows,entries);
    assert.equal(result[0].model,model);
    assert.equal(result[0].display.description,expected);
    assert.deepEqual(result[0].input,{low:rate.inputMicros,high:rate.inputMicros});
    assert.doesNotMatch(JSON.stringify(result),/private group|multiplierBps|groupName|groupId/);
    entries.pop();
  }
  const hidden=rule(model,'精确');
  hidden.body.enabled=false;
  assert.deepEqual(marketCatalog(rows,[hidden,rule('demo','前缀')]).map(r=>r.model),['abc']);
  assert.deepEqual(marketCatalog(rows,[rule('not-routed','精确',99)]).map(r=>r.model),['abc',model]);
});
