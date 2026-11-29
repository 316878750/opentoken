import {isIP} from 'node:net';

const gateway = 'https://opentoken-pilot.onrender.com';
const paths = new Map([['/v1/models','GET'],['/v1/chat/completions','POST']]);

function reject(status,code) {
  return Response.json({error:{code}},{status,headers:{'cache-control':'no-store'}});
}

export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if (!paths.has(url.pathname) || url.search) return reject(404,'unknown_endpoint');
    if (paths.get(url.pathname)!==request.method) return reject(405,'method_not_allowed');
    if (url.protocol!=='https:') return reject(403,'https_required');
    const ip=request.headers.get('cf-connecting-ip')??'';
    if (!request.cf || !isIP(ip) || ip.includes('%') || request.headers.has('cf-worker') ||
        ip.toLowerCase()==='2a06:98c0:3600::103') return reject(403,'client_ip_unavailable');
    if (!/^[a-f0-9]{64}$/i.test(env.KEY_IP_INGRESS_SECRET??'')) return reject(503,'ingress_unavailable');
    const authorization=request.headers.get('authorization')??'';
    if (!/^Bearer mg_[a-zA-Z0-9_-]{43}$/.test(authorization)) return reject(401,'invalid_api_key');
    const headers=new Headers({authorization,'x-opentoken-client-ip':ip,'x-opentoken-ingress':env.KEY_IP_INGRESS_SECRET});
    for(const field of ['content-type','idempotency-key']) {
      const value=request.headers.get(field);if(value!==null) headers.set(field,value);
    }
    try {
      const upstream=await fetch(gateway+url.pathname,{method:request.method,headers,body:request.body,
        redirect:'manual',cache:'no-store',signal:request.signal});
      if(upstream.status>=300 && upstream.status<400) return reject(502,'unexpected_origin_redirect');
      const out=new Headers({'cache-control':'no-store'});
      for(const field of ['content-type','x-request-id','retry-after']){
        const value=upstream.headers.get(field);if(value!==null) out.set(field,value);
      }
      return new Response(upstream.body,{status:upstream.status,headers:out});
    }catch{return reject(502,'gateway_unavailable');}
  }
};
