export function vaultOrigin(request: Request) {
  const configured = process.env.APP_BASE_URL;
  try {
    const url = new URL(configured || request.url);
    if (url.protocol === 'https:' && configured) return url.origin;
    if (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch { /* a malformed deployment origin must fail closed */ }
  return null;
}

export function isVaultOrigin(request: Request) {
  const expected = vaultOrigin(request);
  return Boolean(expected && request.headers.get('origin') === expected);
}

export function securityJson(body: unknown, status = 200, cookies: string[] = []) {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return Response.json(body, { status, headers });
}
