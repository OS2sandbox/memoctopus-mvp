import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A thenable query-builder stand-in: every chain method returns itself and
// awaiting it yields the next queued result set (users join, then org units).
const h = vi.hoisted(() => ({
  results: [] as unknown[],
  dbError: null as unknown,
  selects: 0,
  poolQuery: vi.fn(),
}));
vi.mock('@/lib/db', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'leftJoin', 'where', 'limit']) c[m] = () => c;
    c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (h.dbError) return Promise.reject(h.dbError).then(resolve, reject);
      return Promise.resolve(h.results.shift() ?? []).then(resolve, reject);
    };
    return c;
  };
  return {
    db: { select: () => (h.selects++, chain()) },
    pool: { query: h.poolQuery, connect: vi.fn() },
  };
});

import { checkDetailsShape, recordEvent, recordServerEvent, validateEvent } from './record';
import type { AuditEventInput } from './events';

const UUID = '11111111-2222-4333-8444-555555555555';
const UNIT = '99999999-2222-4333-8444-555555555555';
const DIR = 'dddddddd-2222-4333-8444-555555555555';

const STORED = { rows: [{ id: '7', occurred_at: new Date('2026-10-05T10:00:00.000Z') }], rowCount: 1 };
const DUPLICATE = { rows: [], rowCount: 0 };

const fakeTx = (result: unknown = STORED) => ({ query: vi.fn(async (..._a: unknown[]) => result as never) });

const exportEvent = (over: Record<string, unknown> = {}) =>
  ({ type: 'export.download', actorUserId: 'user-1', entityId: UUID, details: { format: 'pdf' }, ...over }) as AuditEventInput;
const clientEvent = (over: Record<string, unknown> = {}) =>
  ({ type: 'meeting.recording_start', source: 'client', actorUserId: 'user-1', entityId: UUID, details: {}, ...over }) as AuditEventInput;
const fail = (code: string) => ({ ok: false, code });

/** Insert parameters by column name, from the recorded query call. */
function params(tx: { query: { mock: { calls: unknown[][] } } }): Record<string, unknown> {
  const sql = String(tx.query.mock.calls[0][0]);
  const cols = /\(([^)]+)\)\s*VALUES/.exec(sql)![1].split(',').map((c) => c.trim());
  const values = tx.query.mock.calls[0][1] as unknown[];
  return Object.fromEntries(cols.map((c, i) => [c, values[i]]));
}

/** Records one export event on a fresh fake transaction and returns the insert parameters. */
async function stored(opts: Parameters<typeof recordEvent>[1] = {}, event = exportEvent()) {
  const tx = fakeTx();
  await recordEvent(event, { ...opts, tx });
  return params(tx);
}

let warn: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.results = [];
  h.dbError = null;
  h.selects = 0;
  h.poolQuery.mockReset();
  h.poolQuery.mockResolvedValue(STORED);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('recordEvent with a transaction (throws)', () => {
  it('inserts on the given transaction, not on the pool, with the secondary type defaulted', async () => {
    const tx = fakeTx();
    // Omitted secondaryEntityType: the first allowed one (org_unit for a central template).
    const event = { type: 'central_template.update', actorUserId: 'u1', entityId: UUID, secondaryEntityId: UNIT, details: { version: 2, changedFields: ['prompt'] } };
    expect(await recordEvent(event as never, { tx })).toEqual({ status: 'stored' });
    expect(h.poolQuery).not.toHaveBeenCalled();
    expect(params(tx)).toMatchObject({
      source: 'server',
      event_type: 'central_template.update',
      outcome: 'success',
      actor_user_id: 'u1',
      entity_type: 'central_template',
      entity_id: UUID,
      secondary_entity_type: 'org_unit',
      secondary_entity_id: UNIT,
      details: JSON.stringify({ version: 2, changedFields: ['prompt'] }),
    });
  });

  it('throws AuditWriteError for an invalid event and propagates a database error, so the change rolls back', async () => {
    const tx = fakeTx();
    await expect(recordEvent(exportEvent({ details: { format: 'exe' } }), { tx })).rejects.toMatchObject({ name: 'AuditWriteError', code: 'invalid_details' });
    expect(tx.query).not.toHaveBeenCalled();
    const boom = Object.assign(new Error('relation "audit_events" does not exist'), { code: '42P01' });
    await expect(recordEvent(exportEvent(), { tx: { query: vi.fn().mockRejectedValue(boom) } })).rejects.toBe(boom);
  });

  it('fails closed when a tx option is given but is not a transaction (never a silent pool write)', async () => {
    await expect(recordEvent(exportEvent(), { tx: undefined })).rejects.toMatchObject({ name: 'AuditWriteError', code: 'invalid_tx' });
    await expect(recordEvent(exportEvent(), { tx: {} as never })).rejects.toMatchObject({ code: 'invalid_tx' });
    expect(h.poolQuery).not.toHaveBeenCalled();
  });
});

