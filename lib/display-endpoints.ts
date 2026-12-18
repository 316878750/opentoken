import * as z from 'zod';

const relativePath = /^\/v1\/[A-Za-z0-9_./-]{1,120}$/;

export function isEndpointPath(value:string) {
  const path = value.trim();
  if (!path || path.length>400 || /\s/.test(path) || path.includes('..')) return false;
  if (relativePath.test(path)) return true;
  if (!path.startsWith('https://')) return false;
  try {
    const url = new URL(path);
    return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash &&
      !url.pathname.includes('..') && !url.pathname.includes('//') && url.href===url.origin+url.pathname;
  } catch { return false; }
}

export const endpointPath = z.string().trim().min(1).max(400).refine(isEndpointPath,'请填写 /v1/ 路径或 https:// 完整接入地址。');

export function displayEndpointUrl(origin:string, path:string) {
  if (/^https:\/\//i.test(path)) return path;
  const base = origin.trim().replace(/\/+$/,'');
  return base ? base + path : path;
}
