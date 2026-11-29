import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

// Only the ingress may supply the address. Direct traffic has no trusted source.
export function ipPolicyAvailable() {
  return /^[a-f0-9]{64}$/i.test(process.env.KEY_IP_INGRESS_SECRET ?? '');
}

export function keySource(headers: Headers) {
  if (!ipPolicyAvailable()) return null;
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