describe('recordEvent best-effort (never throws)', () => {
  it('writes on the pool and reports stored', async () => {
    expect(await recordEvent(exportEvent())).toEqual({ status: 'stored' });
    expect(h.poolQuery).toHaveBeenCalledOnce();
  });

  it('resolves dropped with only a code for an invalid event, garbage input or a database failure', async () => {
    expect(await recordEvent(exportEvent({ details: { format: 'exe' } }))).toEqual({ status: 'dropped', code: 'invalid_details' });
    for (const garbage of [{ type: 'meeting.title_changed' }, null, {}]) expect((await recordEvent(garbage as never)).status).toBe('dropped');
    expect(h.poolQuery).not.toHaveBeenCalled();
    h.poolQuery.mockRejectedValue(Object.assign(new Error('password authentication failed for user "x"'), { code: '28P01' }));
    expect(await recordEvent(exportEvent())).toEqual({ status: 'dropped', code: 'db_error_28P01' });
  });

  it('never prints the offending value, whichever field carried it', async () => {
    const LEAKS = ['Vi skal tale om sagen om Jensens barn.', 'jens@example.dk', 'https://teams.microsoft.com/x'];
    for (const leak of LEAKS) {
      await recordEvent(exportEvent({ details: { format: leak } }));
      await recordEvent(exportEvent({ details: { format: 'pdf', title: leak } }));
      await recordEvent(exportEvent({ entityId: leak }));
      await recordEvent(exportEvent({ actorUserId: leak }));
      await recordEvent(exportEvent({ entityType: leak }));
      await recordEvent({ type: leak } as never);
      await recordEvent(exportEvent(), { context: { requestId: leak } }); // unusable id: stored as null, not printed
      h.poolQuery.mockRejectedValueOnce(new Error(`insert failed for ${leak}`));
      await recordEvent(exportEvent());
    }
    const printed = JSON.stringify([...warn.mock.calls, ...stdout.mock.calls]);
    for (const leak of LEAKS) expect(printed).not.toContain(leak);
    expect(warn.mock.calls[0][0]).toBe('[audit] event dropped type=export.download code=invalid_details');
    expect(warn.mock.calls.map((c: unknown[]) => c[0])).toContain('[audit] event dropped type=unknown code=unknown_event_type');
  });
});

