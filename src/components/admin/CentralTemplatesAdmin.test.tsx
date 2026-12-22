// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CentralTemplatesAdmin } from './CentralTemplatesAdmin';
import { formatTime } from './central-template-utils';
import { ADMIN_ME, READER_ME, calls, installFetch, json, renderWithToasts } from './test-helpers';
import type { CentralCatalogueEntry, CentralTemplateAdmin, CentralTemplateListItem } from '@/lib/skabeloner/central-types';

const ROOT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const item = (over: Partial<CentralTemplateListItem>): CentralTemplateListItem => ({
  id: A, name: 'Bestyrelse', description: 'Standard referat', status: 'active', currentVersion: 3, principalTargets: [],
  targets: [{ orgUnitUuid: ROOT, includeDescendants: true, name: 'Kommune' }, { orgUnitUuid: CHILD, includeDescendants: false, name: 'Børn' }],
  updatedAt: '2026-10-02T10:00:00.000Z', createdByName: 'Anne Admin', lastEditedByName: 'Bo Beslutter', lastEditedAt: '2026-10-02T10:00:00.000Z',
  ...over,
});

const ACTIVE = [
  item({}),
  item({ id: B, name: 'Tom skabelon', description: '', targets: [{ orgUnitUuid: CHILD, includeDescendants: false, name: 'Børn' }] }),
];
const ARCHIVED = [item({ id: B, name: 'Gammel', status: 'archived', currentVersion: 7 })];

const DETAIL: CentralTemplateAdmin = {
  ...item({ targets: [], createdByName: null, lastEditedByName: null }), prompt: 'Hemmelig prompt', createdAt: '2026-10-01T10:00:00.000Z',
  includeDeltagere: true, includeBeslutningspunkter: false, includeDagsorden: false, includeDato: false, allowUserInstruction: false, allowToggleOverrides: false,
};

const SCOPE = { orgUnits: [{ uuid: ROOT, name: 'Kommune', parentUuid: null }, { uuid: CHILD, name: 'Børn', parentUuid: ROOT }] };

const CATALOGUE: CentralCatalogueEntry[] = [
  { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler', source: 'rollekatalog', active: true, holders: 4 },
  { kind: 'group', identifier: 'social', name: 'Socialforvaltningen', source: 'config', active: true, holders: 2 },
  { kind: 'role', identifier: 'gammel', name: 'Gammel rolle', source: 'rollekatalog', active: false, holders: 0 },
];
const ROLES = { roles: CATALOGUE, canTarget: true, canRefresh: false, lastRefreshedAt: null };

afterEach(() => vi.unstubAllGlobals());

const render = () => renderWithToasts(<CentralTemplatesAdmin />);
const openNew = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Ny central skabelon' }));
  return screen.findByRole('dialog', { name: 'Ny central skabelon' });
};
const showArchived = async () => {
  await screen.findByText('Bestyrelse');
  await userEvent.selectOptions(screen.getByLabelText('Vis'), 'archived');
  await screen.findByText('Gammel');
};
const sentBody = (fn: ReturnType<typeof vi.fn>, i = 0) => JSON.parse(String((fn.mock.calls[i] as unknown as [string, RequestInit])[1]?.body ?? '{}'));

function setup(me = ADMIN_ME, extra: Parameters<typeof installFetch>[0] = {}) {
  return installFetch({
    'GET /api/me': () => json(me),
    'GET /api/admin/central-templates/scope': () => json(SCOPE),
    'GET /api/admin/central-templates/roles': () => json(ROLES),
    'GET /api/admin/central-templates?status=active': () => json({ templates: ACTIVE }),
    'GET /api/admin/central-templates?status=archived': () => json({ templates: ARCHIVED }),
    'GET /api/admin/central-templates?status=all': () => json({ templates: [...ACTIVE, ...ARCHIVED] }),
    ...extra,
  });
}

