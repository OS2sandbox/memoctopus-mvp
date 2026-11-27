// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OrgUnitMembersDialog } from './OrgUnitMembersDialog';
import { calls, installFetch, json, renderWithToasts } from './test-helpers';

const UNIT = { uuid: '11111111-1111-4111-8111-111111111111', name: 'Børn' };
const MEMBERS_URL = `/api/admin/access/org-units/${UNIT.uuid}/members`;
const MEMBERS = {
  members: [
    { directoryUserUuid: 'd1', appUserId: 'u-1', name: 'Bo Bruger' },
    { directoryUserUuid: 'd9', appUserId: null, name: 'Synk Person' },
  ],
};
const USERS = [
  { id: 'u-1', name: 'Bo Bruger', email: 'bo@example.dk' },
  { id: 'u-2', name: 'Carla Ny', email: 'carla@example.dk' },
];
const onSaved = vi.fn();
const onOpenChange = vi.fn();

beforeEach(() => {
  onSaved.mockReset();
  onOpenChange.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

function setup(extra: Parameters<typeof installFetch>[0] = {}) {
  const mock = installFetch({
    [`GET ${MEMBERS_URL}`]: () => json(MEMBERS),
    // Server-side filter: the page is capped, so the browser could never find user 501+ by itself.
    'GET /api/admin/access/users': (url) =>
      json(url.includes('q=carla') ? { users: [USERS[1]] } : { users: USERS, truncated: true }),
    ...extra,
  });
  renderWithToasts(<OrgUnitMembersDialog open onOpenChange={onOpenChange} unit={UNIT} onSaved={onSaved} />);
  return mock;
}

describe('OrgUnitMembersDialog', () => {
  it('pre-selects current members, warns about unlinked ones and says when the user list was cut', async () => {
    setup();
    expect(await screen.findByLabelText(/Bo Bruger/)).toBeChecked();
    expect(screen.getByLabelText(/Carla Ny/)).not.toBeChecked();
    expect(screen.getByText(/1 medlem er ikke knyttet til en bruger og fjernes/)).toBeInTheDocument();
    expect(screen.getByText('Viser de første 2. Brug søgefeltet for at finde flere.')).toBeInTheDocument();
  });

  it('filters on the server with one debounced request, and saves the whole selection incl. hidden members in one PUT', async () => {
    const mock = setup({ [`PUT ${MEMBERS_URL}`]: () => json({ members: [] }) });
    await screen.findByLabelText(/Bo Bruger/);
    const before = calls(mock, 'GET', '/api/admin/access/users').length;
    await userEvent.type(screen.getByLabelText('Filtrer brugere'), 'carla');
    await waitFor(() => expect(screen.queryByLabelText(/Bo Bruger/)).toBeNull());
    expect(calls(mock, 'GET', '/api/admin/access/users')).toHaveLength(before + 1);
    await userEvent.click(screen.getByLabelText(/Carla Ny/));
    await userEvent.click(screen.getByRole('button', { name: 'Gem medlemmer' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(JSON.parse(calls(mock, 'PUT', MEMBERS_URL)[0][1].body).appUserIds.sort()).toEqual(['u-1', 'u-2']);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows the server message when saving fails', async () => {
    setup({ [`PUT ${MEMBERS_URL}`]: () => json({ error: 'Enheden styres af Rollekatalog', code: 'not_local' }, 409) });
    await screen.findByLabelText(/Bo Bruger/);
    await userEvent.click(screen.getByRole('button', { name: 'Gem medlemmer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('styres af Rollekatalog');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('shows a load error', async () => {
    setup({ [`GET ${MEMBERS_URL}`]: () => json({ error: 'x' }, 404) });
    expect(await screen.findByRole('alert')).toHaveTextContent('Ikke fundet.');
  });
});
