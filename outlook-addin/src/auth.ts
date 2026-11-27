/**
 * Sign-in for the add-in: nested app authentication (NAA). Outlook brokers an
 * Entra token, silently when it can, with a Microsoft pop-up the first time
 * consent or a fresh sign-in is needed: an access token for OS2taletiltekst's own
 * API, or, when the server names a separate sign-in app, that app's ID token.
 * The token goes to our server only, in an Authorization header, and is never
 * stored or logged here.
 */

import { getMsal, type MsalAuthResult, type MsalGlobal, type MsalNestablePca } from './office';

/**
 * Pinned MSAL build, loaded from a CDN with a subresource-integrity hash, so a
 * tampered file is refused by the browser. 4.30.0 exports
 * createNestablePublicClientApplication; the hash is SHA-384 of that exact file.
 */
const MSAL_URL = 'https://cdn.jsdelivr.net/npm/@azure/msal-browser@4.30.0/lib/msal-browser.min.js';
const MSAL_INTEGRITY = 'sha384-RGxxfG5yRS8DLU7ZJ8OoLhbV/BsJFHyPuMVHrTLbpj3t5Z15LnviJmaznKY/a7LZ';

export interface AddinConfig {
  clientId: string;
  tenantId: string;
  scopes: string[];
  /** Which token goes to the server: `api` the access token, `id` the ID token. */
  token: 'api' | 'id';
  /** Whether the server deletes the recording from Teams once the transcript is saved. */
  deletesRecording: boolean;
  /** The invite mailbox to add to a meeting with no Teams link yet; null while the server has none. */
  inviteAddress: string | null;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates /api/outlook/config. Throws a Danish message for the pane. */
export function parseConfig(raw: unknown): AddinConfig {
  const value = (raw ?? {}) as Record<string, unknown>;
  if (value.enabled !== true) {
    throw new Error('OS2taletiltekst er ikke slået til for Outlook endnu. Kontakt jeres IT-administrator.');
  }
  const { clientId, tenantId, scopes } = value;
  // A server from before the `id` mode sends no `token`; it means `api`.
  const token = value.token ?? 'api';
  if (
    typeof clientId !== 'string' || !GUID_RE.test(clientId)
    || typeof tenantId !== 'string' || !GUID_RE.test(tenantId)
    || !Array.isArray(scopes) || !scopes.every((s) => typeof s === 'string' && s)
    || (token !== 'api' && token !== 'id')
  ) {
    throw new Error('Serverens opsætning af Outlook-tilføjelsesprogrammet er ufuldstændig.');
  }
  // Anything but an explicit true promises no deletion, and anything but an
  // address offers no invite: the add-in then works as it did without one.
  const inviteAddress = typeof value.inviteAddress === 'string' && ADDRESS_RE.test(value.inviteAddress)
    ? value.inviteAddress
    : null;
  return {
    clientId, tenantId, scopes: scopes as string[], token, deletesRecording: value.deletesRecording === true, inviteAddress,
  };
}

export async function loadConfig(): Promise<AddinConfig> {
  let res: Response;
  try {
    res = await fetch('/api/outlook/config', { cache: 'no-store' });
  } catch {
    throw new Error('Kunne ikke få forbindelse til OS2taletiltekst. Er du på kommunens netværk?');
  }
  if (!res.ok) throw new Error('OS2taletiltekst svarede ikke som forventet. Prøv igen om lidt.');
  return parseConfig(await res.json().catch(() => null));
}

function loadMsal(): Promise<MsalGlobal> {
  const already = getMsal();
  if (already) return Promise.resolve(already);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = MSAL_URL;
    script.integrity = MSAL_INTEGRITY;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      const msal = getMsal();
      if (msal) resolve(msal);
      else reject(new Error('Microsoft-login kunne ikke startes.'));
    };
    script.onerror = () => reject(new Error('Microsoft-login kunne ikke hentes. Prøv igen om lidt.'));
    document.head.appendChild(script);
  });
}

