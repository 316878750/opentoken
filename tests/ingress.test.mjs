import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../ingress/worker.mjs';

test('pilot ingress passes only gateway API requests with edge source and never follows origin redirects',async t=>{
  const env={KEY_IP_INGRESS_SECRET:'ab'.repeat(32)};
  const token='Bearer mg_'+'z'.repeat(43);
  function request(path,extra={},method='GET'){
    const req=new Request('https://pilot.example'+path,{method,headers:{authorization:token,'cf-connecting-ip':'2001:db8::2',
      cookie:'fixture','x-opentoken-client-ip':'192.0.2.4','x-opentoken-ingress':'incoming',...extra},body:method==='POST'?'{}':undefined});
    return Object.assign(req,{cf:{colo:'TEST'}});
  }
  const fetchMock=t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'https://opentoken-pilot.onrender.com/v1/chat/completions');
    assert.equal(opts.headers.get('authorization'),token);
    assert.equal(opts.headers.get('x-opentoken-client-ip'),'2001:db8::2');
    assert.equal(opts.headers.get('x-opentoken-ingress'),env.KEY_IP_INGRESS_SECRET);
    assert.equal(opts.headers.get('cookie'),null);assert.equal(opts.redirect,'manual');
    return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream','set-cookie':'internal=1','x-request-id':'fixture'}});
  });
  assert.equal((await worker.fetch(request('/api/keys'),env)).status,404);
  assert.equal((await worker.fetch(request('/v1/models',{'cf-worker':'example.org'}),env)).status,403);
  assert.equal((await worker.fetch(request('/v1/models',{'cf-connecting-ip':'2a06:98c0:3600::103'}),env)).status,403);
  assert.equal((await worker.fetch(request('/v1/models'),{})).status,503);
  assert.equal(fetchMock.mock.callCount(),0);
  const result=await worker.fetch(request('/v1/chat/completions',{},'POST'),env);
  assert.equal(await result.text(),'data: [DONE]\n\n');assert.equal(result.headers.get('x-request-id'),'fixture');
  assert.equal(result.headers.get('set-cookie'),null);
  fetchMock.mock.mockImplementation(async()=>Response.redirect('https://example.test'));
  assert.equal((await worker.fetch(request('/v1/models'),env)).status,502);
});
