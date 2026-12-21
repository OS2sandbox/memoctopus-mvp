// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeResponse } from '@/lib/authz/me';
import { OrganisationAdmin } from './OrganisationAdmin';
import { useOrgUnits } from './useOrgUnits';
import { ADMIN_ME, LOCKED_LOCAL_ME, ROLLEKATALOG_ME, calls, installFetch, json, renderWithToasts } from './test-helpers';

const ROOT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const SYNCED = '33333333-3333-4333-8333-333333333333';
const UNITS = {
  orgUnits: [
    { uuid: CHILD, name: 'Børn', parentUuid: ROOT, source: 'local', memberCount: 2 },
    { uuid: ROOT, name: 'Kommune', parentUuid: null, source: 'local', memberCount: 0 },
    { uuid: SYNCED, name: 'Synkroniseret', parentUuid: ROOT, source: 'rollekatalog', memberCount: 5 },
  ],
};
const MEMBERS = {
  members: [
    { directoryUserUuid: 'd1', appUserId: null, name: 'Bo Bruger', email: 'bo@example.dk' },
    { directoryUserUuid: 'd2', appUserId: null, name: 'Carla Ny', email: null },
  ],
};
const membersGet = (uuid: string) => `GET /api/admin/access/org-units/${uuid}/members`;

afterEach(() => vi.unstubAllGlobals());

// The users page feeds the section; this harness does the same with the real hook.
let currentMe: MeResponse = ADMIN_ME;
function Harness() {
  return <OrganisationAdmin me={currentMe} org={useOrgUnits()} />;
}
async function setup(me = ADMIN_ME, extra: Parameters<typeof installFetch>[0] = {}) {
  currentMe = me;
  const mock = installFetch({ 'GET /api/admin/access/org-units': () => json(UNITS), ...extra });
  renderWithToasts(<Harness />);
  await screen.findByText('Kommune');
  return mock;
}
const dialogButton = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name });

