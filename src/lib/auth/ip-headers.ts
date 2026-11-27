// AUTH_IP_HEADERS (e.g. x-real-ip,x-forwarded-for): the headers better-auth reads the client IP from, to match
// the reverse proxy, which must overwrite any client-supplied value. Unset keeps better-auth's x-forwarded-for.
export function authIpHeaders(): string[] | undefined {
  const headers = (process.env.AUTH_IP_HEADERS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return headers.length > 0 ? headers : undefined;
}