describe('CentralTemplatesAdmin — list', () => {
  it('shows each template with status, version, named audience, creator, last editor and time; no prompt is fetched', async () => {
    const mock = setup();
    render();
    expect(await screen.findByText(/Som administrator ser og ændrer du alle centrale skabeloner/)).toBeInTheDocument();
    const row = (await screen.findByText('Bestyrelse')).closest('tr')!;
    for (const text of ['Standard referat', 'Aktiv', '3', 'Enhed: Kommune (inkl. underenheder)', 'Enhed: Børn', 'Anne Admin', 'Bo Beslutter', formatTime('2026-10-02T10:00:00.000Z')]) {
      expect(within(row).getByText(text)).toBeInTheDocument();
    }
    for (const name of ['Til rådighed for', 'Oprettet af', 'Senest ændret']) expect(screen.getByRole('columnheader', { name })).toBeInTheDocument();
    expect(screen.queryByText('Hemmelig prompt')).toBeNull();
    expect(calls(mock, 'GET', '/api/admin/central-templates/' + A)).toHaveLength(0);
    for (const name of ['Ny central skabelon', 'Rediger Bestyrelse', 'Arkivér (fjerner for alle) Bestyrelse', 'Historik for Bestyrelse']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    // No refresh button unless the server says the caller may refresh.
    expect(screen.queryByRole('button', { name: 'Opdatér rollekatalog' })).toBeNull();
  });

  it('a bygger sees their own templates and gets the same editor, with their own units and no roles or groups', async () => {
    setup(READER_ME, {
      'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canTarget: false, reason: 'admin_only', source: 'claims' }),
    });
    render();
    expect(await screen.findByText(/Du ser og ændrer de skabeloner, du selv har oprettet/)).toBeInTheDocument();
    expect(await screen.findByText('Du kan gøre skabeloner tilgængelige for din egen enhed og enhederne under den.')).toBeInTheDocument();
    await openNew();
    expect(screen.getByLabelText('Navn')).toHaveValue('');
    expect(screen.queryByLabelText('Til rådighed for rolle: Sagsbehandler')).toBeNull();
    expect(screen.queryByLabelText('Søg i roller og grupper')).toBeNull();
    expect(screen.getByLabelText('Til rådighed for: Kommune')).toBeInTheDocument();
  });

  it('a bygger outside every unit is told why they cannot share yet', async () => {
    setup(READER_ME, {
      'GET /api/admin/central-templates/scope': () => json({ orgUnits: [] }),
      'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canTarget: false, reason: 'admin_only', source: 'claims' }),
    });
    render();
    expect(await screen.findByText(/Du er ikke placeret i en enhed i Rollekatalog/)).toBeInTheDocument();
    await openNew();
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent(/ikke placeret i en enhed/);
    expect(screen.queryByLabelText('Søg i roller og grupper')).toBeNull();
  });

  it('a unit list that fails to load is not "no unit"', async () => {
    setup(READER_ME, {
      'GET /api/admin/central-templates/scope': () => json({ error: 'x' }, 500),
      'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canTarget: false, reason: 'admin_only', source: 'claims' }),
    });
    render();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await openNew();
    expect(screen.queryByText(/ikke placeret i en enhed/)).toBeNull();
  });

  it('a bygger outside every unit still sees, by name, and can remove the units a template is shared with', async () => {
    setup(READER_ME, {
      'GET /api/admin/central-templates/scope': () => json({ orgUnits: [] }),
      'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canTarget: false, reason: 'admin_only', source: 'claims' }),
      [`GET /api/admin/central-templates/${B}`]: () => json({ template: { ...DETAIL, ...ACTIVE[1] } }),
    });
    render();
    const row = (await screen.findByText('Tom skabelon')).closest('tr')!;
    expect(within(row).getByText('Enhed: Børn')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rediger Tom skabelon' }));
    const shared = await screen.findByRole('list', { name: 'Øvrige enheder' });
    expect(shared).toHaveTextContent('Børn');
    await userEvent.click(within(shared).getByRole('button', { name: 'Fjern' }));
    expect(screen.queryByRole('list', { name: 'Øvrige enheder' })).toBeNull();
  });

  it('filters by status through the server, offers restore instead of edit, and fetches the catalogue only on mount and when the editor opens', async () => {
    const mock = setup();
    render();
    await showArchived();
    expect(screen.queryByText('Bestyrelse')).toBeNull();
    expect(screen.getByText('Arkiveret', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gendan Gammel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rediger Gammel' })).toBeNull();
    expect(calls(mock, 'GET', '/api/admin/central-templates?status=archived')).toHaveLength(1);
    await userEvent.selectOptions(screen.getByLabelText('Vis'), 'all');
    await screen.findByText('Bestyrelse');
    expect(calls(mock, 'GET', '/api/admin/central-templates/roles')).toHaveLength(1);
    await openNew();
    expect(calls(mock, 'GET', '/api/admin/central-templates/roles')).toHaveLength(2);
  });

  it('keeps the newest filter when an older request answers last', async () => {
    let releaseActive!: () => void;
    const gate = new Promise<void>((r) => (releaseActive = r));
    setup(ADMIN_ME, {
      'GET /api/admin/central-templates?status=active': async () => {
        await gate;
        return json({ templates: ACTIVE });
      },
    });
    render();
    expect(screen.getByRole('status')).toHaveTextContent('Indlæser');
    await userEvent.selectOptions(screen.getByLabelText('Vis'), 'archived');
    await screen.findByText('Gammel');
    releaseActive();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('Gammel')).toBeInTheDocument();
    expect(screen.queryByText('Bestyrelse')).toBeNull();
  });

  it('shows an empty state and a load error', async () => {
    setup(ADMIN_ME, { 'GET /api/admin/central-templates?status=active': () => json({ templates: [] }) });
    const first = render();
    expect(await screen.findByText('Ingen centrale skabeloner')).toBeInTheDocument();
    first.unmount();
    setup(ADMIN_ME, { 'GET /api/admin/central-templates?status=active': () => json({ error: 'x' }, 500) });
    render();
    expect(await screen.findByRole('alert')).toHaveTextContent('Noget gik galt. Prøv igen.');
  });
});

describe('CentralTemplatesAdmin — editing, history, archive and restore', () => {
  const NOTE = 'Skabelonen er afløst af en ny';

  it('opens the editor with the full template fetched on demand, or shows why it could not', async () => {
    const mock = setup(ADMIN_ME, { [`GET /api/admin/central-templates/${A}`]: () => json({ template: DETAIL }) });
    const first = render();
    await userEvent.click(await screen.findByRole('button', { name: 'Rediger Bestyrelse' }));
    expect(await screen.findByRole('dialog', { name: 'Rediger central skabelon' })).toBeInTheDocument();
    expect(screen.getByLabelText('Prompt')).toHaveValue('Hemmelig prompt');
    expect(calls(mock, 'GET', `/api/admin/central-templates/${A}`)).toHaveLength(1);
    first.unmount();
    setup(ADMIN_ME, { [`GET /api/admin/central-templates/${A}`]: () => json({ error: 'x' }, 404) });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Rediger Bestyrelse' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Ikke fundet.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the changelog of the chosen template', async () => {
    const version = { version: 1, changeType: 'create', changeNote: 'Første udgave af skabelonen', changedByName: 'Anne Admin', changedAt: '2026-10-01T10:00:00.000Z', content: { ...DETAIL }, targets: [] };
    setup(ADMIN_ME, { [`GET /api/admin/central-templates/${A}/versions`]: () => json({ versions: [version] }) });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Historik for Bestyrelse' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ændringshistorik' });
    expect(await within(dialog).findAllByText('Første udgave af skabelonen')).toHaveLength(2); // list row and detail
  });

  it('archive requires a change note (no API call without it) and sends baseVersion with the note', async () => {
    const post = vi.fn(() => json({ template: { ...DETAIL, status: 'archived' } }));
    const mock = setup(ADMIN_ME, { [`POST /api/admin/central-templates/${A}/archive`]: post });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Arkivér (fjerner for alle) Bestyrelse' }));
    const dialog = await screen.findByRole('dialog', { name: 'Arkivér skabelon (fjerner for alle)' });
    const confirm = within(dialog).getByRole('button', { name: 'Arkivér' });
    expect(within(dialog).getByText('Beskriv ændringen (mindst 10 tegn)')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Ændringsbeskrivelse'), 'for kort');
    expect(confirm).toBeDisabled();
    expect(calls(mock, 'POST', '/api/admin/central-templates')).toHaveLength(0);
    await userEvent.type(within(dialog).getByLabelText('Ændringsbeskrivelse'), ' og nu lang nok');
    await userEvent.click(confirm);
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(sentBody(post)).toEqual({ baseVersion: 3, changeNote: 'for kort og nu lang nok' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('restore posts to the restore route with the archived version', async () => {
    const post = vi.fn(() => json({ template: DETAIL }));
    setup(ADMIN_ME, { [`POST /api/admin/central-templates/${B}/restore`]: post });
    render();
    await showArchived();
    await userEvent.click(screen.getByRole('button', { name: 'Gendan Gammel' }));
    const dialog = await screen.findByRole('dialog', { name: 'Gendan skabelon' });
    expect(within(dialog).getByRole('button', { name: 'Gendan' })).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Ændringsbeskrivelse'), NOTE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gendan' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(sentBody(post).baseVersion).toBe(7);
  });

  it('a conflict is shown and not retried on its own', async () => {
    const post = vi.fn(() => json({ error: 'x', code: 'version_conflict', currentVersion: 4 }, 409));
    setup(ADMIN_ME, { [`POST /api/admin/central-templates/${A}/archive`]: post });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Arkivér (fjerner for alle) Bestyrelse' }));
    const dialog = await screen.findByRole('dialog', { name: 'Arkivér skabelon (fjerner for alle)' });
    await userEvent.type(within(dialog).getByLabelText('Ændringsbeskrivelse'), NOTE);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Arkivér' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Skabelonen er ændret af en anden (version 4). Genindlæs for at se ændringerne.');
    expect(within(dialog).getByRole('button', { name: 'Arkivér' })).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('CentralTemplatesAdmin — audience by role, group and unit', () => {
  const P = (kind: 'role' | 'group', identifier: string, name: string, status: 'active' | 'inactive' | 'unknown' = 'active', holders = 3) => ({ kind, identifier, name, status, holders });
  const rowOf = async (list: CentralTemplateListItem[], roles = ROLES) => {
    setup(ADMIN_ME, { 'GET /api/admin/central-templates?status=active': () => json({ templates: list }), 'GET /api/admin/central-templates/roles': () => json(roles) });
    const view = render();
    return { row: (await screen.findByText(list[0].name)).closest('tr')!, view };
  };

  it('lists a short audience in full: roles, groups, then units', async () => {
    const { row } = await rowOf([item({ targets: [{ orgUnitUuid: CHILD, includeDescendants: true, name: 'Ukendt' }], principalTargets: [P('role', 'a', 'Sagsbehandler'), P('group', 'g', 'Socialforvaltningen')] })]);
    expect(within(within(row).getByRole('list', { name: 'Til rådighed for, Bestyrelse' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Rolle: Sagsbehandler',
      'Gruppe: Socialforvaltningen',
      'Enhed: Børn (inkl. underenheder)',
    ]);
  });

  it('truncates a long audience with a keyboard- and touch-friendly "+N flere" disclosure; withdrawn and unheld roles are flagged first (a count, never who)', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((x) => P('role', x, `Rolle ${x.toUpperCase()}`));
    const { row } = await rowOf([item({ targets: [], principalTargets: [...many, P('group', 'x', 'Udgået', 'unknown'), P('role', 'z', 'Leder', 'active', 0)] })]);
    const audience = within(row).getByRole('list', { name: 'Til rådighed for, Bestyrelse' });
    expect([...audience.children].slice(0, 3).map((li) => li.textContent)).toEqual(['Gruppe: Udgået (ukendt/inaktiv)', 'Rolle: Leder (0 personer har den ved seneste login)', 'Rolle: Rolle A']);
    const summary = within(audience).getByText('+4 flere');
    expect(summary.tagName).toBe('SUMMARY');
    expect(summary).not.toHaveAttribute('title');
    const details = summary.closest('details')!;
    const rest = within(details).getByRole('list', { name: 'Flere, Bestyrelse' });
    expect(within(rest).getAllByRole('listitem')).toHaveLength(4);
    expect(within(rest).getByText('Rolle: Rolle D')).toBeInTheDocument();
    await userEvent.click(summary);
    expect(details).toHaveAttribute('open');
  });

  it('warns about an empty audience and a missing name, naming the route of the current mode', async () => {
    const empty = [item({ targets: [], principalTargets: [], createdByName: null, lastEditedByName: null })];
    const first = await rowOf(empty);
    expect(within(first.row).getByText('Ikke til rådighed for nogen')).toBeInTheDocument();
    expect(within(first.row).getAllByText('Ukendt')).toHaveLength(2);
    first.view.unmount();
    const rk = await rowOf(empty, { ...ROLES, source: 'rollekatalog' } as typeof ROLES);
    expect(await screen.findByText(/Vælg mindst én enhed i skabelonen/)).toBeInTheDocument();
    rk.view.unmount();
    await rowOf(empty, { ...ROLES, source: 'claims' } as typeof ROLES);
    // Claims mode with units (from the organisation-only Rollekatalog sync): units, roles and groups.
    expect(await screen.findByText('Vælg mindst én enhed, rolle eller gruppe i skabelonen.')).toBeInTheDocument();
  });

  it('in Rollekatalog mode the screen and the locked picker say units are the route and what roles need; units stay available', async () => {
    setup(ADMIN_ME, { 'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canTarget: false, reason: 'needs_claims', source: 'rollekatalog' }) });
    render();
    expect(await screen.findByText(/Her deles skabeloner med enheder\. Deling efter rolle eller gruppe er først muligt/)).toBeInTheDocument();
    await openNew();
    expect(screen.queryByLabelText('Søg i roller og grupper')).toBeNull();
    expect(screen.getByText(/mens rollerne hentes med Rollekatalog-synkroniseringen/)).toBeInTheDocument();
    expect(screen.getByText(/identitetsudbyder \(login\) sende rollerne med/)).toBeInTheDocument();
    expect(screen.getByLabelText('Til rådighed for: Kommune')).toBeInTheDocument();
  });
});

describe('CentralTemplatesAdmin — role catalogue refresh', () => {
  const THRESHOLD = {
    error: 'Opdateringen ville fjerne usædvanligt mange roller eller grupper fra kataloget og er afbrudt. Intet er ændret. Kontrollér Rollekatalog, eller gennemtving opdateringen.',
    code: 'removal_threshold',
  };
  const REFRESH = 'POST /api/admin/central-templates/roles/refresh';
  const withRefresh = { 'GET /api/admin/central-templates/roles': () => json({ ...ROLES, canRefresh: true, lastRefreshedAt: '2026-10-02T10:00:00.000Z' }) };
  const refresh = async () => userEvent.click(await screen.findByRole('button', { name: 'Opdatér rollekatalog' }));

  it('refreshes, reports what changed, and reloads the catalogue', async () => {
    const post = vi.fn(() => json({ status: 'success', counts: { fetched: 12, added: 3, updated: 9, deactivated: 1, skipped: 0 }, errorCode: null }));
    const mock = setup(ADMIN_ME, { ...withRefresh, [REFRESH]: post });
    render();
    await refresh();
    expect(await screen.findByRole('status')).toHaveTextContent('Rollekataloget er opdateret: 12 roller og grupper, 3 nye, 1 fjernet.');
    expect(post).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls(mock, 'GET', '/api/admin/central-templates/roles').length).toBeGreaterThan(1));
  });

  it('a failure shows the Danish reason, claims no success and offers no force', async () => {
    setup(ADMIN_ME, { ...withRefresh, [REFRESH]: () => json({ error: 'Rollekatalog afviste API-nøglen.', code: 'unauthorized' }, 502) });
    render();
    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent('Rollekatalog afviste API-nøglen.');
    expect(screen.queryByText(/Rollekataloget er opdateret/)).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Gennemtving opdateringen?' })).toBeNull();
  });

  it('after the removal threshold aborted: confirm-then-force sends force only then; cancelling sends nothing and shows no error', async () => {
    const post = vi.fn((_url?: string, _init?: RequestInit) => json(THRESHOLD, 502));
    setup(ADMIN_ME, { ...withRefresh, [REFRESH]: post });
    render();
    await refresh();
    let dialog = await screen.findByRole('dialog', { name: 'Gennemtving opdateringen?' });
    expect(sentBody(post)).toEqual({}); // the first attempt is never forced
    expect(dialog).toHaveTextContent('usædvanligt mange');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Annuller' }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();

    await refresh();
    dialog = await screen.findByRole('dialog', { name: 'Gennemtving opdateringen?' });
    post.mockImplementation(() => json({ status: 'success', counts: { fetched: 5, added: 0, updated: 5, deactivated: 9, skipped: 0 }, errorCode: null }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gennemtving opdateringen' }));
    expect(await screen.findByText(/Rollekataloget er opdateret: 5 roller og grupper, 0 nye, 9 fjernet/)).toBeInTheDocument();
    expect(sentBody(post, 2)).toEqual({ force: true });
    expect(screen.queryByRole('dialog', { name: 'Gennemtving opdateringen?' })).toBeNull();
  });
});
