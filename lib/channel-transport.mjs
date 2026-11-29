import { lookup } from 'node:dns';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';

export function publicAddress(address) {
  const ip=ipaddr.parse(address);
  return ip.range()==='unicast' && (ip.kind()==='ipv4' || (ip.toByteArray()[0] & 0xe0)===0x20);
}

// Filter the very addresses passed to the TLS socket; a preflight DNS query alone can race.
const dispatcher=new Agent({connect:{lookup(host,options,callback){
  lookup(host,{all:true,verbatim:true},(error,addresses)=>{
    const targets=addresses?.filter(entry=>!options.family || entry.family===options.family);
    if (error || !targets?.length || !addresses.every(entry=>publicAddress(entry.address))) {
      callback(error??new Error('Public upstream address required'),'',4);
    } else if(options.all) {
      callback(null,targets);
    } else {
      callback(null,targets[0].address,targets[0].family);
    }
  });
}}});

export function channelFetchOptions(registeredInConsole=false) {
  return registeredInConsole ? {dispatcher} : {};
}
