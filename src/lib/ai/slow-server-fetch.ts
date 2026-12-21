import { Agent, fetch as undiciFetch, type Response } from 'undici';

type Init = Omit<NonNullable<Parameters<typeof undiciFetch>[1]>, 'signal' | 'dispatcher'>;

/**
 * Sends a request to a server that may legitimately take minutes before it answers
 * (diarization, a whole recording transcribed in one call), and hands the response
 * to `read`. `timeoutMs` is the whole budget.
 *
 * Node's fetch stops waiting for response headers after 300 s whatever the request's
 * own signal says (undici's `headersTimeout`, reported as TypeError "fetch failed").
 * Here a dedicated dispatcher waits as long as `timeoutMs` for both the headers and
 * the body, and is closed once `read` is done.
 *
 * It is undici's own fetch, as passing a dispatcher to Next's patched global fetch can
 * fail with UND_ERR_INVALID_ARG. Build the body with undici's FormData: the global
 * FormData/File sent through undici's fetch can arrive without its file.
 */
export async function fetchFromSlowServer<T>(
  url: string,
  init: Init,
  timeoutMs: number,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const dispatcher = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  try {
    const res = await undiciFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), dispatcher });
    return await read(res);
  } finally {
    await dispatcher.close();
  }
}

/**
 * undici reports a request that failed below HTTP (a timeout, a dropped connection) as
 * TypeError "fetch failed", with the reason only in `cause`, which the safe app log
 * never prints. Rethrowing the cause lets the log name it, e.g.
 * `name=HeadersTimeoutError code=UND_ERR_HEADERS_TIMEOUT`.
 */
export function fetchFailureReason(err: unknown): unknown {
  return err instanceof TypeError && err.cause instanceof Error ? err.cause : err;
}
