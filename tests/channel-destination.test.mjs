import assert from 'node:assert/strict';
import test from 'node:test';
import {publicAddress,registeredFetch,networkHint} from '../lib/channel-transport.mjs';

test('console channel connections use public unicast destinations for IPv4 and IPv6',()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','100.64.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1']){
    assert.equal(publicAddress(ip),false,ip);
  }
  for(const ip of ['1.1.1.1','2606:4700:4700::1111'])assert.equal(publicAddress(ip),true,ip);
});

test('registered fetch reaches the socket address check with a matching dispatcher, without external traffic',async()=>{
  await assert.rejects(registeredFetch('https://localhost/v1/models'),e=>
    e.cause?.message==='Public upstream address required' && networkHint(e).includes('公网 IP'));
});
