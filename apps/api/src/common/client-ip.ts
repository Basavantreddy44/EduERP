import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/** Headers set by the web app's proxy (apps/web/src/middleware.ts) when the web screens run on Vercel. */
export const PROXY_KEY_HEADER = 'x-eduerp-proxy-key';
export const CLIENT_IP_HEADER = 'x-eduerp-client-ip';

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The visitor's IP for login history and the audit log.
 * Behind Vercel → Caddy → API, `req.ip` is Vercel's address. The web proxy passes the real address together with
 * the shared secret; it is used only when the secret matches, so a caller reaching the API directly cannot fake it.
 */
export function clientIp(
  headers: Record<string, string | string[] | undefined>,
  reqIp: string | undefined,
  secret: string | undefined,
): string | null {
  if (secret) {
    const key = headers[PROXY_KEY_HEADER];
    const ip = headers[CLIENT_IP_HEADER];
    if (typeof key === 'string' && typeof ip === 'string' && sameSecret(key, secret) && isIP(ip.trim())) return ip.trim();
  }
  return reqIp ?? null;
}
