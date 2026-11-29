import assert from 'node:assert/strict';
import test from 'node:test';
import {catalogPrice,guidePath,helpPath} from '../lib/catalog-display.ts';
import {ccSwitchImportUrl} from '../lib/cc-switch.ts';

test('catalog group unit prices retain sub-micro precision and large integer rates',()=>{
  assert.equal(catalogPrice('300000',9000),'USD 0.27');
  assert.equal(catalogPrice('1',1),'USD 0.0000000001');
  assert.equal(catalogPrice('9007199254740993',10000),'USD 9007199254.740993');
  assert.equal(catalogPrice('0',10000),'USD 0.00');
});

test('a catalog link carries only its selected model and group to the local guide',()=>{
  const selected = {model:'demo-model',groupId:'group-a'};
  const url = new URL(guidePath(selected),'https://local.example');
  assert.equal(url.pathname,'/keys');
  assert.equal(url.hash,'#connection-guide');
  assert.deepEqual(Object.fromEntries(url.searchParams),selected);
});

test('key-specific navigation carries public identifiers and excludes import credentials',()=>{
  const selection={model:'mock-text',groupId:'group-a',keyId:'30000000-0000-4000-8000-000000000001'};
  const key='mg_'+'R'.repeat(43);
  for (const makePath of [guidePath,helpPath]) {
    const url=new URL(makePath({...selection,secret:key}),'http://localhost');
    assert.deepEqual(Object.fromEntries(url.searchParams),selection);
  }
  const endpoint='https://edge.example.test/v1';
  assert.equal(ccSwitchImportUrl(endpoint,selection.model,key.slice(0,12),'mg_'+'S'.repeat(43)),null);
  assert.equal(ccSwitchImportUrl(endpoint,selection.model,key.slice(0,12),key.slice(0,12)),null);
  const link=new URL(ccSwitchImportUrl(endpoint,selection.model,key.slice(0,12),key));
  assert.equal(link.protocol,'ccswitch:');
  assert.equal(link.host+link.pathname,'v1/import');
  assert.deepEqual(Object.fromEntries(link.searchParams),{resource:'provider',app:'opencode',apiFormat:'openai_chat',
    name:'OpenToken mock-text '+key.slice(0,12),model:'mock-text',endpoint,apiKey:key});
});
