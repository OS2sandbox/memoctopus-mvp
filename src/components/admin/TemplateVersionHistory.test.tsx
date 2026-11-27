// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TemplateVersionHistory } from './TemplateVersionHistory';
import { installFetch, json } from './test-helpers';
import type { CentralTemplateContent, CentralTemplateVersion } from '@/lib/skabeloner/central-types';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT = '11111111-1111-4111-8111-111111111111';
const UNIT2 = '22222222-2222-4222-8222-222222222222';

const content = (over: Partial<CentralTemplateContent> = {}): CentralTemplateContent => ({
  name: 'Bestyrelse',
  description: '',
  prompt: 'Linje A\nLinje B',
  includeDeltagere: true,
  includeBeslutningspunkter: false,
  includeDagsorden: false,
  includeDato: false,
  allowUserInstruction: false,
  allowToggleOverrides: false,
  ...over,
});

const v = (over: Partial<CentralTemplateVersion>): CentralTemplateVersion => ({
  version: 1,
  changeType: 'create',
  changeNote: 'Første udgave af skabelonen',
  changedByName: 'Anne Admin',
  changedAt: '2026-10-01T10:00:00.000Z',
  content: content(),
  targets: [{ orgUnitUuid: UNIT, includeDescendants: true }],
  principalTargets: [],
  ...over,
});

// Newest first, as the route returns them.
const VERSIONS = [
  v({
    version: 3,
    changeType: 'retarget',
    changeNote: 'Gav ældreplejen adgang til skabelonen',
    changedByName: null,
    content: content({ prompt: 'Linje A\nLinje C', includeDato: true }),
    targets: [
      { orgUnitUuid: UNIT, includeDescendants: true },
      { orgUnitUuid: UNIT2, includeDescendants: false },
    ],
  }),
  v({
    version: 2,
    changeType: 'update',
    changeNote: 'Rettede anden linje og slog kategori til',
    content: content({ prompt: 'Linje A\nLinje C', includeDato: true }),
  }),
  v({ version: 1 }),
];

afterEach(() => vi.unstubAllGlobals());

const names = (uuid: string) => ({ [UNIT]: 'Børn', [UNIT2]: 'Ældre' })[uuid] ?? 'Ukendt enhed';

function setup(versions = VERSIONS) {
  installFetch({ [`GET /api/admin/central-templates/${ID}/versions`]: () => json({ versions }) });
  return render(<TemplateVersionHistory templateId={ID} unitName={names} />);
}

const other = () => screen.findByRole('list', { name: 'Øvrige ændringer' });

