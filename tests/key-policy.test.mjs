import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {ingressBaseUrl,keySource,validIpRange,ipPolicyAvailable} from '../lib/key-source.ts';

test('restricted examples require a trusted API URL and keep custom deployments isolated',()=>{
  const names=['APP_ORIGIN','KEY_IP_INGRESS_BASE_URL'];
  const previous=names.map(name=>process.env[name]);
  try {
    process.env.APP_ORIGIN='https://console.example.test';
    delete process.env.KEY_IP_INGRESS_BASE_URL;
    assert.equal(ingressBaseUrl(),null);
    for (const url of ['http://edge.example.test/v1','https://edge.example.test/v1?x=1',
      'https://edge.example.test/v1#anchor','https://user@edge.example.test/v1','https://edge.example.test/api']) {
      process.env.KEY_IP_INGRESS_BASE_URL=url;
      assert.equal(ingressBaseUrl(),null);
    }
    process.env.KEY_IP_INGRESS_BASE_URL='https://edge.example.test/v1/';
    assert.equal(ingressBaseUrl(),'https://edge.example.test/v1');
  } finally {
    names.forEach((name,i)=>{
      if (previous[i]===undefined) delete process.env[name];
      else process.env[name]=previous[i];
    });
  }
});

test('only a configured ingress with one valid client address supplies a key source',()=>{
  const previous=process.env.KEY_IP_INGRESS_SECRET;
  const previousEnabled=process.env.KEY_IP_POLICY_ENABLED;
  const token='af'.repeat(32);
  const from=(address,credential=token)=>keySource(new Headers({
    'x-opentoken-client-ip':address,'x-opentoken-ingress':credential,
    'x-forwarded-for':'192.0.2.1','cf-connecting-ip':'192.0.2.1',
  }));
  try {
    delete process.env.KEY_IP_POLICY_ENABLED;
    delete process.env.KEY_IP_INGRESS_SECRET;
    assert.equal(ipPolicyAvailable(),false);assert.equal(from('192.0.2.1'),null);
    process.env.KEY_IP_INGRESS_SECRET=token;
    assert.equal(ipPolicyAvailable(),false);
    assert.equal(from('192.0.2.1'),'192.0.2.1');assert.equal(from('2001:db8::1'),'2001:db8::1');
    process.env.KEY_IP_POLICY_ENABLED='1';
    assert.equal(ipPolicyAvailable(),true);
    assert.equal(from('192.0.2.1','ff'.repeat(32)),null);
    for(const address of ['','192.0.2.1:443','192.0.2.1, 192.0.2.2','fe80::1%eth0','192.0.2.0/24'])
      assert.equal(from(address),null);
  } finally {
    if(previousEnabled===undefined)delete process.env.KEY_IP_POLICY_ENABLED;
    else process.env.KEY_IP_POLICY_ENABLED=previousEnabled;
    if(previous===undefined)delete process.env.KEY_IP_INGRESS_SECRET;
    else process.env.KEY_IP_INGRESS_SECRET=previous;
  }
});

test('IP allowlists accept individual hosts and family-specific prefixes',()=>{
  for(const ip of ['0.0.0.0/0','192.0.2.255/32','::/0','2001:db8::1/128'])assert.equal(validIpRange(ip),true);
  for(const ip of ['host.invalid','192.0.2.1/33','::/129','127.0.0.1/0/0','::/','fe80::1%a','::/-1'])
    assert.equal(validIpRange(ip),false);
});

test('migration 016 preserves existing key material and defaults to unrestricted access',async()=>{
  const db=await PGlite.create();
  try {
    await db.exec("CREATE SCHEMA gateway; CREATE TABLE gateway.api_keys(secret_digest bytea); INSERT INTO gateway.api_keys VALUES (decode('abcd','hex'))");
    await db.exec(await readFile(new URL('../replica/migrations/016-key-access.sql',import.meta.url),'utf8'));
    const {rows}=await db.query("SELECT encode(secret_digest,'hex') AS digest, expires_at, cardinality(allowed_ips) AS restrictions FROM gateway.api_keys");
    assert.deepEqual(rows,[{digest:'abcd',expires_at:null,restrictions:0}]);
  } finally {await db.close();}
});
