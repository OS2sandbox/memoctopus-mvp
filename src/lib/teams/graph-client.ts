import { auth } from '@/lib/auth';
import { scrubMicrosoftIdToken } from '@/lib/authz/account-tokens';
import {
  FILES_SCOPE,
  teamsGraphEnabled,
  teamsGraphScopes,
} from '@/lib/auth/providers';
import { getAppAccessToken } from './app-token';

// ─── Microsoft Graph, called as the signed-in user ────────────────────────────
// Delegated auth, not application permissions: better-auth already stores the
// Entra ID `access_token` / `refresh_token` / `scope` on the `account` row, so
// every Graph call here rides on the user's own consent. That is what lets a
// customer set this up with one "Grant admin consent" click instead of the
// per-user `New-CsApplicationAccessPolicy` PowerShell dance that application
// permissions require. The one exception is reading the invite mailbox's
// calendar, which belongs to no user: graphAppJson, with app-token.ts.

/** Scopes an OIDC login gives us for free — never part of a consent gap. */
const OIDC_SCOPES = new Set(['openid', 'profile', 'email', 'offline_access']);

/**
 * The scopes whose absence means the user must re-consent: the ones sign-in
 * actually requests, so transcript-only mode does not demand a recording scope
 * it never asked for.
 */
function requiredGraphScopes(): string[] {
  return teamsGraphScopes().filter((s) => !OIDC_SCOPES.has(s));
}

/** Shown wherever a Teams action reaches the server while the integration is off. */
export const TEAMS_DISABLED_MESSAGE = 'Teams-integrationen er ikke slået til.';

export type GraphErrorCode =
  | 'disabled'
  | 'consent_required'
  | 'reauth_required'
  | 'transcripts_disabled'
  | 'not_found'
  | 'forbidden'
  | 'unavailable'
  | 'http';

export class GraphError extends Error {
  readonly code: GraphErrorCode;
  readonly status: number;
  readonly missingScopes?: string[];
  /**
   * True when the failure is transient (throttling, gateway, outage, timeout)
   * and the same request is worth repeating later. Graph throttles the transcript
   * and recording collections routinely, so a 429 five minutes after a meeting
   * must mean "not yet", never "this meeting will never produce a referat".
   */
  readonly retryable: boolean;
  /** `Retry-After` in milliseconds, when Graph told us how long to wait. */
  readonly retryAfterMs: number | null;

