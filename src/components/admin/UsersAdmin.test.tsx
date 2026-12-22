// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UsersAdmin } from './UsersAdmin';
import { ADMIN_ME, CLAIMS_ME, LOCKED_LOCAL_ME, ROLLEKATALOG_ME, calls, installFetch, json, renderWithToasts } from './test-helpers';

const assignment = (over: Record<string, unknown> = {}) => ({
  id: 'a-1', roleKey: 'bygger', startDate: null, stopDate: null, source: 'local', active: true, ...over,
});
const USERS = {
  users: [
    {
      id: 'u-1', name: 'Bo Bruger', email: 'bo@example.dk', directoryUserUuid: null, disabled: false,
      roles: [
        assignment(),
        assignment({ id: 'a-2', roleKey: 'admin', source: 'rollekatalog' }),
        assignment({ id: 'a-3', roleKey: 'bruger', source: 'claims', active: false, stopDate: '2020-01-01T00:00:00.000Z' }),
      ],
    },
    { id: 'u-2', name: 'Carla Ny', email: 'carla@example.dk', directoryUserUuid: null, disabled: false, roles: [] },
    { id: 'u-3', name: 'Dan Deaktiv', email: 'dan@example.dk', directoryUserUuid: 'x', disabled: true, roles: [] },
  ],
};
const UNITS = { orgUnits: [{ uuid: '11111111-1111-4111-8111-111111111111', name: 'Børn', parentUuid: null, source: 'local', memberCount: 1 }] };
const RUN = {
  run: { id: 'r1', startedAt: '2026-10-05T10:00:00.000Z', finishedAt: '2026-10-05T10:00:03.000Z', status: 'success', counts: null, errorCode: null },
  source: 'rollekatalog',
  configIssue: null,
  itSystem: 'os2taletiltekst',
};

afterEach(() => vi.unstubAllGlobals());

function setup(me = ADMIN_ME, extra: Parameters<typeof installFetch>[0] = {}) {
  return installFetch({
    'GET /api/me': () => json(me),
    'GET /api/admin/access/users': () => json(USERS),
    'GET /api/admin/access/org-units': () => json(UNITS),
    'GET /api/admin/access/sync': () => json(RUN),
    ...extra,
  });
}
const renderPage = async () => {
  const r = renderWithToasts(<UsersAdmin />);
  await screen.findByText('Bo Bruger');
  return r;
};
const writeControls = () => screen.queryAllByRole('button', { name: /Tildel rolle|^Fjern/ });