describe('validateEvent', () => {
  const central = { type: 'central_template.archive', actorUserId: 'u', entityId: UUID, details: { version: 1 } };
  const denied = { type: 'authz.denied', actorUserId: 'u', details: { required: 'access.manage', reason: 'out_of_scope' } };

  it.each([
    ['a non-uuid entity id', exportEvent({ entityId: 'meeting-1' }), 'invalid_entity_id'],
    ['a padded entity id', exportEvent({ entityId: `${UUID} ` }), 'invalid_entity_id'],
    ['a missing required entity id', { type: 'meeting.delete', source: 'client', actorUserId: 'u', details: {} }, 'entity_id_required'],
    ['a central template event without its id', { ...central, entityId: undefined }, 'entity_id_required'],
    ['an entity on an event without one', { type: 'auth.login', actorUserId: 'u', entityId: UUID, details: { method: 'password', provider: 'credential' } }, 'entity_not_allowed'],
    ['a wrong entity type', exportEvent({ entityType: 'user' }), 'invalid_entity_type'],
    ['a non-uuid secondary id', { ...central, secondaryEntityId: 'x1' }, 'invalid_secondary_entity_id'],
    ['a wrong secondary type', { ...central, secondaryEntityType: 'directory_user', secondaryEntityId: DIR }, 'invalid_secondary_entity_type'],
    ['a secondary entity on an event without one', exportEvent({ secondaryEntityId: DIR }), 'secondary_not_allowed'],
    ['authz.denied with a prose entity type', { ...denied, entityType: 'Org Unit', entityId: UNIT }, 'invalid_entity_type'],
    ['authz.denied with a non-uuid id', { ...denied, entityType: 'org_unit', entityId: 'u1' }, 'invalid_entity_id'],
    ['authz.denied with an id but no type', { ...denied, entityId: UNIT }, 'invalid_entity_type'],
    ['a server event claimed by the client', exportEvent({ source: 'client' }), 'source_not_allowed'],
    ['an unknown source', exportEvent({ source: 'bogus' }), 'source_not_allowed'],
    ['a meeting event claimed by the server', clientEvent({ source: 'server' }), 'source_not_allowed'],
    ['a client event without an actor', clientEvent({ actorUserId: null }), 'actor_required'],
    ['client delivery id on a server event', exportEvent({ clientEventId: UUID }), 'client_fields_not_allowed'],
    ['client time on a server event', exportEvent({ clientOccurredAt: new Date() }), 'client_fields_not_allowed'],
    ['an invalid client time', clientEvent({ clientOccurredAt: new Date('nope') }), 'invalid_client_time'],
    ['a non-uuid client event id', clientEvent({ clientEventId: 'abc' }), 'invalid_client_event_id'],
    ['an unknown outcome', exportEvent({ outcome: 'maybe' }), 'invalid_outcome'],
    ['free text in a detail list', { type: 'central_template.update', actorUserId: 'u1', entityId: UUID, details: { version: 2, changedFields: ['Ny prompt til alle'] } }, 'invalid_details'],
  ])('refuses %s', (_label, input, code) => {
    expect(validateEvent(input as AuditEventInput)).toEqual(fail(code));
  });

  it('normalises ids, defaults source, secondary type and outcome, and lets authz.denied name its entity type', () => {
    const ok = validateEvent(exportEvent({ entityId: UUID.toUpperCase() }));
    expect(ok.ok && [ok.value.entityId, ok.value.source]).toEqual([UUID, 'server']);
    const secondary = validateEvent({ ...central, secondaryEntityId: DIR } as never);
    expect(secondary.ok && secondary.value.secondaryEntityType).toBe('org_unit');
    const multi = validateEvent({ type: 'minutes.generate', actorUserId: 'u', secondaryEntityId: DIR, details: { templateSource: 'personal', userInstruction: false, durationMs: 1, segmentCount: 1 } } as never);
    expect(multi.ok && multi.value.secondaryEntityType).toBe('template');
    const d = validateEvent({ ...denied, entityType: 'org_unit', entityId: UNIT } as never);
    expect(d.ok && d.value.outcome).toBe('denied');
    const failed = validateEvent({ type: 'auth.login_failed', details: { reason: 'invalid_credentials' } } as never);
    expect(failed.ok && failed.value.outcome).toBe('error');
    const override = validateEvent({ type: 'auth.login_failed', outcome: 'denied', details: { reason: 'rate_limited' } } as never);
    expect(override.ok && override.value.outcome).toBe('denied');
    // A failed personal-template write may have no id yet.
    expect(validateEvent({ type: 'template.create', outcome: 'error', actorUserId: 'u' } as never).ok).toBe(true);
    expect(validateEvent(clientEvent({ clientEventId: UUID, clientOccurredAt: new Date() })).ok).toBe(true);
  });
});