  constructor(
    code: GraphErrorCode,
    message: string,
    options: {
      status?: number;
      missingScopes?: string[];
      cause?: unknown;
      retryable?: boolean;
      retryAfterMs?: number | null;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'GraphError';
    this.code = code;
    this.status = options.status ?? 0;
    if (options.missingScopes) this.missingScopes = options.missingScopes;
    this.retryable = options.retryable ?? (code === 'unavailable' || isRetryableStatus(this.status));
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/** 408 Request Timeout, 429 Too Many Requests and every 5xx are worth retrying. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * The one classification every Graph-calling site in this codebase branches
 * on: is this the poller's business to escalate (`reauth_required`), a
 * tenant-config problem no retry can fix (`transcripts_disabled`), worth
 * trying again later (`retryable`), this meeting's own failure
 * (`graph_error`), or not a Graph error at all (`unknown`). Each call site
 * still decides what to *do* for each case — this only names the case, so the
 * `err instanceof GraphError && err.code === …` chain is not copy-pasted at
 * every site that needs it.
 */
export type GraphErrorKind =
  | 'reauth_required'
  | 'transcripts_disabled'
  | 'retryable'
  | 'graph_error'
  | 'unknown';

export function classifyGraphError(err: unknown): GraphErrorKind {
  if (!(err instanceof GraphError)) return 'unknown';
  // A missing scope is cured the same way as an expired sign-in: by signing in
  // again, which the dashboard asks for. It is not this meeting's failure.
  if (err.code === 'reauth_required' || err.code === 'consent_required') return 'reauth_required';
  if (err.code === 'transcripts_disabled') return 'transcripts_disabled';
  if (err.retryable) return 'retryable';
  return 'graph_error';
}

/** `Retry-After` is either delta-seconds or an HTTP date; both become ms. */
export function parseRetryAfter(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const raw = header.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * How long one Graph call may take before it is abandoned as transient. Without
 * a bound only undici's own defaults apply (about 5 minutes of silence), and the
 * poller runs one meeting at a time under an advisory lock, so a single stalled
 * request would hold up every user's polling.
 *
 * The AbortSignal also covers reading the body. JSON calls are small and get the
 * short bound; transcript and recording downloads get the long one, sized for a
 * recording of several hundred MB on a slow link. Fixed on purpose: nothing
 * documents an environment override, so there is none.
 */
export const GRAPH_TIMEOUT_MS = 30_000;
export const GRAPH_DOWNLOAD_TIMEOUT_MS = 20 * 60_000;

/**
 * A throttled call (429/503 with `Retry-After`) is repeated in place at most this
 * many times, and never by waiting longer than the budget in total. A longer
 * wait is not ours to sit through: it is raised as `unavailable` carrying
 * `retryAfterMs`, and the poller tries again on its next pass.
 */
const RETRY_AFTER_MAX_RETRIES = 2;
const RETRY_AFTER_BUDGET_MS = 30_000;

const UNAVAILABLE_MESSAGE = 'Microsoft er midlertidigt utilgængelig. Prøv igen om lidt.';
const TIMEOUT_MESSAGE = 'Microsoft svarede ikke i tide. Prøv igen om lidt.';

const DEFAULT_GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';

/** Microsoft Graph's hosts: the public cloud, US Government (GCC High, DoD), and 21Vianet. */
const GRAPH_HOSTS = new Set([
  'graph.microsoft.com',
  'graph.microsoft.us',
  'dod-graph.microsoft.us',
  'microsoftgraph.chinacloudapi.cn',
]);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Every Graph call carries the user's bearer token to this origin, so it may only
 * name a Microsoft Graph cloud over https, or a local mock (scripts/mock-graph).
 */
function isAllowedGraphBase(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:' && GRAPH_HOSTS.has(url.hostname)) return true;
  return (url.protocol === 'https:' || url.protocol === 'http:') && LOCAL_HOSTS.has(url.hostname);
}

let warnedAbout: string | null = null;

/**
 * Graph base URL. `||` not `??` — docker-compose passes unset variables through
 * as empty strings (same hazard documented in src/lib/ai/diarization.ts). A value
 * outside {@link isAllowedGraphBase} is ignored, with one warning.
 */
export function graphOrigin(): string {
  const configured = process.env.GRAPH_BASE_URL?.trim();
  if (!configured) return DEFAULT_GRAPH_BASE_URL;
  if (!isAllowedGraphBase(configured)) {
    if (warnedAbout !== configured) {
      warnedAbout = configured;
      console.warn(
        `[teams] GRAPH_BASE_URL=${configured} is not a Microsoft Graph endpoint or a local mock; `
        + `using ${DEFAULT_GRAPH_BASE_URL}`,
      );
    }
    return DEFAULT_GRAPH_BASE_URL;
  }
  return configured.replace(/\/+$/, '');
}

// Entra returns scopes space-delimited; better-auth persists them comma-joined.
// Values may arrive fully qualified ("https://graph.microsoft.com/OnlineMeetings.ReadWrite")
// and with arbitrary casing, so normalise both sides before comparing.
function normaliseScope(scope: string): string {
  const bare = scope.trim().replace(/^https?:\/\/[^/]+\//i, '');
  return bare.toLowerCase();
}

function parseScopes(scopes: readonly string[] | string | undefined | null): Set<string> {
  const list = Array.isArray(scopes) ? scopes : String(scopes ?? '').split(/[\s,]+/);
  return new Set(list.flatMap((s) => String(s).split(/[\s,]+/)).map(normaliseScope).filter(Boolean));
}

function missingFrom(granted: Set<string>): string[] {
  return requiredGraphScopes().filter((s) => !granted.has(normaliseScope(s)));
}

/**
 * The files scope is needed for exactly one thing — deleting a transcribed
 * recording from OneDrive — so its absence must not stop a token being handed out
 * for everything else. A user who signed in before it existed still has meetings
 * waiting on Teams, and failing those polls over a permission they do not use
 * would lose the meetings. {@link hasGraphScopes} still reports it missing, so the
 * dashboard asks for a new sign-in; the delete waits for that.
 */
function blocking(missing: string[]): string[] {
  return missing.filter((s) => s !== FILES_SCOPE);
}

interface TokenResult {
  accessToken: string;
  scopes: Set<string>;
}

function isAbortError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** Rejects with `unavailable` if `promise` has not settled after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new GraphError('unavailable', TIMEOUT_MESSAGE)),
      ms,
    );
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * What a failed better-auth token call means. better-auth's /get-access-token and
 * /refresh-token wrap the whole refresh in a try/catch that throws a fresh APIError
 * and drops the cause (verified against better-auth 1.6.11 with a stubbed token
 * endpoint): an Entra `invalid_grant`, a 429, a 503, a timeout and a network error
 * all leave as the same `{ body: { code: 'FAILED_TO_GET_ACCESS_TOKEN' } }`. So an
 * APIError cannot be told transient from permanent, and stays `reauth_required` — a
 * revoked or expired refresh token is the case a retry cannot fix and the one users
 * hit most. Anything that is NOT an APIError never went through that catch (the
 * database read before it, for one) and is not the user's sign-in at fault.
 */
function tokenFailure(cause: unknown): GraphError {
  const code = (cause as { body?: { code?: unknown } } | null)?.body?.code;
  if (typeof code === 'string') {
    return new GraphError(
      'reauth_required',
      'Kunne ikke hente et Microsoft-token. Log ind med Microsoft igen.',
      { status: 401, cause },
    );
  }
  return new GraphError('unavailable', UNAVAILABLE_MESSAGE, { cause });
}

// One in-flight token call per user, shared by everyone who asks meanwhile.
// better-auth has no lock: two concurrent calls on an expired token would each
// refresh, and the last write wins the stored refresh token (Entra rotates it, so
// the loser's is dead). resolveJoinUrl, getMeeting and listArtifacts all fan out
// several Graph calls at once, so this is the normal case. The entry lives only
// while the call is pending — a failure is never remembered.
const tokenFlights = new Map<string, Promise<TokenResult>>();
const refreshFlights = new Map<string, Promise<string>>();

function singleFlight<T>(flights: Map<string, Promise<T>>, userId: string, start: () => Promise<T>) {
  const existing = flights.get(userId);
  if (existing) return existing;
  const flight = withTimeout(start(), GRAPH_TIMEOUT_MS).finally(() => flights.delete(userId));
  flights.set(userId, flight);
  return flight;
}

/**
 * better-auth refreshes the access token here when it has expired (see
 * node_modules/better-auth/dist/api/routes/account.mjs → /get-access-token).
 * See {@link tokenFailure} for how its failures are read.
 */
async function fetchToken(userId: string): Promise<TokenResult> {
  // Nothing here can succeed while TEAMS_GRAPH_ENABLED is off: the scopes were
  // never requested. Say so, rather than let it surface as a consent gap that a
  // fresh sign-in cannot close.
  if (!teamsGraphEnabled()) {
    throw new GraphError('disabled', TEAMS_DISABLED_MESSAGE, { status: 403 });
  }

  return singleFlight(tokenFlights, userId, async () => {
    let result: { accessToken?: string | null; scopes?: string[] } | null = null;
    try {
      result = (await auth.api.getAccessToken({
        body: { providerId: 'microsoft', userId },
      })) as { accessToken?: string | null; scopes?: string[] };
    } catch (cause) {
      throw tokenFailure(cause);
    }
    // A refresh stores a fresh id token in plaintext; none is kept after the login.
    await scrubMicrosoftIdToken(userId);

    if (!result?.accessToken) {
      throw new GraphError(
        'reauth_required',
        'Ingen Microsoft-konto er forbundet. Log ind med Microsoft igen.',
        { status: 401 },
      );
    }

    return { accessToken: result.accessToken, scopes: parseScopes(result.scopes) };
  });
}

/**
 * A new access token whether or not the stored one has expired — for a Graph 401
 * on a token better-auth still believed was good (revoked session, clock skew).
 * Shares one flight per user, so calls rejected together refresh once.
 */
function forceRefreshToken(userId: string): Promise<string> {
  return singleFlight(refreshFlights, userId, async () => {
    try {
      const result = (await auth.api.refreshToken({
        body: { providerId: 'microsoft', userId },
      })) as { accessToken?: string | null };
      await scrubMicrosoftIdToken(userId);
      if (result?.accessToken) return result.accessToken;
    } catch (cause) {
      throw tokenFailure(cause);
    }
    throw new GraphError(
      'reauth_required',
      'Ingen Microsoft-konto er forbundet. Log ind med Microsoft igen.',
      { status: 401 },
    );
  });
}

/**
 * A token that is good enough to call Graph with, or a typed error explaining
 * which of the two remedies the UI should offer: re-login, or re-consent.
 */
export async function getGraphAccessToken(userId: string): Promise<string> {
  const { accessToken, scopes } = await fetchToken(userId);
  const missing = blocking(missingFrom(scopes));
  if (missing.length > 0) {
    throw new GraphError(
      'consent_required',
      `Microsoft-loginet mangler adgang til: ${missing.join(', ')}. Log ind med Microsoft igen for at give adgang.`,
      { status: 403, missingScopes: missing },
    );
  }
  return accessToken;
}

/**
 * Scope check without the "throw" — for rendering the Teams entry point as
 * enabled/disabled. Users who signed in before the Graph scopes were added keep
 * a valid token whose `scope` column simply lacks them.
 */
export async function hasGraphScopes(userId: string): Promise<{ ok: boolean; missing: string[] }> {
  const { scopes } = await fetchToken(userId);
  const missing = missingFrom(scopes);
  return { ok: missing.length === 0, missing };
}

function resolveUrl(path: string): { url: string; isGraph: boolean } {
  const base = graphOrigin();
  if (!/^https?:\/\//i.test(path)) {
    return { url: `${base}/${path.replace(/^\/+/, '')}`, isGraph: true };
  }
  // Absolute URLs happen: @odata.nextLink, and the pre-signed blob/SharePoint
  // download locations Graph 302s recording content to. Those carry their own
  // authorisation — sending our bearer to a non-Graph host would leak it.
  let isGraph = false;
  try {
    isGraph = new URL(path).origin === new URL(base).origin;
  } catch {
    isGraph = false;
  }
  return { url: path, isGraph };
}

async function errorBody(res: Response): Promise<{ text: string; innerCode?: string }> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return { text: '' };
  }
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: string; message?: string; innerError?: { code?: string } };
    };
    return {
      text: parsed.error?.message || text,
      innerCode: parsed.error?.innerError?.code || parsed.error?.code,
    };
  } catch {
    return { text };
  }
}