describe('UsersAdmin — list', () => {
  it('shows Danish role and source labels, inactive reasons, the exclusive end date, no-role wording and disabled users', async () => {
    setup();
    renderWithToasts(<UsersAdmin />);
    expect(screen.getByRole('status')).toHaveTextContent('Indlæser');
    const row = (await screen.findByText('Bo Bruger')).closest('tr')!;
    for (const t of ['Bygger', 'Admin', 'Lokal', 'Rollekatalog', 'Identitetsudbyder', 'Udløbet', /indtil 2020-01-01/]) {
      expect(within(row).getByText(t)).toBeInTheDocument();
    }
    expect(screen.getAllByText('Ingen roller (standardrettighed)')).toHaveLength(2);
    expect(screen.getByText('Deaktiveret')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Brugere og deres roller' })).toBeInTheDocument();
    expect(screen.queryByText(/Viser de første/)).toBeNull();
  });

  it('says "ingen adgang" for people without roles when a role is required to log in', async () => {
    setup({ ...ADMIN_ME, requireRoleToLogin: true });
    await renderPage();
    expect(screen.getAllByText('Ingen roller (ingen adgang)')).toHaveLength(2);
  });

  it('shows an empty state, and an error with retry when the list fails', async () => {
    setup(ADMIN_ME, { 'GET /api/admin/access/users': () => json({ users: [] }) });
    const { unmount } = renderWithToasts(<UsersAdmin />);
    expect(await screen.findByText('Ingen brugere fundet')).toBeInTheDocument();
    unmount();
    setup(ADMIN_ME, { 'GET /api/admin/access/users': () => json({ error: 'x' }, 500) });
    renderWithToasts(<UsersAdmin />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Noget gik galt');
    expect(screen.getByRole('button', { name: 'Prøv igen' })).toBeInTheDocument();
  });

  it('searches via q and ignores a slow response overtaken by the newer search', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    setup(ADMIN_ME, {
      'GET /api/admin/access/users': async (url) => {
        if (url.includes('q=carla')) return json({ users: [USERS.users[1]], truncated: true });
        await firstGate;
        return json(USERS);
      },
    });
    renderWithToasts(<UsersAdmin />);
    await userEvent.type(screen.getByLabelText('Søg i brugere'), 'carla');
    await userEvent.click(screen.getByRole('button', { name: 'Søg' }));
    await screen.findByText('Carla Ny');
    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Bo Bruger')).toBeNull();
    expect(screen.getByText('Viser de første 1. Brug søgefeltet for at finde flere.')).toBeInTheDocument();
  });
});

describe('UsersAdmin — write controls by mode', () => {
  it('a local-mode access manager can grant, and revoke only local rows; a disabled user cannot be granted', async () => {
    setup();
    await renderPage();
    expect(screen.getByRole('button', { name: 'Tildel rolle til Bo Bruger' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Fjern Bygger fra Bo Bruger' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Fjern Admin fra Bo Bruger' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Tildel rolle til Dan Deaktiv' })).toBeDisabled();
    expect(screen.queryByRole('region', { name: /Roller/ })).toBeNull();
  });

  it.each([
    ['rollekatalog', ROLLEKATALOG_ME, 'Roller tildeles i Rollekatalog'],
    ['claims', CLAIMS_ME, 'Roller følger med fra login'],
    ['local with ACCESS_LOCAL_ADMIN off', LOCKED_LOCAL_ME, 'Rolleadministration er slået fra'],
  ])('%s: read-only card, no write controls and no actions column', async (_n, me, card) => {
    setup(me);
    await renderPage();
    expect(screen.getByRole('region', { name: card })).toBeInTheDocument();
    expect(writeControls()).toHaveLength(0);
    expect(screen.queryByRole('columnheader', { name: 'Handlinger' })).toBeNull();
  });

  it('claims mode: the card says where roles come from; the organisation-only sync is read once', async () => {
    const mock = setup(CLAIMS_ME, {
      'GET /api/admin/access/sync': () => json({ ...RUN, source: 'claims', syncKind: 'org_only', configIssue: null }),
    });
    await renderPage();
    const card = screen.getByRole('region', { name: 'Roller følger med fra login' });
    expect(card).toHaveTextContent('identitetsudbyderen');
    expect(card).toHaveTextContent('næste gang personen logger ind');
    await screen.findByRole('button', { name: 'Synkroniser nu' });
    expect(screen.getByText(/Organisationen hentes fra Rollekatalog\./)).toBeInTheDocument();
    expect(calls(mock, 'GET', '/api/admin/access/sync')).toHaveLength(1);
  });

  it('claims mode without Rollekatalog: no sync panel and no source line', async () => {
    setup(CLAIMS_ME, {
      'GET /api/admin/access/sync': () => json({ run: null, source: 'claims', syncKind: null, configIssue: 'not_configured' }),
      'GET /api/admin/access/org-units': () => json({ orgUnits: [] }),
    });
    await renderPage();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: 'Synkroniser nu' })).toBeNull();
    expect(screen.queryByText(/hentes fra Rollekatalog/)).toBeNull();
  });

  it('rollekatalog mode: the card names the IT system and the three roles, with the last sync time; the sync route is read once', async () => {
    const mock = setup(ROLLEKATALOG_ME);
    await renderPage();
    const card = screen.getByRole('region', { name: 'Roller tildeles i Rollekatalog' });
    expect(await within(card).findByText('os2taletiltekst')).toBeInTheDocument();
    const items = within(within(card).getByRole('list', { name: 'Roller' })).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('code')?.textContent)).toEqual(['bruger', 'bygger', 'admin']);
    expect(items[2]).toHaveTextContent('Har alle rettigheder');
    expect(screen.getByText(/Data hentes fra Rollekatalog\. Sidst synkroniseret .*2026/)).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Synkroniser nu' });
    expect(calls(mock, 'GET', '/api/admin/access/sync')).toHaveLength(1);
  });

  it('rollekatalog mode: still explains without the IT system when the run cannot be read', async () => {
    setup(ROLLEKATALOG_ME, { 'GET /api/admin/access/sync': () => json({ error: 'x' }, 500) });
    await renderPage();
    expect(screen.getByRole('region', { name: 'Roller tildeles i Rollekatalog' })).toHaveTextContent(
      'Tildel dem i Rollekatalog under løsningens it-system.',
    );
  });

  it('shows no write controls while /api/me is unknown', async () => {
    setup(ADMIN_ME, { 'GET /api/me': () => json({ error: 'x' }, 403) });
    await renderPage();
    expect(writeControls()).toHaveLength(0);
    expect(screen.getByRole('alert')).toHaveTextContent('Kunne ikke hente dine rettigheder.');
  });
});

