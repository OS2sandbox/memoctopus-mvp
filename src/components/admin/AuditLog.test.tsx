// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuditLog } from './AuditLog';
import { ADMIN_ME, READER_ME, calls, installFetch, json } from './test-helpers';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ENTITY = '11111111-1111-4111-8111-111111111111';
const EXPORT = '/api/admin/audit/export';
const SENTENCE = 'Anne Admin hentede en eksport (pdf)';

const ev = (over: Record<string, unknown> = {}) => ({
  id: '10',
  occurredAt: '2026-10-05T09:30:00.000Z',
  source: 'server',
  eventType: 'export.download',
  outcome: 'success',
  actorUserId: 'user-1',
  actorName: 'Anne Admin',
  actorOrgUnitUuid: null,
  entityType: 'meeting',
  entityId: ENTITY,
  secondaryEntityType: null,
  secondaryEntityId: null,
  requestId: 'req-1',
  details: { format: 'pdf' },
  clientOccurredAt: null,
  ...over,
});
type Handler = Parameters<typeof installFetch>[0][string];

function setup(list: Handler = () => json({ events: [ev()], nextCursor: null }), me = ADMIN_ME, exportHandler?: Handler) {
  return installFetch({ 'GET /api/me': () => json(me), 'GET /api/admin/audit': list, ...(exportHandler ? { [`GET ${EXPORT}`]: exportHandler } : {}) });
}
const auditCalls = (m: ReturnType<typeof vi.fn>) => calls(m, 'GET', '/api/admin/audit?');
const lastParams = (m: ReturnType<typeof vi.fn>) => new URL(`http://x${auditCalls(m).at(-1)![0]}`).searchParams;
const rowOf = async (text: string) => (await screen.findByText(text)).closest('li')!;
const lineOf = (row: HTMLElement) => within(row.querySelector('p')!);
const moreFilters = () => userEvent.click(screen.getByText(/Flere filtre/));
const expectFrom = (m: ReturnType<typeof vi.fn>, ms: number) =>
  expect(Math.abs(Date.now() - ms - new Date(lastParams(m).get('from')!).getTime())).toBeLessThan(60_000);

