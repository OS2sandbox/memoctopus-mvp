import { z } from 'zod';
import { microsoftConfig } from '@/lib/auth/providers';
import { GRAPH_TIMEOUT_MS, GraphError, asTransient, isRetryableStatus, parseRetryAfter } from './graph-client';

// ─── Microsoft Graph, called as the app itself ────────────────────────────────
// Client credentials, for the one thing no user's delegated grant can do: read
// the invite mailbox's calendar. What the app may reach is decided in Exchange
// (an RBAC management scope naming that one mailbox), not here.

// shortcut: the public cloud's login and Graph hosts only, though GRAPH_BASE_URL
// accepts the national clouds; revisit when an install runs in one.
const TOKEN_HOST = 'https://login.microsoftonline.com';
const GRAPH_DEFAULT_SCOPE = 'https://graph.microsoft.com/.default';

/** Entra hands out tokens for about an hour; renewing early keeps one from expiring mid-tick. */
const EXPIRY_MARGIN_MS = 5 * 60_000;

const TokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
});

// Only Entra's codes are kept: they say what is wrong (invalid_client,
// AADSTS7000222 for an expired secret) without repeating anything we sent.
const TokenErrorResponse = z.object({
  error: z.string().optional(),
  error_codes: z.array(z.number()).optional(),
});

let cached: { token: string; renewAt: number } | null = null;
// One request at a time, shared by every caller meanwhile; a failure is never kept.
let flight: Promise<string> | null = null;

/**
 * An app-only Graph token, from the cache until five minutes before it expires.
 * `forceRefresh` is for a Graph 401 on a token the cache still believed good.
 */
export function getAppAccessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
  if (options.forceRefresh) cached = null;
  if (cached && Date.now() < cached.renewAt) return Promise.resolve(cached.token);
  flight ??= requestToken().finally(() => {
    flight = null;
  });
  return flight;
}

async function requestToken(): Promise<string> {
  const microsoft = microsoftConfig();
  if (!microsoft) {
    throw new GraphError('disabled', 'Microsoft-login er ikke sat op på serveren.', { status: 403 });
  }

  let res: Response;
  let text: string;
  try {
    res = await fetch(`${TOKEN_HOST}/${encodeURIComponent(microsoft.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: microsoft.clientId,
        client_secret: microsoft.clientSecret,
        grant_type: 'client_credentials',
        scope: GRAPH_DEFAULT_SCOPE,
      }),
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw asTransient(err);
  }
  const body = parseJson(text);

  if (isRetryableStatus(res.status)) {
    throw new GraphError('unavailable', `Microsofts login-tjeneste svarede ${res.status}. Prøv igen om lidt.`, {
      status: res.status,
      retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
    });
  }
  if (!res.ok) {
    const refusal = TokenErrorResponse.safeParse(body);
    const codes = refusal.success
      ? [refusal.data.error, ...(refusal.data.error_codes ?? []).map((c) => `AADSTS${c}`)].filter(Boolean)
      : [];
    throw new GraphError(
      'http',
      `Microsoft afviste appens login (${codes.length ? codes.join(', ') : `status ${res.status}`}).`,
      { status: res.status },
    );
  }

  const parsed = TokenResponse.safeParse(body);
  if (!parsed.success) {
    throw new GraphError('http', 'Microsofts login-tjeneste svarede uden et token.', { status: res.status });
  }
  cached = {
    token: parsed.data.access_token,
    renewAt: Date.now() + parsed.data.expires_in * 1000 - EXPIRY_MARGIN_MS,
  };
  return cached.token;
}

/** A body that is not JSON (a proxy's HTML error page) fails the schema below like any other. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