describe('UsersAdmin — grant and revoke', () => {
  it('grants a role to the chosen user and reloads the list', async () => {
    const mock = setup(ADMIN_ME, { 'POST /api/admin/access/assignments': () => json({ assignment: assignment() }, 201) });
    await renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Tildel rolle til Carla Ny' }));
    expect(await screen.findByText('Tildel en rolle til Carla Ny.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Rolle'), 'bruger');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Tildel rolle' }));
    await waitFor(() => expect(calls(mock, 'POST', '/api/admin/access/assignments')).toHaveLength(1));
    const body = JSON.parse(calls(mock, 'POST', '/api/admin/access/assignments')[0][1].body);
    expect(body).toMatchObject({ appUserId: 'u-2', roleKey: 'bruger' });
    await waitFor(() => expect(calls(mock, 'GET', '/api/admin/access/users').length).toBeGreaterThan(1));
  });

  async function openRevoke() {
    await renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Fjern Bygger fra Bo Bruger' }));
    return screen.findByRole('dialog');
  }

  it('asks for confirmation; cancel deletes nothing', async () => {
    const mock = setup();
    const dialog = await openRevoke();
    expect(dialog).toHaveTextContent('Vil du fjerne rollen »Bygger« fra Bo Bruger?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Annuller' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(mock, 'DELETE', '/api/admin/access/assignments')).toHaveLength(0);
  });

  it('deletes on confirm, toasts and reloads', async () => {
    const mock = setup(ADMIN_ME, { 'DELETE /api/admin/access/assignments/a-1': () => json({ ok: true }) });
    const dialog = await openRevoke();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Bekræft fjernelse' }));
    expect(await screen.findByText(/er fjernet fra Bo Bruger/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(calls(mock, 'GET', '/api/admin/access/users').length).toBeGreaterThan(1));
  });

  it('shows the last-administrator refusal in the dialog and keeps it open', async () => {
    setup(ADMIN_ME, {
      'DELETE /api/admin/access/assignments/a-1': () =>
        json({ error: 'Den sidste administrator kan ikke fjernes', code: 'last_administrator' }, 409),
    });
    const dialog = await openRevoke();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Bekræft fjernelse' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Den sidste administrator kan ikke fjernes');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('UsersAdmin — Organisation section', () => {
  it('local mode: below the role table, with the write actions; the units are read once', async () => {
    const mock = setup();
    await renderPage();
    const region = await screen.findByRole('region', { name: 'Organisation' });
    expect(within(region).getByRole('button', { name: 'Opret enhed' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Slet Børn' })).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Brugere og deres roller' });
    expect(table.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(calls(mock, 'GET', '/api/admin/access/org-units')).toHaveLength(1);
  });

  it.each([
    ['claims mode without units', false, CLAIMS_ME, [], 'org_only'],
    ['claims mode with units (from the organisation-only sync)', true, CLAIMS_ME, UNITS.orgUnits, 'org_only'],
    ['claims mode, sync switched off, units left over', false, CLAIMS_ME, UNITS.orgUnits, null],
    ['rollekatalog mode without units', false, ROLLEKATALOG_ME, []],
    ['locked local mode without units', false, LOCKED_LOCAL_ME, []],
    ['local mode without units (the first can be created)', true, ADMIN_ME, []],
    ['rollekatalog mode with units', true, ROLLEKATALOG_ME, UNITS.orgUnits],
  ])('%s: section shown = %s', async (_n, shown, me, orgUnits, syncKind?) => {
    setup(me, {
      'GET /api/admin/access/org-units': () => json({ orgUnits }),
      ...(syncKind !== undefined && { 'GET /api/admin/access/sync': () => json({ run: null, source: 'claims', syncKind, configIssue: null }) }),
    });
    await renderPage();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('region', { name: 'Organisation' }) !== null).toBe(shown);
  });

  it('shows a failed org load as an error with retry inside the section', async () => {
    setup(ROLLEKATALOG_ME, { 'GET /api/admin/access/org-units': () => json({ error: 'x' }, 500) });
    await renderPage();
    const region = await screen.findByRole('region', { name: 'Organisation' });
    expect(within(region).getByRole('note')).toHaveTextContent('Skrivebeskyttet. Organisationen hentes fra Rollekatalog');
    expect(within(region).getByRole('button', { name: 'Prøv igen' })).toBeInTheDocument();
  });
});