describe('AuditLog rows', () => {
  it('shows one sentence per event, badges only for denied/failed, selvrapporteret for client events and the client time when it differs', async () => {
    setup(() =>
      json({
        events: [
          ev({ id: '5', eventType: 'authz.denied', outcome: 'denied', details: { required: 'audit.read', reason: 'missing_capability' } }),
          ev({ id: '4', eventType: 'auth.login_failed', outcome: 'error', actorUserId: null, actorName: null, details: { reason: 'invalid_credentials' } }),
          ev({ id: '3', source: 'client', eventType: 'meeting.minutes_view', details: {}, clientOccurredAt: '2026-10-05T06:00:00.000Z' }),
          ev({ id: '2', source: 'client', eventType: 'meeting.audio_play', details: {}, clientOccurredAt: '2026-10-05T09:30:20.000Z' }),
          ev({ id: '1' }),
        ],
        nextCursor: null,
      }),
    );
    render(<AuditLog />);
    const ok = await rowOf(SENTENCE);
    expect(ok.querySelector('time')).toHaveAttribute('datetime', '2026-10-05T09:30:00.000Z');
    expect(screen.queryByRole('table')).toBeNull();
    expect(lineOf(ok).queryByText(/Gennemført|Nægtet|Fejlet|selvrapporteret|export\.download/)).toBeNull();
    expect(lineOf(await rowOf('Anne Admin fik adgang nægtet til »Læse loggen«')).getByText('Nægtet')).toBeInTheDocument();
    expect(lineOf(screen.getByText(/Mislykket login-forsøg/).closest('li')!).getByText('Fejlet')).toBeInTheDocument();
    const viewed = await rowOf('Anne Admin åbnede et referat');
    expect(within(viewed).getByText('selvrapporteret')).toBeInTheDocument();
    expect(within(viewed).getByText(/Handlingen skete \(selvrapporteret\)/)).toBeInTheDocument();
    expect(within(await rowOf('Anne Admin afspillede lyden fra et møde')).queryByText(/Handlingen skete/)).toBeNull();
    expect(screen.getByText(/selvrapporteret.*indberettet af brugerens egen browser/)).toBeInTheDocument();
  });

  it('keeps the technical information, and a change note, in a collapsed Tekniske detaljer block', async () => {
    const NOTE = 'Tonen er gjort mere formel.\nBrug "mødet besluttede".';
    setup(() =>
      json({
        events: [
          ev({ id: '12', eventType: 'central_template.update', entityType: 'central_template', details: { version: 3, changedFields: ['prompt'] }, changeNote: NOTE, templateName: 'Standardreferat' }),
          ev({ ipAddress: '10.0.0.7' }),
          ev({ id: '9', actorName: 'Bo' }),
        ],
        nextCursor: null,
      }),
    );
    render(<AuditLog />);
    const details = (await rowOf(SENTENCE)).querySelector('details')!;
    expect(details).not.toHaveAttribute('open');
    await userEvent.click(within(details).getByText('Tekniske detaljer'));
    for (const text of ['Eksport hentet (export.download)', `meeting ${ENTITY}`, 'user-1', 'req-1', '10.0.0.7', 'format: pdf']) {
      expect(within(details).getByText(text)).toBeInTheDocument();
    }
    expect(within(await rowOf('Bo hentede en eksport (pdf)')).queryByText('IP-adresse')).toBeNull();
    const label = within(await rowOf('Anne Admin ændrede den centrale skabelon »Standardreferat« (version 3)')).getByText('Ændringsbeskrivelse');
    expect(label.closest('details')!.open).toBe(false);
    expect(label.nextElementSibling!.textContent).toBe(NOTE);
    expect(label.nextElementSibling!.className).toContain('whitespace-pre-wrap');
    expect(screen.getAllByText('Ændringsbeskrivelse')).toHaveLength(1);
  });

  it('announces loading, then the empty state, which suggests widening a filtered search', async () => {
    let release: (r: Response) => void = () => {};
    let n = 0;
    setup(() => (n++ === 0 ? new Promise<Response>((r) => (release = r)) : json({ events: [], nextCursor: null })));
    render(<AuditLog />);
    expect(await screen.findByRole('status')).toHaveTextContent('Indlæser');
    release(new Response(JSON.stringify({ events: [], nextCursor: null }), { status: 200 }));
    expect(await screen.findByText('Ingen hændelser fundet')).toBeInTheDocument();
    expect(screen.queryByText(/Prøv et andet navn/)).toBeNull();
    await userEvent.type(screen.getByLabelText('Søg efter bruger'), 'Nobody{Enter}');
    expect(await screen.findByText(/Prøv et andet navn/)).toBeInTheDocument();
  });

  it('shows an error banner with retry when loading fails', async () => {
    let fail = true;
    const m = setup(() => (fail ? json({ error: 'x' }, 500) : json({ events: [ev()], nextCursor: null })));
    render(<AuditLog />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Noget gik galt');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Prøv igen' }));
    expect(await screen.findByText(SENTENCE)).toBeInTheDocument();
    expect(auditCalls(m)).toHaveLength(2);
  });

  it('loads more with the cursor and appends', async () => {
    const m = setup((url) =>
      url.includes('cursor=10') ? json({ events: [ev({ id: '9', actorName: 'Bo Bruger' })], nextCursor: null }) : json({ events: [ev()], nextCursor: '10' }),
    );
    render(<AuditLog />);
    await userEvent.click(await screen.findByRole('button', { name: 'Indlæs flere' }));
    expect(await screen.findByText('Bo Bruger hentede en eksport (pdf)')).toBeInTheDocument();
    expect(screen.getByText(SENTENCE)).toBeInTheDocument();
    expect(lastParams(m).get('cursor')).toBe('10');
    expect(screen.queryByRole('button', { name: 'Indlæs flere' })).toBeNull();
  });

  it('ignores a slow old response that arrives after a newer filter', async () => {
    let releaseFirst: (r: Response) => void = () => {};
    let n = 0;
    setup(() => (++n === 1 ? new Promise<Response>((r) => (releaseFirst = r)) : json({ events: [ev({ id: '2', actorName: 'Ny' })], nextCursor: null })));
    render(<AuditLog />);
    await userEvent.selectOptions(await screen.findByLabelText('Kategori'), 'Skabeloner');
    await screen.findByText('Ny hentede en eksport (pdf)');
    releaseFirst(new Response(JSON.stringify({ events: [ev({ actorName: 'Gammel' })], nextCursor: null }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Gammel/)).toBeNull();
  });
});

