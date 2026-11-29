import assert from 'node:assert/strict';
import test from 'node:test';
import {callExample} from '../lib/call-example.ts';
import {helpPath} from '../lib/catalog-display.ts';

const endpoint='https://gateway.example/v1';
const rate={model:'sample-text',groupId:'one',maxOutputTokens:12,streaming:false};

test('help links retain only the model and group and omit credential fields',()=>{
  const url=new URL(helpPath({...rate,secret:'never-copy'}),endpoint);
  assert.equal(url.pathname,'/help');
  assert.deepEqual(Object.fromEntries(url.searchParams),{model:rate.model,groupId:rate.groupId});
});

test('generated examples follow the active model output limit and streaming capability',()=>{
  for(const language of ['cURL','Python','PowerShell']){
    const plain=callExample(endpoint,rate,language,true);
    assert.ok(plain.includes(endpoint+'/chat/completions') && plain.includes(rate.model));
    assert.match(plain,/max_completion_tokens["\s:=]+12/);
    assert.doesNotMatch(plain,/include_usage|--no-buffer/);
    const live=callExample(endpoint,{...rate,streaming:true,maxOutputTokens:128},language,true);
    assert.match(live,/max_completion_tokens["\s:=]+64/);
    assert.equal(live.includes('include_usage'),language!=='PowerShell');
    assert.equal(live.includes('--no-buffer'),language==='cURL');
  }
});
