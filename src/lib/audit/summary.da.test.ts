import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, type EventType } from './events';
import { summariseEvent, type SummarisableEvent } from './summary.da';

const NAME = 'Mette Eksempelsen';
const ev = (eventType: string, over: Partial<SummarisableEvent> = {}): SummarisableEvent => ({
  eventType,
  outcome: 'success',
  source: 'server',
  actorUserId: 'u1',
  actorName: NAME,
  details: {},
  ...over,
});

// One expectation per catalogue type: the table is typed over EventType, so a new type must be added here too.
const CASES: Record<EventType, [SummarisableEvent, string]> = {
  'auth.login': [ev('auth.login', { details: { method: 'password', provider: 'credential' } }), `${NAME} loggede ind med adgangskode`],
  'auth.login_failed': [
    ev('auth.login_failed', { outcome: 'error', actorUserId: null, actorName: null, details: { reason: 'rate_limited' } }),
    'Mislykket login-forsøg (for mange forsøg)',
  ],
  'authz.denied': [ev('authz.denied', { outcome: 'denied', details: { required: 'audit.read', reason: 'missing_capability' } }), `${NAME} fik adgang nægtet til »Læse loggen«`],
  'template.create': [ev('template.create'), `${NAME} oprettede en skabelon`],
  'template.update': [ev('template.update', { details: { changedFields: ['prompt'], hasChangeNote: false } }), `${NAME} ændrede en skabelon`],
  'template.delete': [ev('template.delete'), `${NAME} slettede en skabelon`],
  'central_template.create': [ev('central_template.create', { templateName: 'Test af prompt', details: { version: 1, targetCount: 2, principalTargetCount: 1 } }), `${NAME} oprettede den centrale skabelon »Test af prompt«`],
  'central_template.update': [ev('central_template.update', { templateName: 'X', details: { version: 3, changedFields: ['prompt'] } }), `${NAME} ændrede den centrale skabelon »X« (version 3)`],
  'central_template.retarget': [ev('central_template.retarget', { templateName: 'X', details: { version: 4, targetCount: 1, principalTargetCount: 0 } }), `${NAME} ændrede, hvem der har den centrale skabelon »X« til rådighed (version 4)`],
  'central_template.archive': [ev('central_template.archive', { templateName: 'X', details: { version: 5 } }), `${NAME} arkiverede den centrale skabelon »X«, så den er fjernet for alle (version 5)`],
  'central_template.restore': [ev('central_template.restore', { templateName: 'X', details: { version: 6 } }), `${NAME} genoprettede den centrale skabelon »X« (version 6)`],
  'audio.upload': [ev('audio.upload', { details: { channel: 'upload', bytes: 1000 } }), `${NAME} uploadede en lydfil til transskribering`],
  'minutes.generate': [ev('minutes.generate', { details: { templateSource: 'personal', userInstruction: false, durationMs: 5, segmentCount: 2 } }), `${NAME} genererede et referat`],
  'export.download': [ev('export.download', { details: { format: 'pdf' } }), `${NAME} hentede en eksport (pdf)`],
  'teams.meeting_register': [
    ev('teams.meeting_register', { details: { armed: true, isOrganizer: true, armResult: 'armed' } }),
    `${NAME} tilmeldte et Teams-møde til automatisk referat og slog automatisk optagelse og transskription til i mødet`,
  ],
  'teams.meeting_unregister': [ev('teams.meeting_unregister', { details: { disarmed: true } }), `${NAME} afmeldte et Teams-møde`],
  'teams.artifacts_fetch': [
    ev('teams.artifacts_fetch', { source: 'system', details: { trigger: 'poller', result: 'ready', transcript: true, recording: true } }),
    'Systemet hentede transskription og optagelse fra Teams',
  ],
  'teams.recording_delete': [
    ev('teams.recording_delete', { source: 'system', details: { status: 'deleted' } }),
    'Systemet slettede en Teams-optagelse fra OneDrive',
  ],
  'teams.stash_delete': [
    ev('teams.stash_delete', { source: 'system', actorUserId: null, actorName: null, details: { trigger: 'ttl' } }),
    'Systemet slettede serverens kopi af en Teams-transskription, som ingen havde hentet',
  ],
  'meeting.delete': [ev('meeting.delete', { source: 'client' }), `${NAME} slettede et møde med transskription, referatversioner og lyd`],
  'meeting.transcript_delete': [ev('meeting.transcript_delete', { source: 'client' }), `${NAME} slettede transskriptionens tekst fra et møde`],
  'meeting.audio_delete': [ev('meeting.audio_delete', { source: 'client' }), `${NAME} slettede lyden fra et møde`],
  'meeting.minutes_view': [ev('meeting.minutes_view', { source: 'client' }), `${NAME} åbnede et referat`],
  'meeting.transcript_view': [ev('meeting.transcript_view', { source: 'client' }), `${NAME} åbnede en transskription`],
  'meeting.audio_play': [ev('meeting.audio_play', { source: 'client' }), `${NAME} afspillede lyden fra et møde`],
  'meeting.recording_start': [ev('meeting.recording_start', { source: 'client' }), `${NAME} startede en optagelse`],
  'meeting.recording_pause': [ev('meeting.recording_pause', { source: 'client' }), `${NAME} satte en optagelse på pause`],
  'meeting.recording_resume': [ev('meeting.recording_resume', { source: 'client' }), `${NAME} genoptog en optagelse`],
  'meeting.recording_stop': [ev('meeting.recording_stop', { source: 'client' }), `${NAME} stoppede en optagelse`],
  'meeting.transcript_edit': [ev('meeting.transcript_edit', { source: 'client' }), `${NAME} redigerede en transskription`],
  'meeting.metadata_edit': [ev('meeting.metadata_edit', { source: 'client', details: { field: 'title' } }), `${NAME} ændrede titlen på et møde`],
  'meeting.minutes_save': [ev('meeting.minutes_save', { source: 'client' }), `${NAME} redigerede et referat`],
  'meeting.minutes_version': [
    ev('meeting.minutes_version', { source: 'client', details: { versionNumber: 2, action: 'snapshot' } }),
    `${NAME} gemte en ny version af referatet (version 2)`,
  ],
  'meeting.minutes_version_prune': [
    ev('meeting.minutes_version_prune', { source: 'client', details: { prunedCount: 1 } }),
    'Appen fjernede de ældste referatversioner fra et møde, fordi grænsen for antal versioner var nået (1 version)',
  ],
  'system.config_changed': [
    ev('system.config_changed', { source: 'system', actorUserId: null, actorName: null, details: { fingerprint: '0123456789abcdef', changed: true } }),
    'Systemets konfiguration er ændret siden sidste start',
  ],
  'integration.sync_run': [
    ev('integration.sync_run', { source: 'system', actorUserId: null, actorName: null, details: { kind: 'org_sync', trigger: 'cron', status: 'success', usersUpserted: 4 } }),
    'Systemet opdaterede brugere og organisation fra Rollekatalog',
  ],
  'audit.export': [ev('audit.export', { details: { rowCount: 1200, format: 'csv' } }), `${NAME} eksporterede loggen (1.200 rækker)`],
  'audit.events_dropped': [
    ev('audit.events_dropped', { source: 'system', details: { reason: 'daily_cap', count: 12 } }),
    '12 hændelser blev ikke registreret (dagsgrænsen for en bruger var nået)',
  ],
  'audit.prune': [ev('audit.prune', { source: 'system', actorUserId: null, actorName: null, details: { deletedCount: 1, olderThanDays: 365 } }), 'Systemet slettede 1 logpost ældre end 365 dage'],
};