/** One fetch, bounded by `timeoutMs`; a timeout or a network failure is the transient error. */
async function timedFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await fetch(url, { ...init, signal });
  } catch (cause) {
    throw new GraphError('unavailable', isAbortError(cause) ? TIMEOUT_MESSAGE : UNAVAILABLE_MESSAGE, {
      cause,
    });
  }
}

/**
 * The same mapping for a body that stalls or is cut off after the headers came
 * back — the request's timeout keeps running while it is read.
 */
export function asTransient(err: unknown): unknown {
  if (err instanceof GraphError) return err;
  if (isAbortError(err)) return new GraphError('unavailable', TIMEOUT_MESSAGE, { cause: err });
  // undici reports a connection dropped mid-body as TypeError('terminated').
  if (err instanceof TypeError) return new GraphError('unavailable', UNAVAILABLE_MESSAGE, { cause: err });
  return err;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the failed response's body no further: it is being replaced by a retry. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

/** Where a Graph call gets its bearer: once up front, and anew after a 401. */
type TokenSource = (options?: { forceRefresh?: boolean }) => Promise<string>;

function delegatedToken(userId: string): TokenSource {
  return ({ forceRefresh } = {}) => (forceRefresh ? forceRefreshToken(userId) : getGraphAccessToken(userId));
}

/**
 * One Graph call as the signed-in user. Returns the raw Response on 2xx so
 * callers can stream a recording body straight to disk (and on a 3xx when the
 * caller follows redirects itself); every other status becomes a typed GraphError.
 *
 * Three things are repeated here so no caller has to: a 401 once with a forced
 * token refresh, a 429/503 that says how long to wait (see the constants), and
 * nothing else — every other failure is the caller's to classify.
 */
export async function graphFetch(
  userId: string,
  path: string,
  init: RequestInit = {},
  options: { timeoutMs?: number } = {},
): Promise<Response> {
  return fetchWithToken(delegatedToken(userId), path, init, options);
}

async function fetchWithToken(
  tokenFor: TokenSource,
  path: string,
  init: RequestInit,
  options: { timeoutMs?: number },
): Promise<Response> {
  const { url, isGraph } = resolveUrl(path);
  const timeoutMs = options.timeoutMs ?? GRAPH_TIMEOUT_MS;
  let token = isGraph ? await tokenFor() : null;
  let refreshed = false;
  let retries = 0;
  let waitedMs = 0;

  for (;;) {
    const headers = new Headers(init.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);

    const res = await timedFetch(url, { ...init, headers }, timeoutMs);
    if (res.ok) return res;
    if (init.redirect === 'manual' && res.status >= 300 && res.status < 400) return res;

    if (res.status === 401 && token && !refreshed) {
      refreshed = true;
      await discard(res);
      // Someone else may have refreshed since this call took its token; only
      // force one when the source still hands back the token that was refused.
      const current = await tokenFor();
      token = current !== token ? current : await tokenFor({ forceRefresh: true });
      continue;
    }

    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    if (
      (res.status === 429 || res.status === 503) &&
      retryAfterMs !== null &&
      retries < RETRY_AFTER_MAX_RETRIES &&
      waitedMs + retryAfterMs <= RETRY_AFTER_BUDGET_MS
    ) {
      await discard(res);
      await sleep(retryAfterMs);
      retries += 1;
      waitedMs += retryAfterMs;
      continue;
    }

    return raise(res, retryAfterMs);
  }
}

async function raise(res: Response, retryAfterMs: number | null): Promise<never> {
  const { text, innerCode } = await errorBody(res);
  const detail = text ? ` — ${text}` : '';

  if (res.status === 401) {
    throw new GraphError('reauth_required', `Microsoft afviste tokenet${detail}`, {
      status: 401,
    });
  }
  if (res.status === 403) {
    // Teams reports "transcription was never turned on for this meeting" as a
    // 403, not a 404 — a distinct, actionable case for the user.
    if (innerCode === 'GraphAccessToTranscriptsDisabled') {
      throw new GraphError(
        'transcripts_disabled',
        `Transskription er ikke slået til for dette møde${detail}`,
        { status: 403 },
      );
    }
    throw new GraphError('forbidden', `Ingen adgang til denne ressource${detail}`, { status: 403 });
  }
  if (res.status === 404) {
    throw new GraphError('not_found', `Ressourcen findes ikke${detail}`, { status: 404 });
  }
  throw new GraphError(
    isRetryableStatus(res.status) ? 'unavailable' : 'http',
    `Microsoft Graph svarede ${res.status}${detail}`,
    { status: res.status, retryAfterMs },
  );
}

/** graphFetch + JSON. Paging (`@odata.nextLink`) is the caller's business. */
export async function graphJson<T>(
  userId: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  return readJson<T>(await graphFetch(userId, path, init));
}

/**
 * {@link graphJson} as the app itself (app-token.ts), for the invite mailbox.
 * Paging (`@odata.nextLink`) is the caller's business.
 */
export async function graphAppJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  return readJson<T>(await fetchWithToken(getAppAccessToken, path, init, {}));
}

async function readJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (err) {
    throw asTransient(err);
  }
}
