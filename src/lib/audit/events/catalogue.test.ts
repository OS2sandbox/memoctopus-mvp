// The heart of the "no content" guarantee. Every event type and every
// string-typed field in its details schema is fed transcript-like text, an over
// long string, an email, a URL and a file name, at the catalogue level and
// through validateEvent / recordEvent, and must be rejected.
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const poolQuery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ db: {}, pool: { query: poolQuery, connect: vi.fn() } }));

import { AuditWriteError, recordEvent, validateEvent } from '../record';
import { EVENT_CATALOGUE, EVENT_TYPES, type AuditEventInput, type EventType } from './index';
import { aiEvents } from './ai';
import { auditEvents } from './audit';
import { authEvents } from './auth';
import { centralTemplateEvents } from './central-template';
import { integrationEvents } from './integration';
import { meetingEvents } from './meeting';
import { systemEvents } from './system';
import { teamsEvents } from './teams';
import { templateEvents } from './template';
import { CODE_RE } from './types';

const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const BAD_STRINGS: Record<string, string> = {
  transcript: 'Vi skal tale om sagen om Jensens barn.',
  tooLong: 'a'.repeat(65),
  email: 'jens.jensen@example.dk',
  url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting',
  fileName: 'Møde referat 2026.docx',
};

type Def = { _def: { typeName: string; [k: string]: unknown } } & z.ZodTypeAny;

function unwrap(s: z.ZodTypeAny): z.ZodTypeAny {
  let cur = s as Def;
  while (['ZodOptional', 'ZodNullable', 'ZodDefault'].includes(cur._def.typeName)) {
    cur = cur._def.innerType as Def;
  }
  return cur;
}

interface Leaf {
  key: string;
  inArray: boolean;
  schema: z.ZodTypeAny;
  kind: 'string' | 'enum' | 'other';
}

function leaves(details: z.ZodTypeAny): Leaf[] {
  const obj = unwrap(details) as unknown as z.ZodObject<z.ZodRawShape>;
  expect(obj._def.typeName).toBe('ZodObject');
  return Object.entries(obj.shape).map(([key, raw]) => {
    let s = unwrap(raw);
    const inArray = (s as Def)._def.typeName === 'ZodArray';
    if (inArray) s = unwrap((s as Def)._def.type as z.ZodTypeAny);
    const t = (s as Def)._def.typeName;
    const kind = t === 'ZodString' ? 'string' : t === 'ZodEnum' ? 'enum' : 'other';
    return { key, inArray, schema: s, kind };
  });
}

/** A value that the leaf's schema accepts (verified by the tests that use it). */
function sampleOf(s: z.ZodTypeAny): unknown {
  const inner = unwrap(s) as Def;
  switch (inner._def.typeName) {
    case 'ZodString': {
      const checks = (inner._def.checks as Array<{ kind: string }>) ?? [];
      if (checks.some((c) => c.kind === 'uuid')) return UUID_A;
      const ok = ['sample_code', '0123456789abcdef', '0123456789abcdef0123456789abcdef'].find((c) => inner.safeParse(c).success);
      if (!ok) throw new Error('no sample string for a regex-constrained field');
      return ok;
    }
    case 'ZodEnum':
      return (inner._def.values as string[])[0];
    case 'ZodNumber':
      return 1;
    case 'ZodBoolean':
      return true;
    case 'ZodArray':
      return [sampleOf(inner._def.type as z.ZodTypeAny)];
    default:
      throw new Error(`no sample for ${inner._def.typeName}`);
  }
}

function fullDetails(type: EventType): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const l of leaves(EVENT_CATALOGUE[type].details)) {
    const obj = unwrap(EVENT_CATALOGUE[type].details) as unknown as z.ZodObject<z.ZodRawShape>;
    out[l.key] = sampleOf(obj.shape[l.key]);
  }
  return out;
}

