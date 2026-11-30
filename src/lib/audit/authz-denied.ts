// Best-effort authz.denied recorder: never throws or rejects, so it cannot change the response.
// Per (person, guard, entity type) the first DENIAL_LIMIT_PER_MINUTE denials of a minute are stored,
// the rest counted into ONE burst_summary row when the minute ends.
import { UUID_RE } from '@/lib/ids';
import { recordEvent } from './record';
import { CODE_RE } from './events/types';
import { safeRequestContext, type HeaderSource } from './request-context';
import { createThrottle } from './throttle';

interface AuthzDeniedEvent {
  actorUserId: string | null;
  required: string;
  reason: string;
  entityType?: string;
  entityId?: string;
  /** The request, when the caller has it: its ip and user agent are stored with the denial. */
  req?: HeaderSource | null;
}

const ENTITY_TYPE_RE = /^[a-z][a-z0-9_]{0,31}$/;

export const DENIAL_LIMIT_PER_MINUTE = 10;
const SEP = '\u0000';
const NO_ACTOR = '-';

function summaryEvent(key: string, dropped: number): void {
  const [actor, required, entityType] = key.split(SEP);
  void recordEvent({
    type: 'authz.denied',
    actorUserId: actor === NO_ACTOR ? null : actor,
    ...(entityType ? { entityType } : {}),
    details: { required, reason: 'burst_summary', droppedCount: dropped },
  }).catch(() => undefined);
}

const throttle = createThrottle({
  limit: DENIAL_LIMIT_PER_MINUTE,
  windowMs: 60_000,
  maxKeys: 5_000,
  onSummary: summaryEvent,
});

/** Test only. */
export function __resetAuthzDeniedThrottle(): void {
  throttle.reset();
}

export function recordAuthzDenied(event: AuthzDeniedEvent): Promise<void> {
  // An unusable resource reference loses the entity, never the denial.
  const hasEntity = !!event.entityType && !!event.entityId && ENTITY_TYPE_RE.test(event.entityType) && UUID_RE.test(event.entityId);
  const code = (v: string) => (CODE_RE.test(v) ? v : 'invalid');
  const required = code(event.required);
  const key = [event.actorUserId ?? NO_ACTOR, required, hasEntity ? event.entityType : ''].join(SEP);
  if (!throttle.allow(key)) return Promise.resolve();
  const context = safeRequestContext(event.req);
  const input = {
    type: 'authz.denied' as const,
    actorUserId: event.actorUserId,
    ...(hasEntity ? { entityType: event.entityType, entityId: event.entityId } : {}),
    details: { required, reason: code(event.reason) },
  };
  return (context ? recordEvent(input, { context }) : recordEvent(input)).then(
    () => undefined,
    () => undefined,
  );
}