let client: Promise<MsalNestablePca> | null = null;

function pca(config: AddinConfig): Promise<MsalNestablePca> {
  client ??= loadMsal().then((msal) =>
    msal.createNestablePublicClientApplication({
      // The authority is pinned to one tenant: a token from any other cannot come back.
      auth: { clientId: config.clientId, authority: `https://login.microsoftonline.com/${config.tenantId}` },
    }),
  );
  return client;
}

/** An MSAL error that a sign-in pop-up can fix (consent, a new sign-in, MFA). */
export function needsInteraction(err: unknown): boolean {
  const e = err as { name?: string; errorCode?: string } | null;
  if (!e) return false;
  if (e.name === 'InteractionRequiredAuthError') return true;
  return ['interaction_required', 'consent_required', 'login_required', 'no_account_error']
    .includes(e.errorCode ?? '');
}

/**
 * The code to show next to a failed sign-in, so the user can pass it on and the
 * admin can look it up: the AADSTS code from Entra when there is one, else MSAL's
 * own error code. Null when there is neither, or it does not look like a code.
 */
export function signInErrorCode(err: unknown): string | null {
  const e = err as { errorCode?: unknown; errorMessage?: unknown; message?: unknown } | null;
  if (!e) return null;
  for (const text of [e.errorMessage, e.message]) {
    const aadsts = typeof text === 'string' ? /\bAADSTS\d{4,8}\b/.exec(text) : null;
    if (aadsts) return aadsts[0];
  }
  return typeof e.errorCode === 'string' && /^[a-z0-9_]{1,60}$/i.test(e.errorCode) ? e.errorCode : null;
}

function withCode(text: string, err: unknown): string {
  const code = signInErrorCode(err);
  return code ? `${text} Fejlkode: ${code}.` : text;
}

/** Seconds until a JWT's `exp`; 0 when it cannot be read. Reads, never verifies. */
export function secondsLeft(jwt: string, nowMs = Date.now()): number {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const exp = (JSON.parse(atob(part)) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp - nowMs / 1000 : 0;
  } catch {
    return 0;
  }
}

/** The token the server asked for, out of an MSAL result. */
export function pickToken(res: MsalAuthResult, config: AddinConfig): string {
  const token = config.token === 'id' ? res.idToken : res.accessToken;
  if (!token) throw new Error('Microsoft-login gav ikke noget login tilbage. Prøv igen.');
  return token;
}

async function silentToken(app: MsalNestablePca, config: AddinConfig): Promise<string> {
  const account = app.getActiveAccount() ?? app.getAllAccounts()[0];
  const request = account ? { scopes: config.scopes, account } : { scopes: config.scopes };
  const res = await app.acquireTokenSilent(request);
  // An access token is renewed by MSAL before it expires; a cached ID token can
  // come back close to (or past) expiry, and the server would refuse it.
  if (config.token !== 'id' || secondsLeft(res.idToken ?? '') > 300) return pickToken(res, config);
  return pickToken(await app.acquireTokenSilent({ ...request, forceRefresh: true }), config);
}

/**
 * The bearer token for our server: an access token for our API, or the sign-in
 * app's ID token, as /api/outlook/config says (AddinConfig.token).
 */
export async function getBearerToken(config: AddinConfig): Promise<string> {
  const app = await pca(config);
  try {
    return await silentToken(app, config);
  } catch (err) {
    if (!needsInteraction(err)) {
      console.warn('[os2taletiltekst] silent sign-in failed:', err);
      throw new Error(withCode('Microsoft-login mislykkedes. Prøv igen, eller kontakt jeres IT-administrator og oplys fejlkoden.', err));
    }
  }
  try {
    return pickToken(await app.acquireTokenPopup({ scopes: config.scopes }), config);
  } catch (err) {
    console.warn('[os2taletiltekst] sign-in pop-up failed:', err);
    throw new Error(withCode('Microsoft-login blev ikke gennemført. Tillad pop-up-vinduet, og prøv igen.', err));
  }
}
