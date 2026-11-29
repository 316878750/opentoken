import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// Only the ingress may supply the address. Direct traffic has no trusted source.
function ingressConfigured() {
  return /^[a-f0-9]{64}$/i.test(process.env.KEY_IP_INGRESS_SECRET ?? '');
}

// Admission of new policies is independent of enforcement on existing keys.
export function ipPolicyAvailable() {
  return process.env.KEY_IP_POLICY_ENABLED === '1' && ingressConfigured();
}

export function ingressBaseUrl() {
  const pilot='https://opentoken-pilot.onrender.com';
  const value=process.env.KEY_IP_INGRESS_BASE_URL ??
    ((process.env.APP_ORIGIN || process.env.RENDER_EXTERNAL_URL)===pilot
      ? 'https://opentoken-pilot-ingress.alexyskktmurrietaw26838.workers.dev/v1' : '');
  try {
    const url=new URL(value);
    const loopback=url.hostname==='127.0.0.1' || url.hostname==='localhost';
    if ((url.protocol!=='https:' && !(url.protocol==='http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) return null;
    return url.origin+'/v1';
  } catch { return null; }
}

export function keySource(headers: Headers) {
  if (!ingressConfigured()) return null;
  const supplied = headers.get('x-opentoken-ingress') ?? '';
  const expected = Buffer.from(process.env.KEY_IP_INGRESS_SECRET!, 'utf8');
  const token = Buffer.from(supplied, 'utf8');
  if (token.length !== expected.length || !timingSafeEqual(token, expected)) return null;
  const ip = headers.get('x-opentoken-client-ip') ?? '';
  return isIP(ip) && !ip.includes('%') ? ip : null;
}

export function validIpRange(value: string) {
  const [ip, prefix, ...extra] = value.split('/');
  const family = isIP(ip);
  if (!family || ip.includes('%') || extra.length) return false;
  return prefix === undefined || (/^(0|[1-9]\d{0,2})$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128));
}
