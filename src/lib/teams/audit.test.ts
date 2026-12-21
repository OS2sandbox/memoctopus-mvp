import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordEvent: vi.fn(),
  recordServerEvent: vi.fn(),
}));

import { recordEvent, recordServerEvent, validateEvent } from '@/lib/audit/record';
import type { AuditEventInput } from '@/lib/audit/events';
import {
  recordTeamsArtifactsFetch,
  recordTeamsRecordingDelete,
  recordTeamsRegister,
  recordTeamsStashDelete,
  recordTeamsUnregister,
} from './audit';

const mockEvent = vi.mocked(recordEvent);
const mockServerEvent = vi.mocked(recordServerEvent);

const MEETING = '11111111-2222-4333-8444-555555555555';
const REQ = { headers: new Headers({ 'user-agent': 'test' }) };

/** The event the last call wrote, which must also pass the real catalogue validation. */
function sent(): Record<string, unknown> {
  const server = mockServerEvent.mock.calls.at(-1);
  const event = (server ? server[1] : mockEvent.mock.calls.at(-1)![0]) as unknown as Record<string, unknown>;
  if (server) expect(server[0]).toBe(REQ);
  expect(validateEvent(event as unknown as AuditEventInput)).toMatchObject({ ok: true });
  vi.clearAllMocks();
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEvent.mockResolvedValue({ status: 'stored' });
  mockServerEvent.mockResolvedValue({ status: 'stored' });
});

describe('Teams audit events', () => {
  it('register / unregister are server events of the person; a non-UUID meeting id is no entity', async () => {
    await recordTeamsRegister(REQ, { userId: 'u1', meetingId: MEETING, outcome: 'success', armed: true, isOrganizer: true, armResult: 'armed' });
    expect(sent()).toEqual({ type: 'teams.meeting_register', actorUserId: 'u1', outcome: 'success', entityId: MEETING, details: { armed: true, isOrganizer: true, armResult: 'armed' } });
    await recordTeamsRegister(REQ, { userId: 'u1', meetingId: 'meeting-1', outcome: 'error', code: 'unavailable' });
    expect(sent()).toEqual({ type: 'teams.meeting_register', actorUserId: 'u1', outcome: 'error', details: { code: 'unavailable' } });
    await recordTeamsUnregister(REQ, { userId: 'u1', meetingId: MEETING, disarmed: true });
    expect(sent()).toMatchObject({ type: 'teams.meeting_unregister', outcome: 'success', details: { disarmed: true } });
    await recordTeamsUnregister(REQ, { userId: 'u1', meetingId: MEETING, disarmed: false, code: 'forbidden' });
    expect(sent()).toMatchObject({ outcome: 'error', details: { disarmed: false, code: 'forbidden' } });
  });

  it('register / unregister by the invite mailbox are the system acting for the organizer, marked invite', async () => {
    await recordTeamsRegister('invite', { userId: 'u1', meetingId: MEETING, outcome: 'success', armed: true, isOrganizer: true, armResult: 'armed' });
    expect(mockServerEvent).not.toHaveBeenCalled();
    expect(sent()).toEqual({
      type: 'teams.meeting_register',
      source: 'system',
      actorUserId: 'u1',
      outcome: 'success',
      entityId: MEETING,
      details: { armed: true, isOrganizer: true, armResult: 'armed', trigger: 'invite' },
    });
    await recordTeamsUnregister('invite', { userId: 'u1', meetingId: MEETING, disarmed: true });
    expect(mockServerEvent).not.toHaveBeenCalled();
    expect(sent()).toEqual({
      type: 'teams.meeting_unregister',
      source: 'system',
      actorUserId: 'u1',
      outcome: 'success',
      entityId: MEETING,
      details: { disarmed: true, trigger: 'invite' },
    });
  });

  it('a fetch by the poller is the system acting for the owner; a person pressing the button is the server', async () => {
    await recordTeamsArtifactsFetch({ userId: 'u1', meetingId: MEETING, trigger: 'poller', result: 'ready', transcript: true, recording: true });
    expect(sent()).toEqual({
      type: 'teams.artifacts_fetch',
      source: 'system',
      actorUserId: 'u1',
      outcome: 'success',
      entityId: MEETING,
      details: { trigger: 'poller', result: 'ready', transcript: true, recording: true },
    });
    await recordTeamsArtifactsFetch({ userId: 'u1', meetingId: MEETING, trigger: 'manual', result: 'failed', transcript: false, recording: false, code: 'http_502' });
    expect(sent()).toMatchObject({ source: 'server', outcome: 'error', details: { trigger: 'manual', result: 'failed', code: 'http_502' } });
  });

  it('a recording delete is a system event and only a failed one is an error', async () => {
    await recordTeamsRecordingDelete({ userId: 'u1', meetingId: MEETING, status: 'recycled' });
    expect(sent()).toEqual({ type: 'teams.recording_delete', source: 'system', actorUserId: 'u1', outcome: 'success', entityId: MEETING, details: { status: 'recycled' } });
    await recordTeamsRecordingDelete({ userId: 'u1', meetingId: MEETING, status: 'failed' });
    expect(sent()).toMatchObject({ outcome: 'error', details: { status: 'failed' } });
  });

  it('a stash hand-off is the server acting for the person; the sweep is the system, with the owner when known', async () => {
    await recordTeamsStashDelete({ trigger: 'handoff', meetingId: MEETING, userId: 'u1' });
    expect(sent()).toEqual({ type: 'teams.stash_delete', source: 'server', actorUserId: 'u1', entityId: MEETING, details: { trigger: 'handoff' } });
    await recordTeamsStashDelete({ trigger: 'ttl', meetingId: MEETING, userId: null });
    expect(sent()).toEqual({ type: 'teams.stash_delete', source: 'system', entityId: MEETING, details: { trigger: 'ttl' } });
    await recordTeamsStashDelete({ trigger: 'ttl', meetingId: 'not-a-uuid', userId: 'u1', failed: true });
    expect(sent()).toEqual({ type: 'teams.stash_delete', source: 'system', actorUserId: 'u1', outcome: 'error', details: { trigger: 'ttl' } });
  });

  it('never breaks the flow: a rejecting or throwing write is swallowed and a slow one is waited for at most ~2 s', async () => {
    mockEvent.mockRejectedValue(new Error('db down'));
    mockServerEvent.mockImplementation(() => {
      throw new Error('headers unreadable');
    });
    await expect(recordTeamsStashDelete({ trigger: 'ttl', meetingId: MEETING })).resolves.toBeUndefined();
    await expect(recordTeamsUnregister(REQ, { userId: 'u1', meetingId: MEETING, disarmed: true })).resolves.toBeUndefined();

    vi.useFakeTimers();
    try {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockEvent.mockReturnValue(new Promise(() => {}));
      let done = false;
      const p = recordTeamsRecordingDelete({ userId: 'u1', meetingId: MEETING, status: 'deleted' }).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(2_100);
      await p;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
