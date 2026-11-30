// Fetch wrapper for the admin API. Typed access errors carry a Danish `error` plus a `code`; anything
// else (English or generic 401/403/500 bodies) becomes a fixed Danish message. `code` and
// `currentVersion` let a caller tell typed failures apart without matching on the message.
type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string; code?: string; currentVersion?: number };

const FALLBACK: Record<number, string> = {
  401: 'Din session er udløbet. Log ind igen.',
  403: 'Du har ikke adgang til denne handling.',
  404: 'Ikke fundet.',
};

const NETWORK_ERROR = 'Netværksfejl. Prøv igen.';
const GENERIC_ERROR = 'Noget gik galt. Prøv igen.';

function messageFromBody(status: number, body: unknown): string {
  if (typeof body === 'object' && body !== null) {
    const b = body as { error?: unknown; code?: unknown };
    if (typeof b.error === 'string' && typeof b.code === 'string' && b.error.length > 0) return b.error;
  }
  return FALLBACK[status] ?? GENERIC_ERROR;
}

export async function apiRequest<T = unknown>(url: string, init?: RequestInit & { json?: unknown }): Promise<ApiResult<T>> {
  const { json, ...rest } = init ?? {};
  const options: RequestInit = { ...rest };
  if (json !== undefined) {
    options.body = JSON.stringify(json);
    options.headers = { 'Content-Type': 'application/json', ...(rest.headers as Record<string, string> | undefined) };
  }
  let res: Response;
  try {
    res = await fetch(url, options);
  } catch {
    return { ok: false, status: 0, message: NETWORK_ERROR };
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const b = (typeof body === 'object' && body !== null ? body : {}) as { code?: unknown; currentVersion?: unknown };
    return {
      ok: false,
      status: res.status,
      message: messageFromBody(res.status, body),
      ...(typeof b.code === 'string' ? { code: b.code } : {}),
      ...(typeof b.currentVersion === 'number' ? { currentVersion: b.currentVersion } : {}),
    };
  }
  return { ok: true, data: body as T };
}
