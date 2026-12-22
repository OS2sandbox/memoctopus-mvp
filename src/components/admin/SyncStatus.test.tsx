// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LastSyncLine, SyncStatus, type SyncRunView } from './SyncStatus';
import { ADMIN_ME, CLAIMS_ME, LOCKED_LOCAL_ME, READER_ME, ROLLEKATALOG_ME, calls, installFetch, json } from './test-helpers';
import { emptySyncCounts } from '@/lib/rollekatalog/types';
import { syncErrorMessage } from '@/lib/rollekatalog/labels.da';

afterEach(() => vi.unstubAllGlobals());

const SYNC = '/api/admin/access/sync';
const counts = { ...emptySyncCounts(), usersUpserted: 12, orgUnitsUpserted: 5, assignmentsRemoved: 2 };
const run = (over: Partial<SyncRunView> = {}): SyncRunView => ({
  id: 'r1',
  startedAt: '2026-10-05T10:00:00.000Z',
  finishedAt: '2026-10-05T10:00:03.000Z',
  status: 'success',
  counts,
  errorCode: null,
  ...over,
});
const latest = (r: SyncRunView | null, configIssue: string | null = null) => () => json({ run: r, source: 'rollekatalog', configIssue });
const failure = (status: number, code: string) => () =>
  json({ status: 'aborted', counts: emptySyncCounts(), errorCode: code, error: syncErrorMessage(code), code }, status);
