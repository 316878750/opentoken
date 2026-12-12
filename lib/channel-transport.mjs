import { lookup } from 'node:dns';
import ipaddr from 'ipaddr.js';
import undici, { Agent } from 'undici';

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

// Node's bundled fetch can use a different dispatcher ABI (Node 26 ships undici 8).
// Always pair the socket-filtering Agent with fetch from the very same package.
/** @type {typeof fetch} */
export const registeredFetch=async (url,init)=>/** @type {Response} */(/** @type {unknown} */(
  await undici.fetch(String(url),{.../** @type {import('undici').RequestInit} */(init),dispatcher,redirect:'error'})
));

/** @param {unknown} error */
export function networkHint(error){
  const outer=error instanceof Error?error:null;
  const cause=outer?.cause instanceof Error?outer.cause:outer;
  const code=cause && 'code' in cause?String(cause.code):'';
  if(cause?.message==='Public upstream address required')return '地址未解析到可用公网 IP，请检查 DNS 或代理。';
  if(['ENOTFOUND','EAI_AGAIN'].includes(code))return '域名解析失败，请检查供应商域名或 DNS。';
  if(/CERT|TLS|SSL/.test(code))return 'HTTPS 证书或 TLS 握手失败。';
  if(/TIMEOUT|ETIMEDOUT/.test(code)||outer?.name==='TimeoutError')return '连接超时，请检查网络或上游响应时间。';
  if(code==='UND_ERR_INVALID_ARG')return '本机 HTTP 客户端配置不兼容，请检查运行环境。';
  if(cause?.message.includes('redirect'))return '地址发生重定向，请填写最终 API 地址。';
  return '网络连接失败，请检查地址、代理及出站网络。';
}

/** @param {number} status */
export function httpHint(status){
  const reason=status===401?'密钥无效或已过期':status===403?'访问被拒，请检查权限和 IP 白名单':
    status===404?'请检查 API 路径、模型 ID 和分组':status===429?'请检查请求频率或供应商额度':
    status===402?'请检查供应商余额':[400,422].includes(status)?'请核对请求参数、模型能力和输出上限字段':
    status>=500?'供应商服务或网关错误':'供应商拒绝请求';
  return 'HTTP '+status+' · '+reason+'。';
}
