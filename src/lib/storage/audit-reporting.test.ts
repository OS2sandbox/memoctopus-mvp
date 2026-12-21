// Which storage operations report a client audit event, with what details, and that none of
// them ever carries content. The reporter and the database are faked; the storage functions
// under test are the real ones.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MinutesContent, TranscriptSegment } from '@/types';
import { validateEvent } from '@/lib/audit/record';
import { reportAuditEvent } from '@/lib/audit/client';
import type { AuditEventInput } from '@/lib/audit/events';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  stores: {} as Record<string, Map<string, Row>>,
  report: vi.fn(),
  failPut: false,
  failDelete: false,
}));

function fakeDb() {
  const s = h.stores;
  const byMeeting = (store: string, meetingId: string) => [...s[store].values()].filter((v) => v.meetingId === meetingId);
  const storeApi = (name: string) => ({
    delete: async (k: string) => {
      if (h.failDelete) throw new Error('delete failed');
      s[name].delete(k);
    },
    index: () => ({
      getAll: async (q: string) => byMeeting(name, q),
      getAllKeys: async (q: string) => [...s[name].entries()].filter(([, v]) => v.meetingId === q).map(([k]) => k),
    }),
  });
  return {
    get: async (store: string, k: string) => s[store].get(k),
    put: async (store: string, v: Row) => {
      if (h.failPut) throw new Error('disk full');
      s[store].set((v.id ?? v.meetingId) as string, { ...v });
    },
    delete: async (store: string, k: string) => void s[store].delete(k),
    getAllFromIndex: async (store: string, _i: string, q: string) => byMeeting(store, q),
    transaction: () => ({
      objectStore: storeApi,
      store: { getKey: async (k: string) => (s.audio.has(k) ? k : undefined), delete: storeApi('audio').delete },
      get done() {
        return h.failDelete ? Promise.reject(new Error('delete failed')) : Promise.resolve();
      },
    }),
  };
}

