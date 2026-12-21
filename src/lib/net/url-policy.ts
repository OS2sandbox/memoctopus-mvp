// The shared host/scheme checks behind the "https unless loopback" rules of auth/config-file.ts and rollekatalog/config.ts.
// URL.hostname keeps the brackets of an IPv6 literal; the bare form is accepted too.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export const isLoopbackHost = (hostname: string): boolean => LOOPBACK_HOSTS.has(hostname);

/** https, or http for a loopback host (unless `allowLoopbackHttp` is false: then https only). */
export function isHttpsOrLoopbackHttp(u: URL, allowLoopbackHttp = true): boolean {
  if (u.protocol === 'https:') return true;
  return allowLoopbackHttp && u.protocol === 'http:' && isLoopbackHost(u.hostname);
}