/** A minimal event that is valid for the type, with `details` as given. */
function eventFor(type: EventType, details: unknown): AuditEventInput {
  const def = EVENT_CATALOGUE[type];
  const e: Record<string, unknown> = {
    type,
    source: def.sources[0],
    actorUserId: 'user-1',
    details,
  };
  if (def.entityType !== null) {
    e.entityId = UUID_A;
  }
  if ('anyEntityType' in def && def.anyEntityType) e.entityType = 'org_unit';
  return e as unknown as AuditEventInput;
}

describe('catalogue structure', () => {
  it('is exactly the action set: what people did and which runs happened, never content or pipeline steps', () => {
    expect([...EVENT_TYPES].sort()).toEqual(
      [
        'auth.login', 'auth.login_failed', 'authz.denied',
        'template.create', 'template.update', 'template.delete',
        'central_template.create', 'central_template.update', 'central_template.retarget', 'central_template.archive', 'central_template.restore',
        'audio.upload', 'minutes.generate', 'export.download',
        'teams.meeting_register', 'teams.meeting_unregister', 'teams.artifacts_fetch', 'teams.recording_delete', 'teams.stash_delete',
        'meeting.delete', 'meeting.transcript_delete', 'meeting.audio_delete',
        'meeting.minutes_view', 'meeting.transcript_view', 'meeting.audio_play',
        'meeting.recording_start', 'meeting.recording_pause', 'meeting.recording_resume', 'meeting.recording_stop',
        'meeting.minutes_save', 'meeting.transcript_edit', 'meeting.metadata_edit', 'meeting.minutes_version', 'meeting.minutes_version_prune',
        'system.config_changed',
        'integration.sync_run',
        'audit.export', 'audit.prune', 'audit.events_dropped',
      ].sort(),
    );
  });

  it('has no event type defined in two domain files (a spread would silently override)', () => {
    const files = [authEvents, templateEvents, centralTemplateEvents, aiEvents, teamsEvents, meetingEvents, systemEvents, integrationEvents, auditEvents];
    const all = files.flatMap((f) => Object.keys(f));
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(EVENT_TYPES.length);
  });

  it('is domain-scoped: each file only defines its own prefixes', () => {
    const prefixes = (f: object) => new Set(Object.keys(f).map((k) => k.split('.')[0]));
    expect([...prefixes(authEvents)].sort()).toEqual(['auth', 'authz']);
    expect([...prefixes(templateEvents)]).toEqual(['template']);
    expect([...prefixes(centralTemplateEvents)]).toEqual(['central_template']);
    expect([...prefixes(aiEvents)].sort()).toEqual(['audio', 'export', 'minutes']);
    expect([...prefixes(teamsEvents)]).toEqual(['teams']);
    expect([...prefixes(meetingEvents)]).toEqual(['meeting']);
    expect([...prefixes(systemEvents)]).toEqual(['system']);
    expect([...prefixes(integrationEvents)]).toEqual(['integration']);
    expect([...prefixes(auditEvents)]).toEqual(['audit']);
  });

  it('allows the browser to report only meeting.*', () => {
    const clientTypes = EVENT_TYPES.filter((t) => (EVENT_CATALOGUE[t].sources as readonly string[]).includes('client'));
    // The one exception is the browser's report of events it lost (audit.events_dropped, reason
    // client_outbox): it does not go through the event list of the ingest route (whose type enum is
    // exactly meeting.*) but through its own strict field, see client-ingest.ts.
    expect([...clientTypes].sort()).toEqual([...Object.keys(meetingEvents), 'audit.events_dropped'].sort());
  });

  it('has no access.* events: rights and organisation changes are out of the log', () => {
    expect(EVENT_TYPES.filter((t) => t.startsWith('access.'))).toEqual([]);
  });

  it('keeps meeting.* client-only (they are self-reported)', () => {
    for (const t of Object.keys(meetingEvents) as EventType[]) {
      expect(EVENT_CATALOGUE[t].sources).toEqual(['client']);
    }
  });
});

