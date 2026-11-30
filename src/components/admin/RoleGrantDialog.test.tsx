// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RoleGrantDialog } from './RoleGrantDialog';
import { json, renderWithToasts } from './test-helpers';

const fetchMock = vi.fn();
const onGranted = vi.fn();
const onOpenChange = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  onGranted.mockReset();
  onOpenChange.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  renderWithToasts(
    <RoleGrantDialog open onOpenChange={onOpenChange} user={{ id: 'user-9', name: 'Bo Bruger' }} onGranted={onGranted} />,
  );
});
afterEach(() => vi.unstubAllGlobals());

const submit = () => userEvent.click(screen.getByRole('button', { name: 'Tildel rolle' }));

describe('RoleGrantDialog', () => {
  it('requires a role, and a stop date after the start date (which is itself not covered)', async () => {
    expect(screen.getByLabelText('Gælder indtil (valgfri)')).toHaveAccessibleDescription(/gælder ikke selve datoen/);
    await submit();
    expect(screen.getByText('Vælg en rolle')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Rolle'), 'bruger');
    await userEvent.type(screen.getByLabelText('Startdato (valgfri)'), '2026-05-02');
    await userEvent.type(screen.getByLabelText('Gælder indtil (valgfri)'), '2026-05-02');
    await submit();
    expect(screen.getByText('Slutdato skal ligge efter startdato')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the grant, toasts, reloads and closes', async () => {
    fetchMock.mockReturnValue(json({ assignment: { id: 'a1' } }, 201));
    await userEvent.selectOptions(screen.getByLabelText('Rolle'), 'bygger');
    await userEvent.type(screen.getByLabelText('Startdato (valgfri)'), '2026-01-01');
    await submit();
    await waitFor(() => expect(onGranted).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/access/assignments');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      appUserId: 'user-9',
      roleKey: 'bygger',
      startDate: '2026-01-01',
      stopDate: null,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(await screen.findByText(/er tildelt Bo Bruger/)).toBeInTheDocument();
  });

  it('shows the server message and stays open on 409', async () => {
    fetchMock.mockReturnValue(json({ error: 'Rollen er allerede tildelt', code: 'already_assigned' }, 409));
    await userEvent.selectOptions(screen.getByLabelText('Rolle'), 'bruger');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Rollen er allerede tildelt');
    expect(onGranted).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