vi.mock('./db', () => ({ getDB: async () => fakeDb() }));
vi.mock('@/lib/db', () => ({ db: {}, pool: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('@/lib/audit/client', () => ({ reportAuditEvent: h.report }));

import { createMeeting, deleteMeeting, updateMeeting } from './meetings';
import { deleteAudio, saveAudio } from './audio';
import { saveTranscript, saveTranscriptChapters, saveTranscriptSegments } from './transcripts';
import { appendMinutesVersion, saveMinutes, setActiveMinutesVersion, snapshotMinutes } from './minutes';

const SECRET_TITLE = 'Sag om Jensens barn';
const SECRET_NAME = 'Hanne Jensen';
const SECRET_TEXT = 'Vi aftaler at lukke sagen mod hr. Hansen';
const NOWHERE = '00000000-0000-4000-8000-000000000000';

const minutes = (text: string): MinutesContent =>
  ({ header: { title: SECRET_TITLE, date: null }, sections: [{ heading: 'Beslutninger', body: text }] }) as unknown as MinutesContent;
const seg = (text: string, speaker = 'Taler 1'): TranscriptSegment => ({ speaker, start: 0, end: 1, text });
const transcript = (segments: TranscriptSegment[], rawText = 't') => saveTranscript('m1', { rawText, chapters: [], piiReplacements: [], segments });
const audio = (id = 'm1') => saveAudio(id, new Blob(['x']), 'audio/webm');

const calls = () => h.report.mock.calls.map(([type, entityId, details, opts]) => ({ type, entityId, details, outcome: opts?.outcome }));
const types = () => calls().map((c) => c.type);
const typesAndOutcomes = () => calls().map((c) => [c.type, c.outcome]);
const fresh = () => h.report.mockClear();

/** No call may carry any of the content strings, anywhere in its arguments. */
function expectNoContent() {
  const dump = JSON.stringify(h.report.mock.calls);
  for (const secret of [SECRET_TITLE, SECRET_NAME, SECRET_TEXT, 'Jensen', 'Hansen', 'Beslutninger', 'Taler 1', 'https://']) {
    expect(dump).not.toContain(secret);
  }
}

beforeEach(() => {
  h.stores = {
    meetings: new Map(), transcripts: new Map(), minutes: new Map(), audio: new Map(),
    recordingBatches: new Map(), pendingAudio: new Map(),
  };
  h.report.mockReset();
  h.failPut = false;
  h.failDelete = false;
});

describe('meetings', () => {
  let id: string;
  beforeEach(async () => {
    id = (await createMeeting({ title: SECRET_TITLE, participants: [SECRET_NAME], status: 'recording' })).id;
  });

  it('creating, status changes, renames, the redacted status, the audio flag and a missing meeting report nothing', async () => {
    expect(h.stores.meetings.get(id)?.title).toBe(SECRET_TITLE);
    await updateMeeting(id, { status: 'review', title: 'Et helt andet navn om Hansen' });
    await updateMeeting(id, { audioSizeBytes: 10, audioDurationSeconds: 5 });
    await updateMeeting(id, { status: 'redacted', audioDeleted: true });
    await updateMeeting(id, { audioDeleted: true });
    await updateMeeting(NOWHERE, { status: 'redacted' });
    expect(h.report).not.toHaveBeenCalled();
  });

  it('a changed participant list reports metadata_edit with the COUNT only; a repeat or a machine write reports nothing', async () => {
    await updateMeeting(id, { participants: [SECRET_NAME, 'A', 'B'] });
    expect(calls()).toEqual([{ type: 'meeting.metadata_edit', entityId: id, details: { field: 'participants', count: 3 } }]);
    expectNoContent();
    fresh();
    await updateMeeting(id, { participants: [SECRET_NAME, 'A', 'B'] });
    await updateMeeting(id, { participants: ['X'] }, { automatic: true });
    expect(h.report).not.toHaveBeenCalled();
  });

  it('a throwing reporter never fails the write', async () => {
    h.report.mockImplementation(() => {
      throw new Error('reporter down');
    });
    await expect(updateMeeting(id, { participants: ['A', 'B'], title: 'Nyt navn' })).resolves.toBeUndefined();
    expect(h.stores.meetings.get(id)?.title).toBe('Nyt navn');
    await transcript([seg('a')]);
    await expect(saveTranscriptSegments('m1', [seg('a', 'Taler 2')])).resolves.toBeUndefined();
  });

  // Regression: a malformed stored row costs the audit report, never the edit or the participants event.
  it('a malformed stored row never fails the write and a null participant list still reports', async () => {
    await transcript([seg('a')]);
    const row = [...h.stores.transcripts.values()][0] as { segments: unknown };
    row.segments = [null];
    await expect(saveTranscriptSegments('m1', [seg('b')])).resolves.toBeUndefined();
    expect(([...h.stores.transcripts.values()][0] as { segments: unknown[] }).segments).toEqual([seg('b')]);
    (h.stores.meetings.get(id) as { participants: unknown }).participants = null;
    fresh();
    await updateMeeting(id, { participants: ['A'] });
    expect(calls()).toEqual([{ type: 'meeting.metadata_edit', entityId: id, details: { field: 'participants', count: 1 }, outcome: undefined }]);
  });

  it.each(['user', 'auto_generate'] as const)('a meeting that never held audio (Teams) reports no net audio_delete for the %s delete + flag', async (trigger) => {
    const retract = vi.fn();
    h.report.mockReturnValue(retract);
    await deleteAudio(id, trigger === 'user' ? {} : { trigger });
    await updateMeeting(id, { status: 'minutes', audioDeleted: true });
    expect(types().filter((t) => t === 'meeting.audio_delete').length - retract.mock.calls.length).toBe(0);
  });

  it('with audio present the delete + flag sequence reports exactly one audio_delete', async () => {
    await audio(id);
    await deleteAudio(id, { trigger: 'auto_generate' });
    await updateMeeting(id, { audioDeleted: true });
    expect(calls()).toEqual([{ type: 'meeting.audio_delete', entityId: id, details: { trigger: 'auto_generate' } }]);
  });

  it.each([undefined, 'auto_empty'] as const)('deleteMeeting (trigger %s) reports meeting.delete once, after the data is gone', async (trigger) => {
    h.report.mockImplementation(() => expect(h.stores.meetings.has(id)).toBe(false));
    await deleteMeeting(id, trigger ? { trigger } : undefined);
    expect(calls()).toEqual([{ type: 'meeting.delete', entityId: id, details: { trigger: trigger ?? 'user' } }]);
    fresh();
    await deleteMeeting(id); // repeat
    expect(h.report).not.toHaveBeenCalled();
  });

  it('an automatic deleteMeeting is reported before anything is awaited and retracted when the meeting did not exist', async () => {
    const retract = vi.fn();
    h.report.mockReturnValue(retract);
    const pending = deleteMeeting(id, { trigger: 'auto_pagehide' });
    expect(calls()).toEqual([{ type: 'meeting.delete', entityId: id, details: { trigger: 'auto_pagehide' } }]);
    await pending;
    expect(retract).not.toHaveBeenCalled();
    await deleteMeeting(id, { trigger: 'auto_pagehide' });
    expect(retract).toHaveBeenCalledTimes(1);
  });
});

describe('audio', () => {
  it.each(['user', 'auto_generate', 'auto_leave', 'auto_pagehide'] as const)('deleteAudio reports the trigger %s when audio existed', async (trigger) => {
    await audio();
    await deleteAudio('m1', trigger === 'user' ? undefined : { trigger });
    expect(calls()).toEqual([{ type: 'meeting.audio_delete', entityId: 'm1', details: { trigger } }]);
  });

  it('an automatic delete is reported in the same tick and retracted when no audio was left; a user delete never reports early', async () => {
    const retract = vi.fn();
    h.report.mockReturnValue(retract);
    await audio();
    const pending = deleteAudio('m1', { trigger: 'auto_pagehide' });
    expect(h.report).toHaveBeenCalledTimes(1);
    await pending;
    await deleteAudio('m1', { trigger: 'auto_leave' }); // nothing left
    expect(retract).toHaveBeenCalledTimes(1);
    fresh();
    const user = deleteAudio('m1');
    expect(h.report).not.toHaveBeenCalled();
    await user;
    expect(h.report).not.toHaveBeenCalled(); // nothing there, and saving audio reports nothing either
  });
});

describe('transcripts', () => {
  it('reports metadata_edit/speakers (a count) only for a user speaker change; diarization, chapters and a re-save report nothing', async () => {
    await transcript([seg('a'), seg('b', 'Taler 2')], SECRET_TEXT);
    await saveTranscriptSegments('m1', [seg('a'), seg('b', 'Taler 2')]);
    await saveTranscriptSegments('m1', [seg('a', 'Taler 3')], 'done');
    await saveTranscriptChapters('m1', [{ id: 'c1', title: SECRET_TITLE, startIndex: 0, endIndex: 1 }] as never);
    expect(h.report).not.toHaveBeenCalled();
    await transcript([seg('a'), seg('b', 'Taler 2')]);
    await saveTranscriptSegments('m1', [seg('a', SECRET_NAME), seg('b', 'Taler 2')]);
    expect(calls()).toEqual([{ type: 'meeting.metadata_edit', entityId: 'm1', details: { field: 'speakers', count: 2 } }]);
    fresh();
    await saveTranscriptSegments('m1', [seg('a', SECRET_NAME), seg('b', 'Taler 2')]);
    expect(h.report).not.toHaveBeenCalled();
    expectNoContent();
  });

  it('a text edit reports transcript_edit only, never a speakers edit', async () => {
    await transcript([seg('a'), seg('b', 'Taler 2')]);
    await saveTranscriptSegments('m1', [seg(SECRET_TEXT), seg('b', 'Taler 2')]);
    expect(calls()).toEqual([{ type: 'meeting.transcript_edit', entityId: 'm1', details: undefined }]);
  });

  it('detects a speaker change across merged or removed segments, not a split that keeps the speaker sequence', async () => {
    await transcript([seg('a'), seg('b', 'Taler 2'), seg('c')]);
    await saveTranscriptSegments('m1', [seg('a b', 'Taler 2'), seg('c')]);
    expect(calls().filter((c) => c.type === 'meeting.metadata_edit').map((c) => c.details)).toEqual([{ field: 'speakers', count: 2 }]);
    fresh();
    await saveTranscriptSegments('m1', [seg('a', 'Taler 2'), seg('b', 'Taler 2'), seg('c')]);
    expect(types()).toEqual([]);
    await saveTranscriptSegments('m1', [seg('ab', SECRET_NAME), seg('c')]);
    expect(types()).toContain('meeting.metadata_edit');
  });

  it('blanking a transcript that had text reports transcript_delete once; blanking an empty one reports nothing', async () => {
    await transcript([seg(SECRET_TEXT)], SECRET_TEXT);
    await saveTranscript('m1', { rawText: '', chapters: [], piiReplacements: [], segments: [], piiRemovedAt: '2026-01-01T00:00:00.000Z' });
    expect(calls()).toEqual([{ type: 'meeting.transcript_delete', entityId: 'm1', details: undefined, outcome: undefined }]);
    fresh();
    await transcript([], '');
    expect(h.report).not.toHaveBeenCalled();
    expectNoContent();
  });
});

describe('minutes', () => {
  it('every changed save reports minutes_save; identical content (closing the editor) reports nothing', async () => {
    await saveMinutes('m1', minutes(SECRET_TEXT));
    await saveMinutes('m1', minutes(SECRET_TEXT));
    await saveMinutes('m1', minutes('anden tekst'));
    expect(types()).toEqual(['meeting.minutes_save', 'meeting.minutes_save']);
    expectNoContent();
  });

  it('generation and "Gem version" report minutes_version with the version label, the first generation being version 1', async () => {
    await appendMinutesVersion('m1', minutes('x'));
    await snapshotMinutes('m1', minutes('y'));
    await appendMinutesVersion('m1', minutes('z'));
    expect(calls().map((c) => c.details)).toEqual([
      { versionNumber: 1, action: 'generate' },
      { versionNumber: 2, action: 'snapshot' },
      { versionNumber: 3, action: 'generate' },
    ]);
    expectNoContent();
  });

  it('switching to an earlier version is ONE restore; back to the newest, the active one or an unknown id reports nothing', async () => {
    await appendMinutesVersion('m1', minutes('one'));
    const row = await appendMinutesVersion('m1', minutes('two'));
    fresh();
    await setActiveMinutesVersion('m1', row.versions[0].id);
    expect(calls().map((c) => c.details)).toEqual([{ versionNumber: 1, action: 'restore' }]);
    fresh();
    await setActiveMinutesVersion('m1', row.versions[1].id);
    await setActiveMinutesVersion('m1', row.versions[1].id);
    await setActiveMinutesVersion('m1', 'not-a-version');
    expect(h.report).not.toHaveBeenCalled();
  });

  it('reports minutes_version_prune after the version event once the 50-version cap prunes, never when the write fails', async () => {
    for (let i = 0; i < 50; i++) await appendMinutesVersion('m1', minutes(`v${i}`));
    expect(types()).not.toContain('meeting.minutes_version_prune');
    fresh();
    h.failPut = true;
    await expect(appendMinutesVersion('m1', minutes('51'))).rejects.toThrow();
    expect(typesAndOutcomes()).toEqual([['meeting.minutes_version', 'error']]);
    fresh();
    h.failPut = false;
    await appendMinutesVersion('m1', minutes('51'));
    expect(calls().map((c) => [c.type, c.details])).toEqual([
      ['meeting.minutes_version', { versionNumber: 51, action: 'generate' }],
      ['meeting.minutes_version_prune', { prunedCount: 1 }],
    ]);
  });
});

describe('failed writes are reported with outcome error', () => {
  it('a failed autosave, "Gem version", regeneration and version switch are reported as error with the label', async () => {
    await appendMinutesVersion('m1', minutes('one'));
    const row = await appendMinutesVersion('m1', minutes('two'));
    fresh();
    h.failPut = true;
    await expect(saveMinutes('m1', minutes('two'))).rejects.toThrow('disk full'); // unchanged: nothing to report
    await expect(saveMinutes('m1', minutes('edited'))).rejects.toThrow();
    await expect(snapshotMinutes('m1', minutes('three'))).rejects.toThrow();
    await expect(appendMinutesVersion('m1', minutes('four'))).rejects.toThrow();
    await expect(setActiveMinutesVersion('m1', row.versions[0].id)).rejects.toThrow();
    expect(calls().map((c) => [c.type, c.details, c.outcome])).toEqual([
      ['meeting.minutes_save', undefined, 'error'],
      ['meeting.minutes_version', { versionNumber: 3, action: 'snapshot' }, 'error'],
      ['meeting.minutes_version', { versionNumber: 3, action: 'generate' }, 'error'],
      ['meeting.minutes_version', { versionNumber: 1, action: 'restore' }, 'error'],
    ]);
  });

  it('a failed transcript edit or redaction is reported as failed; a failed machine write reports nothing', async () => {
    await transcript([seg('a'), seg('b', 'Taler 2')]);
    fresh();
    h.failPut = true;
    await expect(saveTranscriptSegments('m1', [seg(SECRET_TEXT, SECRET_NAME), seg('b', 'Taler 2')])).rejects.toThrow();
    await expect(saveTranscriptSegments('m1', [seg('z')], 'done')).rejects.toThrow();
    await expect(transcript([], '')).rejects.toThrow();
    expect(typesAndOutcomes()).toEqual([
      ['meeting.metadata_edit', 'error'],
      ['meeting.transcript_edit', 'error'],
      ['meeting.transcript_delete', 'error'],
    ]);
    expectNoContent();
  });

  it('a failed meeting write reports recording date and participants as error, never the audio flag', async () => {
    const id = (await createMeeting({ title: 'x', participants: ['A'], status: 'recording' })).id;
    h.failPut = true;
    await expect(
      updateMeeting(id, { status: 'redacted', audioDeleted: true, recordedAt: '2026-01-01T00:00:00.000Z', participants: ['A', 'B'] }),
    ).rejects.toThrow();
    expect(typesAndOutcomes()).toEqual([
      ['meeting.metadata_edit', 'error'],
      ['meeting.metadata_edit', 'error'],
    ]);
  });

  it('a user meeting or audio delete that throws reports error', async () => {
    const id = (await createMeeting({ title: 'x' })).id;
    await audio(id);
    h.failDelete = true;
    await expect(deleteAudio(id)).rejects.toThrow();
    await expect(deleteMeeting(id)).rejects.toThrow();
    expect(calls()).toEqual([
      { type: 'meeting.audio_delete', entityId: id, details: { trigger: 'user' }, outcome: 'error' },
      { type: 'meeting.delete', entityId: id, details: { trigger: 'user' }, outcome: 'error' },
    ]);
  });
});

describe('contract with the server catalogue', () => {
  it('every event the storage layer reports passes the same validation the server applies', async () => {
    const m = await createMeeting({ title: SECRET_TITLE, participants: ['A'] });
    await updateMeeting(m.id, { status: 'review', title: 'Nyt', participants: ['A', 'B'], audioDeleted: true });
    await saveTranscript(m.id, { rawText: 't', chapters: [], piiReplacements: [], segments: [seg('a')] });
    await saveMinutes(m.id, minutes('x'));
    await audio(m.id);
    await snapshotMinutes(m.id, minutes('z'));
    const row = await appendMinutesVersion(m.id, minutes('w'));
    await setActiveMinutesVersion(m.id, row.versions[0].id);
    for (let i = 0; i < 50; i++) await appendMinutesVersion(m.id, minutes(`v${i}`));
    await saveTranscriptSegments(m.id, [seg('a', SECRET_NAME)]);
    await saveTranscriptSegments(m.id, [seg('andet', SECRET_NAME)]);
    await saveTranscript(m.id, { rawText: '', chapters: [], piiReplacements: [], segments: [] });
    await updateMeeting(m.id, { recordedAt: '2026-01-01T00:00:00.000Z' });
    reportAuditEvent('meeting.metadata_edit', m.id, { field: 'title' });
    h.failPut = true;
    await expect(saveMinutes(m.id, minutes('fejl'))).rejects.toThrow();
    h.failPut = false;
    await deleteAudio(m.id);
    await deleteMeeting(m.id);

    expect([...new Set(types())].sort()).toEqual([
      'meeting.audio_delete',
      'meeting.delete',
      'meeting.metadata_edit',
      'meeting.minutes_save',
      'meeting.minutes_version',
      'meeting.minutes_version_prune',
      'meeting.transcript_delete',
      'meeting.transcript_edit',
    ]);
    for (const c of calls()) {
      const result = validateEvent({
        type: c.type,
        source: 'client',
        actorUserId: 'user-1',
        entityId: '11111111-2222-4333-8444-555555555555',
        details: c.details ?? {},
        ...(c.outcome ? { outcome: c.outcome } : {}),
      } as AuditEventInput);
      expect(result, `${c.type} ${JSON.stringify(c.details)}`).toMatchObject({ ok: true });
    }
    expectNoContent();
  });
});