const sys = { source: 'system', actorUserId: null, actorName: null } as const;
const denied = (reason: string) => ev('authz.denied', { outcome: 'denied', details: { required: 'template.manage', reason } });
const run = (details: Record<string, unknown>, over: Partial<SummarisableEvent> = {}) => ev('integration.sync_run', { ...sys, details, ...over });

// Variants beyond the one sentence per type above: details, outcomes, unknown values and fallbacks.
const VARIANTS: Array<[SummarisableEvent, string]> = [
  [ev('auth.login', { details: { method: 'saml', provider: 'kommune' } }), `${NAME} loggede ind via single sign-on (SAML)`],
  [ev('auth.login', { details: { method: 'oidc', provider: 'kommune' } }), `${NAME} loggede ind via single sign-on`],
  [ev('auth.login', { details: { method: 'microsoft', provider: 'kommune' } }), `${NAME} loggede ind med Microsoft`],
  [ev('auth.login', { actorName: null }), 'Ukendt bruger loggede ind'],
  [ev('auth.login', { actorName: '  ', actorUserId: null, source: 'system' }), 'Systemet loggede ind'],
  [ev('audit.prune', { ...sys, details: { deletedCount: 3, olderThanDays: 30 } }), 'Systemet slettede 3 logposter ældre end 30 dage'],
  [ev('central_template.update', { details: {} }), `${NAME} ændrede en central skabelon`],
  [ev('central_template.create', { templateName: null }), `${NAME} oprettede en central skabelon`],
  [ev('minutes.generate', { outcome: 'error', details: {} }), `${NAME} kunne ikke generere et referat`],
  [ev('export.download', { outcome: 'error', details: { format: 'docx' } }), `${NAME} kunne ikke hente en eksport (docx)`],
  [ev('minutes.generate', { details: { templateSource: 'central', templateVersion: 2 } }), `${NAME} genererede et referat med en central skabelon (version 2)`],
  [ev('minutes.generate', { details: { templateSource: 'none', userInstruction: true } }), `${NAME} genererede et referat og en ekstra instruktion`],
  // A personal template is never named, even if a name is passed.
  [ev('template.update', { templateName: 'Hemmeligt navn' }), `${NAME} ændrede en skabelon`],
  [ev('audit.export', { details: { rowCount: 1, format: 'csv', truncated: true } }), `${NAME} eksporterede loggen (1 række, afkortet)`],
  // Free text or unknown values in details are never repeated.
  [ev('authz.denied', { details: { required: 'EVIL<script>', reason: 'x' } }), `${NAME} fik adgang nægtet`],
  [ev('auth.login_failed', { details: { reason: 'free text here' } }), 'Mislykket login-forsøg'],
  [ev('auth.login_failed', { ...sys, outcome: 'error', details: { reason: 'burst_summary', droppedCount: 140 } }), '140 yderligere mislykkede login-forsøg fra samme adresse blev ikke registreret enkeltvis'],
  [ev('meeting.audio_delete', { source: 'client', details: { trigger: 'auto_generate' } }), `${NAME} slettede lyden fra et møde (automatisk efter referatet blev genereret)`],
  [ev('meeting.delete', { source: 'client', details: { trigger: 'auto_pagehide' } }), `${NAME} slettede et møde med transskription, referatversioner og lyd (automatisk, da fanen blev lukket)`],
  [ev('meeting.delete', { source: 'client', details: { trigger: 'user' } }), `${NAME} slettede et møde med transskription, referatversioner og lyd`],
  [ev('meeting.recording_stop', { source: 'client', details: { trigger: 'auto_expired' } }), `${NAME} stoppede en optagelse (automatisk, fordi den havde været sat på pause for længe)`],
  [ev('meeting.recording_start', { source: 'client', outcome: 'error' }), `${NAME} startede en optagelse (handlingen mislykkedes)`],
  [ev('legacy.thing'), `${NAME}: Ukendt hændelsestype (legacy.thing)`],
  [ev('audio.upload', { details: { channel: 'live', bytes: 5 } }), `${NAME} uploadede lyd fra en live optagelse til transskribering`],
  [ev('audio.upload', { details: { channel: 'batch', bytes: 5 } }), `${NAME} uploadede en optagelse til transskribering`],
  [ev('audio.upload', { outcome: 'error', details: { channel: 'upload', bytes: 5 } }), `${NAME} kunne ikke uploade en lydfil til transskribering`],
  [ev('meeting.metadata_edit', { details: { field: 'recorded_at' } }), `${NAME} ændrede datoen for et møde`],
  [ev('meeting.metadata_edit', { details: { field: 'participants', count: 3 } }), `${NAME} ændrede deltagerne på et møde (3 deltagere)`],
  [ev('meeting.metadata_edit', { details: { field: 'speakers', count: 1 } }), `${NAME} ændrede talerne på et møde (1 taler)`],
  [ev('meeting.metadata_edit', { details: { field: 'speakers' } }), `${NAME} ændrede talerne på et møde`],
  [ev('meeting.minutes_version', { details: { versionNumber: 2, action: 'restore' } }), `${NAME} gendannede version 2 af referatet`],
  [ev('meeting.minutes_version', { details: { versionNumber: 2, action: 'generate' } }), `${NAME} genererede en ny version af referatet (version 2)`],
  // A row with a removed action falls back to a generic sentence.
  [ev('meeting.minutes_version', { details: { versionNumber: 2, action: 'activate' } }), `${NAME} ændrede en version af et referat (version 2)`],
  [ev('teams.stash_delete', { details: { trigger: 'handoff' } }), 'Serveren slettede sin kopi af en Teams-transskription, efter at den var hentet'],
  [ev('teams.stash_delete', { source: 'system', outcome: 'error', details: { trigger: 'ttl' } }), 'Serveren kunne ikke slette sin kopi af en Teams-transskription'],
  [ev('teams.artifacts_fetch', { details: { trigger: 'manual', result: 'ready', transcript: true, recording: false } }), `${NAME} hentede transskription fra Teams`],
  [ev('teams.artifacts_fetch', { ...sys, outcome: 'error', details: { trigger: 'poller', result: 'failed', transcript: false, recording: false, code: 'http_502' } }), 'Systemet kunne ikke hente transskription fra Teams'],
  [ev('teams.meeting_register', { details: { armed: false, isOrganizer: false, armResult: 'not_organizer' } }), `${NAME} tilmeldte et Teams-møde til automatisk referat som deltager (mødets indstillinger er ikke ændret)`],
  [ev('teams.meeting_register', { outcome: 'error', details: { code: 'forbidden' } }), `${NAME} kunne ikke tilmelde et Teams-møde til automatisk referat`],
  [ev('teams.meeting_unregister', { outcome: 'error', details: { disarmed: false, code: 'unavailable' } }), `${NAME} afmeldte et Teams-møde, men mødets indstillinger i Teams kunne ikke føres tilbage`],
  [ev('teams.meeting_register', { ...sys, actorUserId: 'u1', actorName: NAME, details: { armed: true, isOrganizer: true, armResult: 'armed', trigger: 'invite' } }), `${NAME} tilmeldte et Teams-møde til automatisk referat ved at invitere OS2taletiltekst og slog automatisk optagelse og transskription til i mødet`],
  [ev('teams.meeting_register', { ...sys, actorUserId: 'u1', actorName: NAME, outcome: 'error', details: { code: 'reauth_required', trigger: 'invite' } }), `${NAME} kunne ikke tilmelde et Teams-møde til automatisk referat ved at invitere OS2taletiltekst`],
  [ev('teams.meeting_unregister', { ...sys, actorUserId: 'u1', actorName: NAME, details: { disarmed: true, trigger: 'invite' } }), `${NAME} afmeldte et Teams-møde ved at ændre eller aflyse invitationen til OS2taletiltekst`],
  [ev('teams.meeting_unregister', { ...sys, actorUserId: 'u1', actorName: NAME, outcome: 'error', details: { disarmed: false, code: 'unavailable', trigger: 'invite' } }), `${NAME} afmeldte et Teams-møde ved at ændre eller aflyse invitationen til OS2taletiltekst, men mødets indstillinger i Teams kunne ikke føres tilbage`],
  [ev('teams.recording_delete', { ...sys, details: { status: 'recycled' } }), 'Systemet flyttede en Teams-optagelse til papirkurven i OneDrive, fordi organisationen ikke tillader permanent sletning'],
  [ev('teams.recording_delete', { ...sys, outcome: 'error', details: { status: 'failed' } }), 'Systemet kunne ikke slette en Teams-optagelse fra OneDrive'],
  [run({ kind: 'role_catalogue', trigger: 'manual', status: 'success' }, { source: 'server', actorUserId: 'u1', actorName: NAME }), `${NAME} opdaterede rolle- og gruppekataloget fra Rollekatalog`],
  [run({ kind: 'org_sync', trigger: 'cron', status: 'aborted', code: 'removal_threshold' }, { outcome: 'error' }), 'Systemet forsøgte at opdatere brugere og organisation fra Rollekatalog, men en sikkerhedsgrænse stoppede kørslen'],
  [run({ kind: 'org_sync', trigger: 'cron', status: 'error', code: 'timeout' }, { outcome: 'error' }), 'Systemet forsøgte at opdatere brugere og organisation fra Rollekatalog, men kørslen fejlede'],
  // Refused central template writes say what was refused, by closed reason.
  [denied('not_owner'), `${NAME} fik afvist en ændring af en central skabelon, som en anden har oprettet`],
  [denied('missing_capability'), `${NAME} fik adgang nægtet til »Administrere egne centrale skabeloner«`],
];

describe('summariseEvent', () => {
  it.each(EVENT_TYPES)('has a sentence for %s', (type) => {
    const [event, expected] = CASES[type];
    expect(summariseEvent(event)).toBe(expected);
  });

  it('covers exactly the catalogue', () => {
    expect(Object.keys(CASES).sort()).toEqual([...EVENT_TYPES].sort());
  });

  it.each(VARIANTS.map(([e, s]) => [e.eventType, s, e] as const))('%s: %s', (_type, expected, event) => {
    expect(summariseEvent(event)).toBe(expected);
  });

  it('words the other refused central template writes', () => {
    expect(summariseEvent(denied('version_conflict'))).toContain('ændret af en anden');
    expect(summariseEvent(denied('principal_targets_need_claims'))).toContain('rollerne ikke kommer fra login');
    expect(summariseEvent(ev('teams.recording_delete', { ...sys, details: { status: 'not_found' } }))).toContain('slettede intet');
  });
});
