import {brandLogo} from '@/lib/admin-site-brand';

export const runtime='nodejs';
export const dynamic='force-dynamic';

export async function GET(){
  const logo=await brandLogo();
  return new Response(logo?new Uint8Array(logo):null,{
    status:logo?200:404,
    headers:{'Content-Type':'image/webp','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'},
  });
}