describe('checkDetailsShape (the central content guard)', () => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(60)]));
  it.each([
    [{ a: 'b_c.d:e-f', n: 3.5, t: true, z: null, list: ['x', 'y', 2] }, null],
    [{ list: Array.from({ length: 32 }, () => 'a') }, null],
    [{ a: 'Vi skal tale om sagen om Jensens barn.' }, 'details_string'],
    [{ a: 'a'.repeat(65) }, 'details_string'],
    [{ a: '' }, 'details_string'],
    [{ a: 'jens@example.dk' }, 'details_string'],
    [{ list: ['ok', 'not ok'] }, 'details_string'],
    [{ o: { x: 1 } }, 'details_depth'],
    [{ list: [['x']] }, 'details_depth'],
    [{ list: Array.from({ length: 33 }, () => 'a') }, 'details_array_too_long'],
    [many, 'details_too_large'],
    [null, 'details_not_object'],
    [[], 'details_not_object'],
    [{ a: Infinity }, 'details_number'],
    [{ 'a b': 1 }, 'details_key'],
  ])('%j -> %s', (details, code) => {
    expect(checkDetailsShape(details)).toBe(code);
  });
});

describe('actor snapshot', () => {
  const OTHER_UNIT = 'aaaaaaaa-0000-4000-8000-000000000001';
  const lookup = (user: unknown[], units?: unknown[]) => (h.results = units === undefined ? [user] : [user, units]);

  it.each([
    ['the unit flagged primary', [{ orgUnitUuid: OTHER_UNIT, isPrimary: false }, { orgUnitUuid: UNIT, isPrimary: true }], UNIT],
    ['the only unit when none is primary', [{ orgUnitUuid: UNIT, isPrimary: false }], UNIT],
    ['no unit for several and none primary', [{ orgUnitUuid: UNIT, isPrimary: false }, { orgUnitUuid: OTHER_UNIT, isPrimary: false }], null],
    ['no unit for several primaries', [{ orgUnitUuid: UNIT, isPrimary: true }, { orgUnitUuid: OTHER_UNIT, isPrimary: true }], null],
  ])('stores the name and %s', async (_label, units, unit) => {
    lookup([{ name: 'Mette Hansen', directoryUuid: DIR }], units);
    expect(await stored()).toMatchObject({ actor_name: 'Mette Hansen', actor_org_unit_uuid: unit });
  });

  it('keeps the name without a directory row, nothing when the user is gone, and looks nothing up without an actor', async () => {
    lookup([{ name: 'Solo', directoryUuid: null }]);
    expect(await stored()).toMatchObject({ actor_name: 'Solo', actor_org_unit_uuid: null });
    expect(h.selects).toBe(1);
    lookup([]);
    expect(await stored()).toMatchObject({ actor_user_id: 'user-1', actor_name: null });
    h.selects = 0;
    expect(await stored({}, { type: 'audit.prune', source: 'system', details: { deletedCount: 1, olderThanDays: 30 } } as never)).toMatchObject({ actor_user_id: null, actor_name: null });
    expect(h.selects).toBe(0);
  });

  it('still stores the event, without a snapshot, when the lookup fails', async () => {
    h.dbError = Object.assign(new Error('connection to "secret-host" refused'), { code: 'ECONNREFUSED' });
    expect(await stored()).toMatchObject({ actor_name: null, actor_org_unit_uuid: null });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-host');
  });
});

