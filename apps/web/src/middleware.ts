import { NextResponse, type NextRequest } from 'next/server';

/**
 * Runs only for API calls (/api/v1/*), which next.config.mjs forwards to the API.
 * On Vercel, the API would otherwise see Vercel's address as the visitor's IP. With PROXY_SHARED_SECRET set (same
 * value on the API), the real IP goes along with the secret; the API trusts it only when the secret matches.
 * Values a browser sends in these headers are always dropped.
 */
export function middleware(req: NextRequest): NextResponse {
  const headers = new Headers(req.headers);
  headers.delete('x-eduerp-proxy-key');
  headers.delete('x-eduerp-client-ip');
  const secret = process.env.PROXY_SHARED_SECRET;
  // On Vercel, x-forwarded-for is set by Vercel itself (the first entry is the visitor).
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (secret && ip && process.env.VERCEL) {
    headers.set('x-eduerp-proxy-key', secret);
    headers.set('x-eduerp-client-ip', ip);
  }
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: '/api/v1/:path*' };