describe('details schemas can only express codes, enums, numbers, booleans and uuids', () => {
  for (const type of EVENT_TYPES) {
    describe(type, () => {
      const def = EVENT_CATALOGUE[type];

      it('is a strict object that rejects unknown keys', () => {
        const full = fullDetails(type);
        expect(def.details.safeParse(full).success).toBe(true);
        expect(def.details.safeParse({ ...full, extra: 'code' }).success).toBe(false);
        expect(def.details.safeParse({ ...full, title: 'Budgetmøde' }).success).toBe(false);
        expect(validateEvent(eventFor(type, { ...full, extra: 'code' })).ok).toBe(false);
      });

      it('accepts a fully populated valid event (positive control)', () => {
        const res = validateEvent(eventFor(type, fullDetails(type)));
        expect(res).toMatchObject({ ok: true });
      });

      it('never uses an unconstrained string', () => {
        for (const l of leaves(def.details)) {
          if (l.kind !== 'string') continue;
          const checks = ((l.schema as Def)._def.checks as Array<{ kind: string; regex?: RegExp }>) ?? [];
          const constrained = checks.some((c) => c.kind === 'uuid' || (c.kind === 'regex' && c.regex));
          expect(constrained, `${type}.${l.key} is a bare z.string()`).toBe(true);
        }
      });

      for (const l of leaves(def.details)) {
        if (l.kind === 'other') continue;
        for (const [label, bad] of Object.entries(BAD_STRINGS)) {
          it(`rejects ${label} text in ${l.key}`, () => {
            const base = fullDetails(type);
            const poisoned = { ...base, [l.key]: l.inArray ? [bad] : bad };

            expect(def.details.safeParse(poisoned).success).toBe(false);
            expect(validateEvent(eventFor(type, poisoned)).ok).toBe(false);
          });
        }
      }
    });
  }

  it('rejects text through recordEvent (drop) and recordEvent with tx (throw), without writing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tx = { query: vi.fn() };
    let checked = 0;
    for (const type of EVENT_TYPES) {
      for (const l of leaves(EVENT_CATALOGUE[type].details)) {
        if (l.kind === 'other') continue;
        const poisoned = { ...fullDetails(type), [l.key]: l.inArray ? [BAD_STRINGS.transcript] : BAD_STRINGS.transcript };
        const event = eventFor(type, poisoned);
        const dropped = await recordEvent(event as never);
        expect(dropped.status).toBe('dropped');
        await expect(recordEvent(event as never, { tx })).rejects.toBeInstanceOf(AuditWriteError);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(20);
    expect(tx.query).not.toHaveBeenCalled();
    expect(poolQuery).not.toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain('Jensens');
    warn.mockRestore();
  });

  it('rejects the wrong primitive for number and boolean fields', () => {
    for (const type of EVENT_TYPES) {
      const obj = unwrap(EVENT_CATALOGUE[type].details) as unknown as z.ZodObject<z.ZodRawShape>;
      for (const [key, raw] of Object.entries(obj.shape)) {
        const t = (unwrap(raw) as Def)._def.typeName;
        if (t !== 'ZodNumber' && t !== 'ZodBoolean') continue;
        const poisoned = { ...fullDetails(type), [key]: BAD_STRINGS.transcript };
        expect(EVENT_CATALOGUE[type].details.safeParse(poisoned).success, `${type}.${key}`).toBe(false);
      }
    }
  });

  it('only ever stores enum values and codes that satisfy the central code regex', () => {
    for (const type of EVENT_TYPES) {
      const res = validateEvent(eventFor(type, fullDetails(type)));
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      const strings = Object.values(res.value.details).flat().filter((v): v is string => typeof v === 'string');
      for (const s of strings) expect(CODE_RE.test(s), `${type}: ${s}`).toBe(true);
    }
  });
});

// Per-event rules beyond "no free text": closed values, sources, entities and the details the services write.
const ev = (type: string, details: unknown, extra: Record<string, unknown> = {}) => ({ type, actorUserId: 'u1', details, ...extra }) as unknown as AuditEventInput;
const ct = (type: string, details: unknown) => ev(type, details, { entityId: UUID_A, secondaryEntityId: UUID_B });
const mt = (type: string, details: unknown, extra: Record<string, unknown> = {}) => ev(type, details, { source: 'client', entityId: UUID_A, ...extra });
const tf = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  ev('teams.artifacts_fetch', { trigger: 'poller', result: 'ready', transcript: true, recording: false, ...over }, { source: 'system', ...extra });
const dropped = (over: Record<string, unknown>) => ev('audit.events_dropped', { reason: 'daily_cap', count: 3 }, { source: 'system', ...over });
const upload = { channel: 'batch', bytes: 120_000, durationMs: 4200, outcomeCode: 'http_503' };
const gen = { templateSource: 'none', durationMs: 5, segmentCount: 1 };
const fp = '0123456789abcdef';

describe('per-event rules', () => {
  it.each([
    // central templates: counts and field names only, a version of at least 1, the entity required
    ['central_template.create', ct('central_template.create', { version: 1, targetCount: 3, principalTargetCount: 2 }), true],
    ['an org-wide template without secondary entity', ev('central_template.create', { version: 1, targetCount: 0, principalTargetCount: 1 }, { entityId: UUID_A }), true],
    ['central_template.update', ct('central_template.update', { version: 2, changedFields: ['prompt', 'allowUserInstruction', 'targets', 'principalTargets'] }), true],
    ['central_template.retarget', ct('central_template.retarget', { version: 3, targetCount: 0, principalTargetCount: 4 }), true],
    ['central_template.restore', ct('central_template.restore', { version: 5 }), true],
    ['named principal targets', ct('central_template.create', { version: 1, targetCount: 0, principalTargets: ['sagsbehandler'] }), false],
    ['a negative principal count', ct('central_template.create', { version: 1, targetCount: 0, principalTargetCount: -1 }), false],
    ['changeNote as a changed field', ct('central_template.update', { version: 2, changedFields: ['changeNote'] }), false],
    ['a change note', ct('central_template.update', { version: 2, changedFields: ['prompt'], changeNote: 'Rettet' }), false],
    ['version 0', ct('central_template.archive', { version: 0 }), false],
    ['no entity id', ev('central_template.archive', { version: 1 }), false],
    // personal templates: whether a note was written, never the note
    ['template.update with hasChangeNote', mt('template.update', { changedFields: ['prompt'], hasChangeNote: true }, { source: undefined }), true],
    ['template.update with a note as hasChangeNote', mt('template.update', { changedFields: ['prompt'], hasChangeNote: 'Rettede' }, { source: undefined }), false],
    ['template.update without hasChangeNote', mt('template.update', { changedFields: ['prompt'] }, { source: undefined }), false],
    // meeting events reported by the browser
    ...[
      ['meeting.minutes_view', {}],
      ['meeting.recording_start', {}],
      ['meeting.minutes_save', {}],
      ['meeting.transcript_edit', {}],
      ['meeting.minutes_version', { versionNumber: 3, action: 'restore' }],
      ['meeting.minutes_version', { versionNumber: 4, action: 'snapshot' }],
      ['meeting.minutes_version', { versionNumber: 5, action: 'generate' }],
      ['meeting.minutes_version_prune', { prunedCount: 1 }],
      ['meeting.metadata_edit', { field: 'participants', count: 4 }],
      ['meeting.metadata_edit', { field: 'speakers' }],
      ['meeting.metadata_edit', { field: 'title' }],
      ['meeting.metadata_edit', { field: 'recorded_at' }],
      ['meeting.delete', { trigger: 'auto_leave' }],
      ['meeting.delete', {}],
      ['meeting.audio_delete', { trigger: 'auto_pagehide' }],
      ['meeting.audio_delete', { trigger: 'auto_empty' }],
    ].map(([type, details]) => [`${type} ${JSON.stringify(details)}`, mt(type as string, details), true] as const),
    ...[
      ['meeting.minutes_version', { versionNumber: 3 }],
      ['meeting.minutes_version', { versionNumber: 3, action: 'view' }],
      ['meeting.minutes_version_prune', { prunedCount: 0 }],
      ['meeting.metadata_edit', { field: 'participants', count: 2, names: ['Jens'] }],
      ['meeting.metadata_edit', { field: 'name' }],
      ['meeting.metadata_edit', { field: 'title', value: 'Sag om Jensen' }],
      ['meeting.transcript_edit', { text: 'x' }],
      ['meeting.audio_delete', { trigger: 'ttl' }],
    ].map(([type, details]) => [`${type} ${JSON.stringify(details)}`, mt(type as string, details), false] as const),
    // AI: server source only, sizes and codes only; whether an instruction took part, never what it said
    ...['batch', 'upload', 'live'].map((channel) => [`audio.upload ${channel}`, ev('audio.upload', { ...upload, channel }, { outcome: 'error', entityId: UUID_A }), true] as const),
    ['audio.upload diarize (a pipeline step)', ev('audio.upload', { ...upload, channel: 'diarize' }), false],
    ['audio.upload from the system', ev('audio.upload', upload, { source: 'system' }), false],
    ['audio.upload from the browser', ev('audio.upload', upload, { source: 'client' }), false],
    ['minutes.generate with userInstruction', ev('minutes.generate', { ...gen, userInstruction: true }), true],
    ['minutes.generate without userInstruction', ev('minutes.generate', gen), false],
    ['minutes.generate with templateVersion 0', ev('minutes.generate', { ...gen, userInstruction: false, templateSource: 'central', templateVersion: 0 }), false],
    // audit, authz, system and auth
    ...['daily_cap', 'rate_limit', 'client_outbox'].map((reason) => [`events_dropped ${reason}`, dropped({ details: { reason, count: 1 } }), true] as const),
    ['events_dropped client_outbox from the browser', dropped({ source: 'client', details: { reason: 'client_outbox', count: 2 } }), true],
    ['events_dropped from the server', dropped({ source: 'server' }), false],
    ['events_dropped for a removed reason', dropped({ details: { reason: 'throttle', count: 1 } }), false],
    ['events_dropped with count 0', dropped({ details: { reason: 'daily_cap', count: 0 } }), false],
    ['events_dropped with an entity', dropped({ entityId: UUID_A }), false],
    ['authz.denied burst summary', ev('authz.denied', { required: 'teams.meeting_owner', reason: 'burst_summary', droppedCount: 40 }), true],
    ['authz.denied droppedCount 0', ev('authz.denied', { required: 'x', reason: 'y', droppedCount: 0 }), false],
    ['config_changed naming settings', ev('system.config_changed', { fingerprint: fp, changed: true, changedKeys: ['ACCESS_SOURCE', 'HVISKE_URL'] }, { source: 'system' }), true],
    ['config_changed with a value', ev('system.config_changed', { fingerprint: fp, changed: true, changedKeys: ['ACCESS_SOURCE=local'] }, { source: 'system' }), false],
    ['config_changed with 33 keys', ev('system.config_changed', { fingerprint: fp, changed: true, changedKeys: Array.from({ length: 33 }, (_, i) => `K_${i}`) }, { source: 'system' }), false],
    ['config_changed without a hash', ev('system.config_changed', { fingerprint: 'not-a-hash', changed: true }, { source: 'system' }), false],
    ...['password', 'oidc', 'microsoft', 'saml', 'unknown'].flatMap((method) => [
      [`auth.login ${method}`, ev('auth.login', { method, provider: 'kommune' }), true] as const,
      [`auth.login_failed ${method}`, ev('auth.login_failed', { reason: 'oauth_error', method, provider: 'kommune' }), true] as const,
    ]),
    ['auth.login ldap', ev('auth.login', { method: 'ldap', provider: 'x' }), false],
    ['auth.login with roles', ev('auth.login', { method: 'saml', provider: 'x', roles: ['admin'] }), false],
    ['auth.login_failed burst summary', ev('auth.login_failed', { reason: 'burst_summary', droppedCount: 140 }), true],
    ['auth.login_failed burst of 0', ev('auth.login_failed', { reason: 'burst_summary', droppedCount: 0 }), false],
    // teams: closed enums and booleans, an optional meeting id that must be a UUID
    ['teams register', ev('teams.meeting_register', { armed: true, isOrganizer: true, armResult: 'armed' }, { entityId: UUID_A }), true],
    ['teams register failure with a code only', ev('teams.meeting_register', { code: 'forbidden' }, { outcome: 'error' }), true],
    ['teams register with a padded armResult', ev('teams.meeting_register', { armed: true, armResult: 'armed_in_progress ' }), false],
    ['teams register with a subject', ev('teams.meeting_register', { armed: true, subject: 'Budgetmøde' }), false],
    ['teams register with a non-UUID id', ev('teams.meeting_register', { armed: true }, { entityId: 'not-a-uuid' }), false],
    ['teams register from the browser', ev('teams.meeting_register', { armed: true }, { source: 'client' }), false],
    ['teams unregister failure', ev('teams.meeting_unregister', { disarmed: false, code: 'unavailable' }, { outcome: 'error' }), true],
    ['teams unregister without details', ev('teams.meeting_unregister', {}), false],
    ['teams fetch by the poller', tf(), true],
    ['teams fetch failed, manual', tf({ trigger: 'manual', result: 'failed', code: 'http_502' }, { source: 'server', outcome: 'error' }), true],
    ['teams fetch recollect', tf({ trigger: 'recollect' }), false],
    ['teams fetch pending', tf({ result: 'pending' }), false],
    ['teams fetch from the browser', tf({}, { source: 'client' }), false],
    ...['deleted', 'recycled', 'not_found', 'failed'].map((status) => [`teams recording_delete ${status}`, ev('teams.recording_delete', { status }, { source: 'system' }), true] as const),
    ['teams recording_delete pending', ev('teams.recording_delete', { status: 'pending' }, { source: 'system' }), false],
    ['teams recording_delete by the server', ev('teams.recording_delete', { status: 'deleted' }, { source: 'server' }), false],
    ['teams stash_delete handoff', ev('teams.stash_delete', { trigger: 'handoff' }, { source: 'server' }), true],
    ['teams stash_delete by the user', ev('teams.stash_delete', { trigger: 'user' }), false],
  ] as const)('%s -> %s', (_label, event, ok) => {
    expect(validateEvent(event).ok).toBe(ok);
  });

  it('fills in entity types and sources, and names the refusal code', () => {
    const value = (e: AuditEventInput) => {
      const res = validateEvent(e);
      if (!res.ok) throw new Error(res.code);
      return res.value;
    };
    expect(value(ct('central_template.archive', { version: 4 }))).toMatchObject({ entityType: 'central_template', secondaryEntityType: 'org_unit' });
    expect(value(mt('meeting.delete', { trigger: 'user' })).entityType).toBe('meeting');
    const details = { templateSource: 'central', templateVersion: 7, userInstruction: false, durationMs: 10, segmentCount: 2 };
    expect(value(ev('minutes.generate', details, { secondaryEntityId: UUID_B, secondaryEntityType: 'central_template' })).secondaryEntityType).toBe('central_template');
    // A caller that names no type still gets the personal 'template' (existing call sites).
    expect(value(ev('minutes.generate', { ...details, templateSource: 'personal', templateVersion: undefined }, { secondaryEntityId: UUID_B })).secondaryEntityType).toBe('template');
    // The stash delete defaults to the system source (the TTL sweep); so does config_changed.
    expect(value(ev('teams.stash_delete', { trigger: 'ttl' }, { actorUserId: null, entityId: UUID_A })).source).toBe('system');
    expect(value(ev('system.config_changed', { fingerprint: fp, changed: true }, { actorUserId: undefined })).source).toBe('system');
    expect(validateEvent(ev('system.config_changed', { fingerprint: fp, changed: true }, { source: 'server' }))).toEqual({ ok: false, code: 'source_not_allowed' });
    expect(validateEvent(ev('central_template.archive', { version: 1 }, { actorUserId: undefined }))).toEqual({ ok: false, code: 'entity_id_required' });
  });
});