describe('request context columns', () => {
  const ctx = { ip: '203.0.113.9', userAgent: 'Mozilla/5.0 (X11)', requestId: 'req-1' };

  it('stores ip, user agent and request id; AUDIT_STORE_IP=false stores no ip', async () => {
    expect(await stored({ context: ctx })).toMatchObject({ ip_address: '203.0.113.9', user_agent: 'Mozilla/5.0 (X11)', request_id: 'req-1' });
    vi.stubEnv('AUDIT_STORE_IP', 'false');
    expect(await stored({ context: ctx })).toMatchObject({ ip_address: null, user_agent: 'Mozilla/5.0 (X11)', request_id: 'req-1' });
  });

  it('stores only real ip addresses, truncates the user agent to 255 and drops unsafe request ids', async () => {
    const p = await stored({ context: { ip: 'not an ip', userAgent: `${'x'.repeat(300)}\n`, requestId: 'has spaces' } });
    expect(p.ip_address).toBeNull();
    expect(String(p.user_agent)).toHaveLength(255);
    expect(p.request_id).toBeNull();
  });

  it('recordServerEvent takes them from the request, and stores the event without them when the headers are unusable', async () => {
    const headers = new Headers({ 'x-forwarded-for': '198.51.100.7, 10.0.0.1', 'user-agent': 'UA/1', 'x-request-id': 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
    let tx = fakeTx();
    await recordServerEvent({ headers }, exportEvent(), { tx });
    expect(params(tx)).toMatchObject({ ip_address: '198.51.100.7', user_agent: 'UA/1', request_id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
    tx = fakeTx();
    const broken = { headers: { get: () => { throw new Error('header boom: secret'); } } };
    await expect(recordServerEvent(broken, exportEvent(), { tx })).resolves.toMatchObject({ status: 'stored' });
    expect(params(tx)).toMatchObject({ ip_address: null, user_agent: null, request_id: null });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

describe('stdout mirror', () => {
  const lines = () => stdout.mock.calls.map((c: unknown[]) => String(c[0]));

  it('prints one JSON line with the stored row and nothing extra, only when AUDIT_STDOUT=true', async () => {
    await recordEvent(exportEvent(), { tx: fakeTx() });
    expect(stdout).not.toHaveBeenCalled();
    vi.stubEnv('AUDIT_STDOUT', 'true');
    const row = await stored({ context: { ip: '203.0.113.9', userAgent: 'UA', requestId: 'r1' } });
    expect(lines()).toHaveLength(1);
    expect(lines()[0].endsWith('\n')).toBe(true);
    expect(JSON.parse(lines()[0])).toEqual({ id: '7', occurred_at: '2026-10-05T10:00:00.000Z', ...row, details: { format: 'pdf' } });
    expect(row).toMatchObject({ ip_address: '203.0.113.9', entity_id: UUID, client_event_id: null, client_occurred_at: null });
  });

  it('honours AUDIT_STORE_IP=false and prints neither dropped events nor duplicates', async () => {
    vi.stubEnv('AUDIT_STDOUT', 'true');
    vi.stubEnv('AUDIT_STORE_IP', 'false');
    await recordEvent(exportEvent(), { tx: fakeTx(), context: { ip: '203.0.113.9' } });
    expect(JSON.parse(lines()[0]).ip_address).toBeNull();
    await recordEvent(exportEvent({ details: { format: 'exe' } }));
    expect(await recordEvent(clientEvent({ clientEventId: UUID }), { tx: fakeTx(DUPLICATE) })).toEqual({ status: 'duplicate' });
    expect(lines()).toHaveLength(1);
  });
});

// Compile-time checks (tsc --noEmit): details are typed per event type.
export function typeChecks() {
  void recordEvent({ type: 'export.download', details: { format: 'pdf' } });
  // @ts-expect-error format must be one of pdf | docx | md
  void recordEvent({ type: 'export.download', details: { format: 'exe' } });
  // @ts-expect-error unknown event type
  void recordEvent({ type: 'meeting.title_changed' });
  // @ts-expect-error unknown detail key
  void recordEvent({ type: 'export.download', details: { format: 'pdf', title: 'x' } });
  // @ts-expect-error required details missing
  void recordEvent({ type: 'minutes.generate' });
}