describe('OrganisationAdmin — tree', () => {
  it('renders units depth-first with member counts, and conveys depth to screen readers', async () => {
    await setup();
    expect(screen.getByRole('heading', { level: 2, name: 'Organisation' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Organisationsenheder' })).toBeInTheDocument();
    const names = screen.getAllByText(/^(Kommune|Børn|Synkroniseret)$/);
    expect(names.map((n) => n.textContent)).toEqual(['Kommune', 'Børn', 'Synkroniseret']);
    expect(names.map((n) => n.getAttribute('data-depth'))).toEqual(['0', '1', '1']);
    const row = screen.getByText('Børn').closest('tr')!;
    expect(row).toHaveTextContent('Niveau 2: Børn');
    expect(within(row).getAllByRole('cell')[1]).toHaveTextContent('2');
    expect(screen.getByText('Kommune').closest('td')!).not.toHaveTextContent('Niveau');
  });

  it.each([
    [() => json({ orgUnits: [] }), 'Ingen organisationsenheder'],
    [() => json({ error: 'Forbidden' }, 403), 'Du har ikke adgang til denne handling.'],
  ])('shows the empty state or the load error', async (handler, text) => {
    currentMe = ADMIN_ME;
    installFetch({ 'GET /api/admin/access/org-units': handler });
    renderWithToasts(<Harness />);
    expect(screen.getByRole('status')).toHaveTextContent('Indlæser');
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});

describe('OrganisationAdmin — per mode', () => {
  it('local mode: create, and edit/delete/members on local units only', async () => {
    await setup();
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Enhed', 'Medlemmer', 'Handlinger']);
    for (const b of ['Opret enhed', 'Rediger Børn', 'Slet Børn', 'Rediger medlemmer i Børn']) {
      expect(screen.getByRole('button', { name: b })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: /^(Rediger|Slet).*Synkroniseret$/ })).toBeNull();
    expect(screen.getByText('Styres af Rollekatalog')).toBeInTheDocument();
  });

  it.each([
    [LOCKED_LOCAL_ME, 'Skrivebeskyttet. Den lokale organisationsadministration er slået fra.'],
    [ROLLEKATALOG_ME, 'Skrivebeskyttet. Organisationen hentes fra Rollekatalog og kan ikke ændres her.'],
  ])('read-only (%#): one note, no write actions or actions column, members still viewable', async (me, note) => {
    await setup(me);
    expect(screen.getByRole('note')).toHaveTextContent(note);
    expect(screen.queryByRole('button', { name: /^(Opret|Rediger|Slet)/ })).toBeNull();
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Enhed', 'Medlemmer']);
    expect(screen.getByRole('button', { name: 'Vis medlemmer af Børn' })).toBeInTheDocument();
  });
});

describe('OrganisationAdmin — member panel', () => {
  it('expands lazily under the row, fetches once, and collapses again', async () => {
    const mock = await setup(ROLLEKATALOG_ME, { [membersGet(SYNCED)]: () => json(MEMBERS) });
    const fetched = () => calls(mock, 'GET', `/api/admin/access/org-units/${SYNCED}/members`);
    expect(fetched()).toHaveLength(0);
    const toggle = screen.getByRole('button', { name: 'Vis medlemmer af Synkroniseret' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', `unit-members-${SYNCED}`);
    await userEvent.click(toggle);

    const list = await screen.findByRole('list', { name: 'Medlemmer af Synkroniseret' });
    expect(within(list).getByText('bo@example.dk')).toBeInTheDocument();
    expect(within(list).getByText('Carla Ny')).toBeInTheDocument();
    expect(screen.getByText('Synkroniseret').closest('tr')!.nextElementSibling).toContainElement(list);
    const open = screen.getByRole('button', { name: 'Skjul medlemmer af Synkroniseret' });
    expect(open).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(open);
    expect(screen.queryByRole('list', { name: 'Medlemmer af Synkroniseret' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Vis medlemmer af Synkroniseret' }));
    expect(await screen.findByRole('list', { name: 'Medlemmer af Synkroniseret' })).toBeInTheDocument();
    expect(fetched()).toHaveLength(1);
  });

  it('shows a loading state, an empty state and an error with retry', async () => {
    let attempt = 0;
    let release: (r: Response) => void = () => {};
    await setup(ROLLEKATALOG_ME, {
      [membersGet(SYNCED)]: () => new Promise<Response>((res) => (release = res)),
      [membersGet(CHILD)]: () => json({ members: [] }),
      [membersGet(ROOT)]: () => (++attempt === 1 ? json({ error: 'x' }, 500) : json(MEMBERS)),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Vis medlemmer af Synkroniseret' }));
    expect(await screen.findByText('Indlæser medlemmer …')).toBeInTheDocument();
    release(new Response(JSON.stringify(MEMBERS), { status: 200 }));
    expect(await screen.findByText('Bo Bruger')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Vis medlemmer af Børn' }));
    expect(await screen.findByText('Ingen medlemmer')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Vis medlemmer af Kommune' }));
    await userEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Prøv igen' }));
    expect(await screen.findByRole('list', { name: 'Medlemmer af Kommune' })).toBeInTheDocument();
  });

  it('local mode: saving members in the dialog reloads the open panel', async () => {
    const mock = await setup(ADMIN_ME, {
      [membersGet(CHILD)]: () => json(MEMBERS),
      'GET /api/admin/access/users': () => json({ users: [] }),
      [`PUT /api/admin/access/org-units/${CHILD}/members`]: () => json({ members: [] }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Vis medlemmer af Børn' }));
    expect(await screen.findByRole('list', { name: 'Medlemmer af Børn' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rediger medlemmer i Børn' }));
    await userEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Gem medlemmer' }));
    await waitFor(() => expect(calls(mock, 'PUT', `/api/admin/access/org-units/${CHILD}/members`)).toHaveLength(1));
    await waitFor(() => expect(calls(mock, 'GET', `/api/admin/access/org-units/${CHILD}/members`).length).toBeGreaterThan(2));
  });
});

describe('OrganisationAdmin — create, edit, delete', () => {
  it('validates the name, then creates a trimmed unit under the chosen parent and reloads', async () => {
    const mock = await setup(ADMIN_ME, { 'POST /api/admin/access/org-units': () => json({ orgUnit: {} }, 201) });
    await userEvent.click(screen.getByRole('button', { name: 'Opret enhed' }));
    await userEvent.click(dialogButton('Opret'));
    expect(screen.getByText('Angiv et navn')).toBeInTheDocument();
    expect(calls(mock, 'POST', '/api/admin/access/org-units')).toHaveLength(0);

    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Navn'), '  Ældre  ');
    await userEvent.selectOptions(within(dialog).getByLabelText('Overordnet enhed'), ROOT);
    await userEvent.click(dialogButton('Opret'));
    expect(await screen.findByText('Enheden er oprettet')).toBeInTheDocument();
    expect(JSON.parse(calls(mock, 'POST', '/api/admin/access/org-units')[0][1].body)).toEqual({ name: 'Ældre', parentUuid: ROOT });
    await waitFor(() => expect(calls(mock, 'GET', '/api/admin/access/org-units').length).toBeGreaterThan(1));
  });

  it('edit sends only the changed fields and offers no cycle-causing parents', async () => {
    const mock = await setup(ADMIN_ME, { [`PATCH /api/admin/access/org-units/${ROOT}`]: () => json({ orgUnit: {} }) });
    await userEvent.click(screen.getByRole('button', { name: 'Rediger Kommune' }));
    const dialog = screen.getByRole('dialog');
    const options = within(within(dialog).getByLabelText('Overordnet enhed')).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Øverste niveau (ingen overordnet enhed)']);
    const name = within(dialog).getByLabelText('Navn');
    await userEvent.clear(name);
    await userEvent.type(name, 'Hele kommunen');
    await userEvent.click(dialogButton('Gem'));
    await waitFor(() => expect(calls(mock, 'PATCH', `/api/admin/access/org-units/${ROOT}`)).toHaveLength(1));
    expect(JSON.parse(calls(mock, 'PATCH', `/api/admin/access/org-units/${ROOT}`)[0][1].body)).toEqual({ name: 'Hele kommunen' });
  });

  it('shows the server message when a move is refused', async () => {
    await setup(ADMIN_ME, {
      [`PATCH /api/admin/access/org-units/${CHILD}`]: () => json({ error: 'Flytningen ville skabe en løkke', code: 'cycle' }, 409),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Rediger Børn' }));
    await userEvent.selectOptions(within(screen.getByRole('dialog')).getByLabelText('Overordnet enhed'), '');
    await userEvent.click(dialogButton('Gem'));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('løkke');
  });

  it('confirms before deleting and keeps the dialog open on a 409', async () => {
    const mock = await setup(ADMIN_ME, {
      [`DELETE /api/admin/access/org-units/${ROOT}`]: () => json({ error: 'Enheden har underenheder', code: 'has_children' }, 409),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Slet Kommune' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Vil du slette enheden »Kommune«?');
    expect(calls(mock, 'DELETE', '/api/admin/access/org-units')).toHaveLength(0);
    await userEvent.click(dialogButton('Bekræft sletning'));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('underenheder');
  });

  it('deletes on confirm, toasts and reloads', async () => {
    const mock = await setup(ADMIN_ME, { [`DELETE /api/admin/access/org-units/${CHILD}`]: () => json({ ok: true }) });
    await userEvent.click(screen.getByRole('button', { name: 'Slet Børn' }));
    await userEvent.click(dialogButton('Bekræft sletning'));
    expect(await screen.findByText('Enheden er slettet')).toBeInTheDocument();
    await waitFor(() => expect(calls(mock, 'GET', '/api/admin/access/org-units').length).toBeGreaterThan(1));
  });
});