describe('TemplateVersionHistory', () => {
  it('lists versions newest first with type, note, author and time; selects the newest with the note before the changes', async () => {
    setup();
    const items = within(await screen.findByRole('list', { name: 'Versioner' })).getAllByRole('listitem');
    expect(items.map((li) => within(li).getByText(/^Version \d$/).textContent)).toEqual(['Version 3', 'Version 2', 'Version 1']);
    expect(within(items[0]).getByText('Tilgængelighed ændret')).toBeInTheDocument();
    expect(within(items[0]).getByText(/Ukendt ·/)).toBeInTheDocument();
    expect(within(items[1]).getByText('Ændret')).toBeInTheDocument();
    expect(within(items[1]).getByText(/Anne Admin ·/)).toBeInTheDocument();
    expect(within(items[2]).getByText('Oprettet')).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'Version 3 sammenlignet med version 2' })).toBeInTheDocument();
    const section = screen.getByRole('region', { name: 'Version 3' });
    expect(within(section).getByText('Ændringsbeskrivelse')).toBeInTheDocument();
    const text = section.textContent ?? '';
    const order = ['Gav ældreplejen adgang til skabelonen', 'Ændringer', 'Prompten er uændret.', 'Gjort tilgængelig for: Ældre'].map((t) => text.indexOf(t));
    expect(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1]))).toBe(true);
    expect(await other()).not.toHaveTextContent(/inkl\. underenheder: Ældre|modtager/i);
  });

  it('shows a unified diff for a version whose prompt changed, and the first version as all additions', async () => {
    setup();
    await screen.findByRole('list', { name: 'Versioner' });
    await userEvent.click(screen.getByRole('button', { name: /Version 2/ }));
    expect(screen.getByRole('button', { name: /Version 2/ })).toHaveAttribute('aria-pressed', 'true');
    let diff = screen.getByRole('group', { name: 'Forskel i prompt' });
    expect([...diff.querySelectorAll('[data-diff]')].map((n) => n.getAttribute('data-diff'))).toEqual(['equal', 'delete', 'insert']);
    for (const t of ['Linje B', 'Linje C', 'Tilføjet:']) expect(within(diff).getByText(t)).toBeInTheDocument();
    expect(within(diff).getByText('Fjernet:')).toBeInTheDocument();
    expect(await other()).toHaveTextContent('Kategori: Dato ændret');

    await userEvent.click(screen.getByRole('button', { name: /Version 1/ }));
    const section = screen.getByRole('region', { name: 'Version 1' });
    expect(within(section).getByText('Første udgave af skabelonen', { selector: 'p' })).toBeInTheDocument();
    expect(within(section).getByText('Prompt (første version, alt er nyt)')).toBeInTheDocument();
    expect(within(section).getByRole('list', { name: 'Øvrige ændringer' })).toHaveTextContent('Gjort tilgængelig for: Børn (inkl. underenheder)');
    diff = screen.getByRole('group', { name: 'Forskel i prompt' });
    expect([...diff.querySelectorAll('[data-diff]')].every((n) => n.getAttribute('data-diff') === 'insert')).toBe(true);
  });

  it.each([
    ['units moved', [{ orgUnitUuid: UNIT, includeDescendants: true }], [{ orgUnitUuid: UNIT2, includeDescendants: true }], ['Gjort tilgængelig for: Ældre (inkl. underenheder)', 'Ikke længere tilgængelig for: Børn']],
    ['subunits switched off', [{ orgUnitUuid: UNIT2, includeDescendants: true }], [{ orgUnitUuid: UNIT2, includeDescendants: false }], ['Tilgængelig for Ældre: kun enheden selv']],
  ])('words availability changes: %s', async (_l, before, after, texts) => {
    setup([v({ version: 2, changeType: 'retarget', changeNote: 'Flyttede adgangen', targets: after }), v({ version: 1, targets: before })]);
    const list = await other();
    for (const t of texts) expect(list).toHaveTextContent(t);
  });

  it('words role and group changes with the names they had in each version, also from a version written before roles existed', async () => {
    const before = v({ version: 1, principalTargets: [{ kind: 'role', identifier: 'a', name: 'Sagsbehandler' }] });
    const after = v({ version: 2, changeType: 'retarget', changeNote: 'Skiftede målgruppe', principalTargets: [{ kind: 'group', identifier: 'g', name: 'Socialforvaltningen' }, { kind: 'role', identifier: 'b', name: 'Leder' }] });
    const first = setup([after, before]);
    const list = await other();
    for (const t of ['Gjort tilgængelig for: Socialforvaltningen (gruppe)', 'Gjort tilgængelig for: Leder (rolle)', 'Ikke længere tilgængelig for: Sagsbehandler (rolle)']) expect(list).toHaveTextContent(t);
    first.unmount();

    const old = { ...v({ version: 1 }), principalTargets: undefined } as unknown as CentralTemplateVersion;
    setup([v({ version: 2, changeType: 'update', changeNote: 'Rettet teksten lidt', principalTargets: before.principalTargets }), old]);
    expect(await other()).toHaveTextContent('Gjort tilgængelig for: Sagsbehandler (rolle)');
  });

  it('says nothing about roles that did not change', async () => {
    const same = [{ kind: 'role' as const, identifier: 'a', name: 'Sagsbehandler' }];
    setup([v({ version: 2, changeType: 'update', changeNote: 'Slog kategorien til', content: content({ includeDato: true }), principalTargets: same }), v({ version: 1, principalTargets: same })]);
    const list = await other();
    expect(list).toHaveTextContent('Kategori: Dato ændret');
    expect(list).not.toHaveTextContent('Sagsbehandler');
  });

  it('shows an error', async () => {
    installFetch({ [`GET /api/admin/central-templates/${ID}/versions`]: () => json({ error: 'x' }, 404) });
    render(<TemplateVersionHistory templateId={ID} unitName={names} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Ikke fundet.');
  });
});
