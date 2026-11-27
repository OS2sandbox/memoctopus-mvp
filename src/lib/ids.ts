// The one definition of a well-formed UUID (any case). Dependency-free, so client code can import it too.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** A client-supplied id becomes an audit entity only when it is a well-formed UUID; else undefined. */
export function asEntityUuid(value: unknown): string | undefined {
  return isUuid(value) ? value : undefined;
}