describe('AuditLog filters', () => {
  let m: ReturnType<typeof vi.fn>;
  const refetched = (n: number) => waitFor(() => expect(auditCalls(m)).toHaveLength(n));
  beforeEach(async () => {
    m = setup();
    render(<AuditLog />);
    await screen.findByText(SENTENCE);
  });

  it('searches by user name with q on Enter or Søg; an empty search sends no q', async () => {
    const box = screen.getByLabelText('Søg efter bruger');
    await userEvent.type(box, '  Mette  {Enter}');
    await refetched(2);
    expect(lastParams(m).get('q')).toBe('Mette');
    await userEvent.clear(box);
    await userEvent.type(box, 'Bo');
    await userEvent.click(screen.getByRole('button', { name: 'Søg' }));
    await refetched(3);
    expect(lastParams(m).get('q')).toBe('Bo');
    await userEvent.clear(box);
    await userEvent.type(box, '   {Enter}');
    await refetched(4);
    expect(lastParams(m).has('q')).toBe(false);
  });

  it('a category sends its event types; Alle hændelser sends none', async () => {
    await userEvent.selectOptions(screen.getByLabelText('Kategori'), 'Login og adgang');
    await refetched(2);
    expect(lastParams(m).getAll('eventType').sort()).toEqual(['auth.login', 'auth.login_failed', 'authz.denied']);
    await userEvent.selectOptions(screen.getByLabelText('Kategori'), 'Alle hændelser');
    await refetched(3);
    expect(lastParams(m).has('eventType')).toBe(false);
  });

  it('applies the periods on change', async () => {
    await userEvent.selectOptions(screen.getByLabelText('Periode'), 'I dag');
    await refetched(2);
    expect(new Date(lastParams(m).get('from')!).getTime()).toBe(new Date().setHours(0, 0, 0, 0));
    await userEvent.selectOptions(screen.getByLabelText('Periode'), 'Alle');
    await refetched(3);
    expect(lastParams(m).has('from')).toBe(false);
    await userEvent.selectOptions(screen.getByLabelText('Periode'), 'Seneste 30 dage');
    await refetched(4);
    expectFrom(m, 30 * 24 * 3600_000);
  });

  it('keeps resultat, kilde and objekt-id under Flere filtre, counted in its summary', async () => {
    const disclosure = screen.getByText(/Flere filtre/).closest('details')!;
    expect(disclosure).not.toHaveAttribute('open');
    await moreFilters();
    await userEvent.selectOptions(screen.getByLabelText('Resultat'), 'Nægtet');
    await userEvent.selectOptions(screen.getByLabelText('Kilde'), 'Selvrapporteret af klienten');
    await userEvent.type(screen.getByLabelText('Objekt-id'), `${ENTITY.toUpperCase()}{Enter}`);
    await refetched(4);
    expect(Object.fromEntries(['outcome', 'source', 'entityId'].map((k) => [k, lastParams(m).get(k)]))).toEqual({
      outcome: 'denied',
      source: 'client',
      entityId: ENTITY,
    });
    expect(screen.getByText(/Flere filtre \(3 valgt\)/)).toBeInTheDocument();
  });

  it('custom dates override the period, and picking a period again replaces them', async () => {
    await moreFilters();
    await userEvent.type(screen.getByLabelText('Fra dato'), '2026-10-01');
    await userEvent.type(screen.getByLabelText('Til dato'), '2026-10-05');
    await refetched(3);
    expect(new Date(lastParams(m).get('from')!).getTime()).toBe(new Date('2026-10-01T00:00:00').getTime());
    expect(new Date(lastParams(m).get('to')!).getTime()).toBe(new Date('2026-10-05T23:59:59.999').getTime());
    expect(screen.getByLabelText('Periode')).toHaveValue('custom');
    await userEvent.selectOptions(screen.getByLabelText('Periode'), 'Seneste 30 dage');
    await refetched(4);
    expect(lastParams(m).has('to')).toBe(false);
    expect(screen.getByLabelText('Fra dato')).toHaveValue('');
  });

  it('rejects a malformed object id, a reversed range and a 5-digit year without calling the API', async () => {
    await moreFilters();
    await userEvent.type(screen.getByLabelText('Objekt-id'), 'not-a-uuid{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('gyldigt id');
    await userEvent.clear(screen.getByLabelText('Objekt-id'));
    fireEvent.change(screen.getByLabelText('Fra dato'), { target: { value: '20255-11-04' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Ugyldig dato');
    fireEvent.change(screen.getByLabelText('Fra dato'), { target: { value: '2026-10-05' } });
    await refetched(2);
    fireEvent.change(screen.getByLabelText('Til dato'), { target: { value: '2026-10-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Fra-datoen');
    expect(auditCalls(m)).toHaveLength(2);
  });

  it('starts with the last 7 days only, and Nulstil returns to that', async () => {
    expectFrom(m, 7 * 24 * 3600_000);
    expect(screen.queryByRole('button', { name: 'Nulstil' })).toBeNull();
    await userEvent.type(screen.getByLabelText('Søg efter bruger'), 'Mette{Enter}');
    await userEvent.selectOptions(screen.getByLabelText('Kategori'), 'Skabeloner');
    await refetched(3);
    await userEvent.click(screen.getByRole('button', { name: 'Nulstil' }));
    await refetched(4);
    expect([...lastParams(m).keys()].sort()).toEqual(['from', 'limit']);
    expect(screen.getByLabelText('Søg efter bruger')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Nulstil' })).toBeNull();
  });
});

describe('AuditLog CSV export', () => {
  let createObjectURL: ReturnType<typeof vi.fn>;
  let revokeObjectURL: ReturnType<typeof vi.fn>;
  let downloads: { href: string; download: string }[];
  const csv = (headers: Record<string, string> = {}) =>
    Promise.resolve(new Response('﻿Tidspunkt\r\n', { status: 200, headers: { 'Content-Disposition': 'attachment; filename="log-2026-10-06.csv"', ...headers } }));
  const start = async (handler: Handler) => {
    const m = setup(undefined, ADMIN_ME, handler);
    render(<AuditLog />);
    await userEvent.click(await screen.findByRole('button', { name: 'Eksportér som CSV' }));
    return m;
  };

  beforeEach(() => {
    createObjectURL = vi.fn(() => 'blob:fake-1');
    revokeObjectURL = vi.fn();
    downloads = [];
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, download: this.download });
    });
  });
  afterEach(() => {
    delete (URL as unknown as Record<string, unknown>).createObjectURL;
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  });

  it('is offered only with audit.export', async () => {
    setup(undefined, { ...READER_ME, capabilities: ['template.use', 'audit.read'] });
    render(<AuditLog />);
    await screen.findByText(SENTENCE);
    expect(screen.queryByRole('button', { name: 'Eksportér som CSV' })).toBeNull();
  });

  it('downloads under the server filename, revokes the URL and cleans up the anchor', async () => {
    const m = await start(() => csv({ 'X-Audit-Truncated': 'false' }));
    await waitFor(() => expect(downloads).toEqual([{ href: 'blob:fake-1', download: 'log-2026-10-06.csv' }]));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake-1'));
    expect(calls(m, 'GET', EXPORT)[0][1]).toMatchObject({ credentials: 'same-origin' });
    expect(screen.queryByText(/afkortet/)).toBeNull();
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('warns, dismissibly, when the export is truncated', async () => {
    await start(() => csv({ 'X-Audit-Truncated': 'true', 'Content-Disposition': 'attachment; filename="log-2026-10-06-afkortet.csv"' }));
    expect(await screen.findByText('Eksporten er afkortet til de første 50.000 rækker. Indsnævr filteret (fx datointerval) og eksportér igen.')).toBeInTheDocument();
    expect(downloads[0].download).toBe('log-2026-10-06-afkortet.csv');
    await userEvent.click(screen.getByRole('button', { name: 'Luk' }));
    expect(screen.queryByText(/afkortet til/)).toBeNull();
  });

  it.each([
    ['the server error for a 500', () => json({ error: 'Eksporten kunne ikke logges og er derfor afvist' }, 500), 'Eksporten kunne ikke logges og er derfor afvist'],
    ['a Danish error for a 403', () => json({ error: 'Forbidden' }, 403), 'Du har ikke adgang til denne handling.'],
    ['a generic error for a non-JSON failure', () => Promise.resolve(new Response('<html>', { status: 502 })), 'Eksport mislykkedes'],
    ['a generic error for a network error', () => Promise.reject(new TypeError('offline')), 'Eksport mislykkedes'],
  ] as const)('shows %s and downloads nothing', async (_l, handler, message) => {
    await start(handler as Handler);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Eksportér som CSV' })).toBeEnabled();
  });

  it('is busy while exporting and sends one request for a double click', async () => {
    let release: (r: Response) => void = () => {};
    const m = setup(undefined, ADMIN_ME, () => new Promise<Response>((r) => (release = r)));
    render(<AuditLog />);
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Eksportér som CSV' }));
    expect(await screen.findByRole('button', { name: 'Eksporterer …' })).toBeDisabled();
    release(new Response('x', { status: 200 }));
    expect(await screen.findByRole('button', { name: 'Eksportér som CSV' })).toBeEnabled();
    expect(calls(m, 'GET', EXPORT)).toHaveLength(1);
    expect(downloads).toHaveLength(1);
  });

  it('exports with the applied filters and no page limit', async () => {
    const m = setup(undefined, ADMIN_ME, () => csv());
    render(<AuditLog />);
    await screen.findByText(SENTENCE);
    await moreFilters();
    await userEvent.selectOptions(screen.getByLabelText('Resultat'), 'Nægtet');
    await userEvent.type(screen.getByLabelText('Søg efter bruger'), 'Mette{Enter}');
    await waitFor(() => expect(lastParams(m).get('q')).toBe('Mette'));
    await userEvent.click(screen.getByRole('button', { name: 'Eksportér som CSV' }));
    await waitFor(() => expect(calls(m, 'GET', EXPORT)).toHaveLength(1));
    const p = new URL(`http://x${calls(m, 'GET', EXPORT)[0][0]}`).searchParams;
    expect([p.get('outcome'), p.get('q'), p.has('from'), p.has('limit')]).toEqual(['denied', 'Mette', true, false]);
  });
});