const READ_ONLY_RK = { ...READER_ME, source: 'rollekatalog' as const, readOnly: true };
async function openDialog(routes: Parameters<typeof installFetch>[0]) {
  const mock = installFetch(routes);
  render(<SyncStatus me={ROLLEKATALOG_ME} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Synkroniser nu' }));
  return { mock, dialog: await screen.findByRole('dialog') };
}
const start = (dialog: HTMLElement, name = 'Start synkronisering') => userEvent.click(within(dialog).getByRole('button', { name }));

describe('visibility', () => {
  it.each([
    ['local mode, even with sync.run', ADMIN_ME],
    ['local with the kill switch off', LOCKED_LOCAL_ME],
    ['a read-only viewer without sync.run', READ_ONLY_RK],
  ])('SyncStatus renders nothing and does not fetch in %s', (_n, me) => {
    const mock = installFetch({});
    const { container } = render(<SyncStatus me={me} />);
    expect(container).toBeEmptyDOMElement();
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([['local', ADMIN_ME], ['locked local', LOCKED_LOCAL_ME], ['unknown viewer', null]])('LastSyncLine is not shown for %s', (_n, me) => {
    const mock = installFetch({});
    const { container } = render(<LastSyncLine me={me} />);
    expect(container).toBeEmptyDOMElement();
    expect(mock).not.toHaveBeenCalled();
  });
});

describe('claims mode: Rollekatalog supplies the organisation only', () => {
  const claimsLatest = (r: SyncRunView | null, configIssue: string | null = null, syncKind: 'org_only' | null = 'org_only') => () =>
    json({ run: r, source: 'claims', syncKind, configIssue });

  it.each([
    ['no run', claimsLatest(null, 'not_configured', null)],
    ['a run from before it was switched off', claimsLatest(run(), 'not_configured', null)],
    ['a failing status route', () => json({ error: 'x' }, 500)],
  ])('switched off (blank URL or ORG key), with %s: neither the panel nor the line is shown, as without the feature', async (_l, answer) => {
    const mock = installFetch({ [`GET ${SYNC}`]: answer });
    const { container } = render(
      <>
        <SyncStatus me={CLAIMS_ME} />
        <LastSyncLine me={CLAIMS_ME} />
      </>,
    );
    await waitFor(() => expect(calls(mock, 'GET', SYNC).length).toBeGreaterThan(0));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('once configured, the line names the organisation and the sync dialog says the roles are untouched', async () => {
    installFetch({ [`GET ${SYNC}`]: claimsLatest(run()) });
    render(<LastSyncLine me={CLAIMS_ME} />);
    expect(await screen.findByText(/Organisationen hentes fra Rollekatalog\. Sidst synkroniseret/)).toBeInTheDocument();
  });

  it('switched on with an unusable URL: the panel is there and says why nothing syncs', async () => {
    installFetch({ [`GET ${SYNC}`]: claimsLatest(null, 'insecure_url') });
    render(<SyncStatus me={CLAIMS_ME} />);
    expect(await screen.findByRole('button', { name: 'Synkroniser nu' })).toBeDisabled();
  });

  it('a sync and a status reload that both fail keep the panel, the dialog and its error', async () => {
    let gets = 0;
    installFetch({
      [`GET ${SYNC}`]: () => (++gets === 1 ? claimsLatest(run())() : json({ error: 'x' }, 503)),
      [`POST ${SYNC}`]: () => Promise.reject(new TypeError('offline')),
    });
    render(<SyncStatus me={CLAIMS_ME} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Synkroniser nu' }));
    await start(await screen.findByRole('dialog'));
    await waitFor(() => expect(gets).toBe(2));
    expect(within(await screen.findByRole('dialog')).getByRole('alert')).toHaveTextContent('Netværksfejl. Prøv igen.');
  });

  it('the dialog describes the organisation-only sync', async () => {
    installFetch({ [`GET ${SYNC}`]: claimsLatest(run()) });
    render(<SyncStatus me={CLAIMS_ME} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Synkroniser nu' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Rollerne kommer fra login og ændres ikke/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/brugere og roller/)).toBeNull();
  });
});

describe('SyncStatus last run', () => {
  it('shows the status, time and every counter in Danish, tolerating stored counts without the newer keys', async () => {
    installFetch({ [`GET ${SYNC}`]: latest(run({ counts: { usersUpserted: 12, assignmentsRemoved: 2 } })) });
    render(<SyncStatus me={ROLLEKATALOG_ME} />);
    expect(await screen.findByText('Gennemført')).toBeInTheDocument();
    expect(screen.getByText(/Seneste synkronisering/)).toHaveTextContent(/2026/);
    expect(screen.getByText('Brugere opdateret').closest('div')).toHaveTextContent('12');
    expect(screen.getByText('Roller fjernet').closest('div')).toHaveTextContent('2');
    expect(screen.getByText('Kredsløb i organisationen brudt').closest('div')).toHaveTextContent('0');
  });

  it('says so when nothing has run yet', async () => {
    installFetch({ [`GET ${SYNC}`]: latest(null) });
    render(<SyncStatus me={ROLLEKATALOG_ME} />);
    expect(await screen.findByText('Der er ikke kørt nogen synkronisering endnu.')).toBeInTheDocument();
  });

  it('shows a failed run with the Danish error and never the raw code', async () => {
    installFetch({ [`GET ${SYNC}`]: latest(run({ status: 'failed', errorCode: 'timeout', counts: null })) });
    render(<SyncStatus me={ROLLEKATALOG_ME} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Rollekatalog svarede ikke i tide.');
    expect(screen.getByText('Mislykkedes')).toBeInTheDocument();
    expect(screen.queryByText('timeout')).toBeNull();
  });

  it('shows an error with retry when the status cannot be loaded', async () => {
    installFetch({ [`GET ${SYNC}`]: () => json({ error: 'Forbidden' }, 403) });
    render(<SyncStatus me={ROLLEKATALOG_ME} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Du har ikke adgang til denne handling.');
    expect(screen.getByRole('button', { name: 'Prøv igen' })).toBeInTheDocument();
  });

  it('disables Synkroniser nu when Rollekatalog is not configured', async () => {
    installFetch({ [`GET ${SYNC}`]: latest(null, 'not_configured') });
    render(<SyncStatus me={ROLLEKATALOG_ME} />);
    expect(await screen.findByText(/ikke konfigureret/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Synkroniser nu' })).toBeDisabled();
  });
});

describe('Synkroniser nu', () => {
  it('asks for confirmation first without a Gennemtving option; cancel starts nothing', async () => {
    const { mock, dialog } = await openDialog({ [`GET ${SYNC}`]: latest(run()) });
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Annuller' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(mock, 'POST', SYNC)).toHaveLength(0);
  });

  it('confirming POSTs without force, closes, reports success and reloads the run', async () => {
    let gets = 0;
    const { mock, dialog } = await openDialog({
      [`GET ${SYNC}`]: () => json({ run: run({ counts: { ...counts, usersUpserted: ++gets === 1 ? 12 : 99 } }), configIssue: null }),
      [`POST ${SYNC}`]: () => json({ status: 'success', counts, errorCode: null }),
    });
    await start(dialog);
    expect(await screen.findByText('Synkroniseringen er gennemført.')).toBeInTheDocument();
    expect(JSON.parse(calls(mock, 'POST', SYNC)[0][1]!.body as string)).toEqual({});
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByText('Brugere opdateret').closest('div')).toHaveTextContent('99'));
  });

  it.each([
    ['a run already in progress', () => json({ status: 'already_running', counts: emptySyncCounts(), errorCode: 'already_running', error: 'En synkronisering kører allerede.', code: 'already_running' }, 409), 'En synkronisering kører allerede.'],
    ['a network error', () => Promise.reject(new TypeError('offline')), 'Netværksfejl. Prøv igen.'],
  ])('keeps the dialog open with the Danish message for %s', async (_l, post, message) => {
    const { dialog } = await openDialog({ [`GET ${SYNC}`]: latest(run()), [`POST ${SYNC}`]: post });
    await start(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
  });

  it('after a removal_threshold abort the Gennemtving checkbox appears, and force is sent only when ticked', async () => {
    const { mock, dialog } = await openDialog({
      [`GET ${SYNC}`]: latest(run()),
      [`POST ${SYNC}`]: (_u, init) => (JSON.parse(init!.body as string).force ? json({ status: 'success', counts, errorCode: null }) : failure(502, 'removal_threshold')()),
    });
    await start(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('usædvanligt mange');
    const box = await within(dialog).findByRole('checkbox', { name: /Gennemtving/ });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await start(dialog, 'Gennemtving synkronisering');
    expect(await screen.findByText('Synkroniseringen er gennemført.')).toBeInTheDocument();
    expect(calls(mock, 'POST', SYNC).map((c) => JSON.parse(c[1]!.body as string))).toEqual([{}, { force: true }]);
  });

  it('offers Gennemtving straight away, and keeps it, while the last stored run was stopped by the threshold', async () => {
    const { dialog } = await openDialog({ [`GET ${SYNC}`]: latest(run({ status: 'failed', errorCode: 'removal_threshold' })), [`POST ${SYNC}`]: failure(502, 'empty_response') });
    expect(within(dialog).getByRole('checkbox', { name: /Gennemtving/ })).toBeInTheDocument();
    await start(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('ingen brugere eller enheder');
    expect(within(dialog).queryByRole('checkbox')).not.toBeNull();
  });
});

describe('LastSyncLine', () => {
  it.each([
    [run(), /Sidst synkroniseret .*2026/],
    [run({ status: 'failed', errorCode: 'network' }), /mislykkedes .*Data kan være forældede/],
    [run({ status: 'running', finishedAt: null }), /En synkronisering er i gang/],
    [null, /Ikke synkroniseret endnu/],
  ])('labels the data Rollekatalog with the freshness of the last run (%#)', async (r, text) => {
    installFetch({ [`GET ${SYNC}`]: latest(r) });
    render(<LastSyncLine me={ROLLEKATALOG_ME} />);
    expect(screen.getByText('Rollekatalog')).toBeInTheDocument();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('without sync.run/access.manage it labels the source but never asks for the run (a denied read would be audited)', () => {
    const mock = installFetch({});
    render(<LastSyncLine me={READ_ONLY_RK} />);
    expect(screen.getByText('Data hentes fra Rollekatalog.')).toBeInTheDocument();
    expect(mock).not.toHaveBeenCalled();
  });

  it('degrades to just the source label when the run cannot be read', async () => {
    const mock = installFetch({ [`GET ${SYNC}`]: () => json({ error: 'x' }, 500) });
    render(<LastSyncLine me={ROLLEKATALOG_ME} />);
    await waitFor(() => expect(mock).toHaveBeenCalled());
    expect(screen.getByText('Data hentes fra Rollekatalog.')).toBeInTheDocument();
  });
});
