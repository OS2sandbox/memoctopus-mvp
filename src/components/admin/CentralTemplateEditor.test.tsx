// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CentralTemplateEditor } from './CentralTemplateEditor';
import { formatTime } from './central-template-utils';
import { calls, installFetch, json, renderWithToasts } from './test-helpers';
import type { CentralCatalogueEntry, CentralScopeOrgUnit, CentralTemplateAdmin } from '@/lib/skabeloner/central-types';

const ROOT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const UNITS: CentralScopeOrgUnit[] = [
  { uuid: CHILD, name: 'Børn', parentUuid: ROOT },
  { uuid: ROOT, name: 'Kommune', parentUuid: null },
  { uuid: OTHER, name: 'Andet', parentUuid: null },
];

const FLAGS_OFF = { includeDeltagere: false, includeBeslutningspunkter: false, includeDagsorden: false, includeDato: false, allowUserInstruction: false, allowToggleOverrides: false };
const TEMPLATE: CentralTemplateAdmin = {
  ...FLAGS_OFF, id: ID, name: 'Bestyrelse', description: 'Standard', prompt: 'Linje A\nLinje B', includeDeltagere: true,
  status: 'active', currentVersion: 3, targets: [{ orgUnitUuid: CHILD, includeDescendants: true, name: 'Børn' }], principalTargets: [],
  createdAt: '2026-10-01T10:00:00.000Z', updatedAt: '2026-10-02T10:00:00.000Z', createdByName: 'Anne Admin',
  lastEditedByName: 'Bo Beslutter', lastEditedAt: '2026-10-02T11:30:00.000Z',
};
const pt = (kind: 'role' | 'group', identifier: string, name: string, status: 'active' | 'inactive', holders: number) => ({ kind, identifier, name, status, holders });

const NOTE = 'Rettede formuleringen i prompten';

afterEach(() => vi.unstubAllGlobals());

function setup(
  template: CentralTemplateAdmin | null,
  routes: Parameters<typeof installFetch>[0] = {},
  extra: Partial<React.ComponentProps<typeof CentralTemplateEditor>> = {},
) {
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  const mock = installFetch(routes);
  renderWithToasts(
    <CentralTemplateEditor open onOpenChange={onOpenChange} template={template} units={UNITS} onSaved={onSaved} {...extra} />,
  );
  return { mock, onSaved, onOpenChange };
}

const saveButton = (name: RegExp | string) => screen.getByRole('button', { name });
const body = (mock: ReturnType<typeof installFetch>, method: string, prefix: string) =>
  JSON.parse(calls(mock, method, prefix)[0][1]!.body as string);
const type = (label: string, text: string) => userEvent.type(screen.getByLabelText(label), text);
const POST_OK = { 'POST /api/admin/central-templates': () => json({ template: TEMPLATE }, 201) };
const PUT_URL = `/api/admin/central-templates/${ID}`;

describe('CentralTemplateEditor — create', () => {
  it('disables save and states the reason until everything is valid; the note counter ignores surrounding whitespace', async () => {
    setup(null);
    const save = saveButton('Opret skabelon');
    expect(save).toBeDisabled();
    expect(screen.getByText('Angiv et navn')).toBeInTheDocument();
    await type('Navn', 'Ny skabelon');
    expect(screen.getByText('Angiv en prompt')).toBeInTheDocument();
    await type('Prompt', 'Skriv kort');
    expect(save).toHaveAccessibleDescription('Beskriv ændringen (mindst 10 tegn)');
    await type('Ændringsbeskrivelse', '   kort   ');
    expect(screen.getByText('4 / 10 tegn mindst')).toBeInTheDocument();
    expect(save).toBeDisabled();
    await type('Ændringsbeskrivelse', ' og klar');
    expect(save).toBeEnabled();
    expect(screen.queryByText('Beskriv ændringen (mindst 10 tegn)')).toBeNull();
  });

  it('posts content, units from separate trees and the trimmed note (never an owner), then reports success', async () => {
    const { mock, onSaved, onOpenChange } = setup(null, POST_OK);
    await type('Navn', 'Ny skabelon');
    await type('Prompt', 'Skriv kort');
    await userEvent.click(screen.getByLabelText('Til rådighed for: Børn'));
    await userEvent.click(screen.getByLabelText('Til rådighed for: Andet'));
    await type('Ændringsbeskrivelse', `  ${NOTE}  `);
    await userEvent.click(saveButton('Opret skabelon'));
    expect(body(mock, 'POST', '/api/admin/central-templates')).toEqual({
      ...FLAGS_OFF, name: 'Ny skabelon', description: '', prompt: 'Skriv kort', principalTargets: [], changeNote: NOTE,
      targets: [{ orgUnitUuid: CHILD, includeDescendants: true }, { orgUnitUuid: OTHER, includeDescendants: true }],
    });
    expect(onSaved).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('offers every unit, warns about zero recipients and keeps both user permissions off by default', () => {
    setup(null);
    for (const name of ['Kommune', 'Børn', 'Andet']) expect(screen.getByLabelText(`Til rådighed for: ${name}`)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Skabelonen er ikke til rådighed for nogen');
    expect(screen.getByRole('switch', { name: /egen instruktion/ })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: /slå kategorier til og fra/ })).not.toBeChecked();
    expect(screen.getByText(/Slået fra: prompten bruges uændret/)).toBeInTheDocument();
    expect(screen.getByText(/Slået fra: kategorierne ovenfor er faste/)).toBeInTheDocument();
  });

  it('shows the server message when the API refuses', async () => {
    setup(null, { 'POST /api/admin/central-templates': () => json({ error: 'En valgt enhed findes ikke', code: 'target_unknown' }, 400) });
    await type('Navn', 'N');
    await type('Prompt', 'P');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Opret skabelon'));
    expect(await screen.findByRole('alert')).toHaveTextContent('En valgt enhed findes ikke');
  });
});

describe('CentralTemplateEditor — edit', () => {
  it('is a labelled dialog that shows the version and last editor, and requires a real change', () => {
    setup(TEMPLATE);
    expect(screen.getByRole('dialog', { name: 'Rediger central skabelon' })).toBeInTheDocument();
    for (const l of ['Navn', 'Prompt', 'Ændringsbeskrivelse']) expect(screen.getByLabelText(l)).toBeRequired();
    expect(screen.getByRole('group', { name: 'Hvem skal have skabelonen til rådighed?' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Kategorier' })).toBeInTheDocument();
    expect(screen.getByText('Version 3').closest('p')).toHaveTextContent(`Senest ændret af Bo Beslutter, ${formatTime('2026-10-02T11:30:00.000Z')}`);
    expect(saveButton('Gem ændringer')).toBeDisabled();
    expect(screen.getByText('Ingen ændringer at gemme')).toBeInTheDocument();
    cleanup();
    setup({ ...TEMPLATE, lastEditedByName: null });
    expect(screen.getByText('Version 3').closest('p')).toHaveTextContent('Senest ændret af ukendt,');
  });

  it('sends baseVersion, the note and only what changed', async () => {
    const { mock, onSaved } = setup(TEMPLATE, { [`PUT ${PUT_URL}`]: () => json({ template: { ...TEMPLATE, currentVersion: 4 } }) });
    await userEvent.clear(screen.getByLabelText('Navn'));
    await type('Navn', 'Nyt navn');
    await userEvent.click(screen.getByRole('switch', { name: /egen instruktion/ }));
    await type('Ændringsbeskrivelse', NOTE);
    expect(screen.getByRole('region', { name: 'Dette gemmer du' })).toHaveTextContent('Navn ændres');
    await userEvent.click(saveButton('Gem ændringer'));
    expect(body(mock, 'PUT', PUT_URL)).toEqual({ baseVersion: 3, changeNote: NOTE, name: 'Nyt navn', allowUserInstruction: true });
    expect(onSaved).toHaveBeenCalled();
  });

  it('sends targets only when the recipients changed', async () => {
    const { mock } = setup(TEMPLATE, { [`PUT ${PUT_URL}`]: () => json({ template: TEMPLATE }) });
    await userEvent.click(screen.getByLabelText('Inkl. underenheder: Børn'));
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Gem ændringer'));
    expect(body(mock, 'PUT', PUT_URL)).toEqual({ baseVersion: 3, changeNote: NOTE, targets: [{ orgUnitUuid: CHILD, includeDescendants: false }] });
  });
});

describe('CentralTemplateEditor — concurrent edit', () => {
  const LATEST: CentralTemplateAdmin = { ...TEMPLATE, currentVersion: 5, prompt: 'Linje A\nLinje fra kollega', includeDato: true };

  async function conflict(latest = LATEST) {
    const put = vi.fn(() => json({ error: 'x', code: 'version_conflict', currentVersion: 5 }, 409));
    const view = setup(TEMPLATE, { [`PUT ${PUT_URL}`]: put, [`GET ${PUT_URL}`]: () => json({ template: latest }) });
    await userEvent.clear(screen.getByLabelText('Prompt'));
    await type('Prompt', 'Min egen tekst');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Gem ændringer'));
    return { ...view, put };
  }
  const reload = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Genindlæs' }));
    return screen.findByRole('region', { name: 'Seneste gemte version' });
  };

  it('blocks saving with the Danish message; reload keeps my text against the saved version; a second save uses the new version', async () => {
    const { onOpenChange, onSaved, put } = await conflict();
    expect(await screen.findByRole('alert')).toHaveTextContent('Skabelonen er ændret af en anden (version 5). Genindlæs for at se ændringerne.');
    expect(saveButton('Gem ændringer')).toBeDisabled();
    expect(screen.getByText('Genindlæs den gemte version, før du gemmer')).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    const panel = await reload();
    expect(within(panel).getByText(/version 5/)).toBeInTheDocument();
    expect(within(panel).getByText('Linje fra kollega')).toBeInTheDocument();
    expect(within(panel).getByText('Min egen tekst')).toBeInTheDocument();
    expect(screen.getByLabelText('Prompt')).toHaveValue('Min egen tekst');
    expect(screen.getByLabelText('Ændringsbeskrivelse')).toHaveValue(NOTE);

    put.mockImplementation(() => json({ template: { ...LATEST, currentVersion: 6 } }));
    await userEvent.click(saveButton('Gem ændringer'));
    expect(put).toHaveBeenCalledTimes(2);
    expect(JSON.parse((put.mock.calls[1] as unknown as [string, RequestInit])[1].body as string).baseVersion).toBe(5);
  });

  it('can discard my changes and adopt the saved version', async () => {
    await conflict();
    await reload();
    await userEvent.click(await screen.findByRole('button', { name: /Kassér mine ændringer/ }));
    expect(screen.getByLabelText('Prompt')).toHaveValue(LATEST.prompt);
    expect(screen.queryByRole('region', { name: 'Seneste gemte version' })).toBeNull();
    expect(screen.getByText('Version 5')).toBeInTheDocument();
  });

  it('blocks saving when the other person archived it meanwhile', async () => {
    await conflict({ ...LATEST, status: 'archived' });
    await reload();
    expect(saveButton('Gem ændringer')).toBeDisabled();
    expect(screen.getByText('Skabelonen er arkiveret. Gendan den, før du ændrer den')).toBeInTheDocument();
  });
});

describe('CentralTemplateEditor — closing with unsaved text', () => {
  const confirmDialog = () => screen.queryByRole('dialog', { name: 'Kassér ændringer?' });

  it('closes at once on Escape or Annuller while nothing has changed', async () => {
    const { onOpenChange } = setup(null);
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(confirmDialog()).toBeNull();
    cleanup();
    const edit = setup(TEMPLATE);
    await userEvent.click(screen.getByRole('button', { name: 'Annuller' }));
    expect(edit.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('asks before Escape discards typed text: "Fortsæt redigering" keeps it, "Kassér og luk" closes', async () => {
    const { onOpenChange } = setup(null);
    await type('Prompt', 'En lang prompt jeg ikke vil miste');
    await userEvent.keyboard('{Escape}');
    expect(await screen.findByRole('dialog', { name: 'Kassér ændringer?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Fortsæt redigering' }));
    expect(confirmDialog()).toBeNull();
    expect(screen.getByLabelText('Prompt')).toHaveValue('En lang prompt jeg ikke vil miste');
    expect(onOpenChange).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: 'Kassér og luk' }));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ['a started change note, then Annuller', async () => { await type('Ændringsbeskrivelse', 'halvt skrevet'); await userEvent.click(screen.getByRole('button', { name: 'Annuller' })); }],
    ['a click outside the dialog', async () => { await type('Prompt', ' ekstra'); await userEvent.setup({ pointerEventsCheck: 0 }).click(document.querySelector('.bg-black\\/40') as HTMLElement); }],
  ])('asks after %s on an existing template', async (_l, act) => {
    const { onOpenChange } = setup(TEMPLATE);
    await act();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: 'Kassér ændringer?' })).toBeInTheDocument();
  });

  it('cannot be closed by Escape while a save is in flight; a successful save closes without asking', async () => {
    let finish!: () => void;
    const pending = new Promise<Response>((resolve) => {
      finish = () => resolve(new Response(JSON.stringify({ template: TEMPLATE }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    });
    const { onOpenChange, onSaved } = setup(TEMPLATE, { [`PUT ${PUT_URL}`]: () => pending });
    await type('Prompt', ' ekstra');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Gem ændringer'));
    expect(await screen.findByRole('button', { name: 'Gemmer …' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    finish();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

const CATALOGUE: CentralCatalogueEntry[] = [
  { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler', source: 'rollekatalog', active: true, holders: 4 },
  { kind: 'group', identifier: 'social', name: 'Socialforvaltningen', source: 'config', active: true, holders: 2 },
  { kind: 'role', identifier: 'gammel', name: 'Gammel rolle', source: 'rollekatalog', active: false, holders: 0 },
];

describe('CentralTemplateEditor — role/group targets', () => {
  // Claims mode: roles and groups can be targeted (the roles route says canTarget).
  const CLAIMS = { catalogue: CATALOGUE, canTargetPrincipals: true };
  const LOCKED = { catalogue: CATALOGUE, canTargetPrincipals: false, targetLockedReason: 'needs_claims' as const };
  const pick = (name: string) => userEvent.click(screen.getByLabelText(name));

  it('without org units there is no unit picker; a role alone lifts the warning, counts as unsaved, and roles are sent as kind and identifier only', async () => {
    const { mock } = setup(null, POST_OK, { ...CLAIMS, units: [] });
    expect(screen.queryByText('Hvem skal have skabelonen til rådighed?')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Ingen roller, grupper eller enheder er valgt');
    await pick('Til rådighed for rolle: Sagsbehandler');
    expect(screen.queryByRole('status')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Annuller' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Fortsæt redigering' }));
    await type('Navn', 'Ny skabelon');
    await type('Prompt', 'Skriv kort');
    await pick('Til rådighed for gruppe: Socialforvaltningen');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Opret skabelon'));
    const sent = body(mock, 'POST', '/api/admin/central-templates');
    expect(sent.targets).toEqual([]);
    expect(sent.principalTargets).toEqual([{ kind: 'role', identifier: 'sagsbehandler' }, { kind: 'group', identifier: 'social' }]);
  });

  it('editing: chosen roles show name and identifier, withdrawn or unknown ones are flagged, and a removal is sent as the new list', async () => {
    const withTargets = { ...TEMPLATE, principalTargets: [pt('role', 'sagsbehandler', 'Sagsbehandler', 'active', 4), pt('role', 'gammel', 'Gammel rolle', 'inactive', 0), pt('group', 'findes-ikke', 'Slettet gruppe', 'active', 1)] };
    const { mock } = setup(withTargets, { [`PUT ${PUT_URL}`]: () => json({ template: withTargets }) }, CLAIMS);
    const chosen = screen.getByRole('list', { name: 'Valgte roller og grupper' });
    expect(within(chosen).getByText('Sagsbehandler')).toBeInTheDocument();
    expect(within(chosen).getByText('sagsbehandler')).toBeInTheDocument();
    // The withdrawn one and the one the catalogue no longer knows are flagged; the healthy one is not.
    expect(within(chosen).getAllByText('ukendt/inaktiv')).toHaveLength(2);
    await userEvent.click(within(chosen).getByRole('button', { name: 'Fjern rolle: Gammel rolle' }));
    expect(screen.getByRole('region', { name: 'Dette gemmer du' })).toHaveTextContent('Ikke længere tilgængelig for: Gammel rolle (rolle)');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Gem ændringer'));
    expect(body(mock, 'PUT', PUT_URL)).toEqual({ baseVersion: 3, changeNote: NOTE, principalTargets: [{ kind: 'role', identifier: 'sagsbehandler' }, { kind: 'group', identifier: 'findes-ikke' }] });
  });

  it('when the catalogue failed to load, targets keep the server status and nothing can be added', () => {
    const t = { ...TEMPLATE, principalTargets: [pt('role', 'sagsbehandler', 'Sagsbehandler', 'active', 4), pt('role', 'gammel', 'Gammel rolle', 'inactive', 0)] };
    setup(t, {}, { catalogue: [], catalogueLoaded: false, canTargetPrincipals: true });
    expect(within(screen.getByRole('list', { name: 'Valgte roller og grupper' })).getAllByText('ukendt/inaktiv')).toHaveLength(1);
    expect(screen.queryByLabelText('Søg i roller og grupper')).toBeNull();
  });

  it('the picker offers active entries only, searches name and identifier, shows holders, and says when the catalogue is empty', async () => {
    setup(null, {}, { ...CLAIMS, catalogue: [{ ...CATALOGUE[0], holders: 0 }, { ...CATALOGUE[1], holders: 12 }, CATALOGUE[2]] });
    const list = screen.getByRole('list', { name: 'Roller og grupper' });
    expect(within(list).getByText('0 personer har den ved seneste login')).toBeInTheDocument();
    expect(within(list).getByText('12 personer har den')).toBeInTheDocument();
    expect(screen.queryByLabelText('Til rådighed for rolle: Gammel rolle')).toBeNull();
    await type('Søg i roller og grupper', 'soc');
    expect(screen.queryByLabelText('Til rådighed for rolle: Sagsbehandler')).toBeNull();
    await userEvent.clear(screen.getByLabelText('Søg i roller og grupper'));
    await type('Søg i roller og grupper', 'sagsb');
    await pick('Til rådighed for rolle: Sagsbehandler');
    expect(within(screen.getByRole('list', { name: 'Valgte roller og grupper' })).getByText('0 personer har den ved seneste login')).toBeInTheDocument();
    await type('Søg i roller og grupper', 'zzz');
    expect(screen.getByText('Ingen roller eller grupper matcher')).toBeInTheDocument();
    cleanup();
    setup(null, {}, { catalogue: [], canTargetPrincipals: true });
    expect(screen.getByText(/Rollekataloget er tomt/)).toBeInTheDocument();
  });

  it('outside claims mode the picker gives the reason (also by default), units stay, and existing roles are read-only and not sent', async () => {
    setup(null, {}, { catalogue: CATALOGUE, targetLockedReason: 'needs_claims' });
    expect(screen.queryByLabelText('Søg i roller og grupper')).toBeNull();
    expect(screen.getByText(/kun vælges, når rollerne kommer fra brugernes login/)).toBeInTheDocument();
    expect(screen.getByLabelText('Til rådighed for: Kommune')).toBeInTheDocument();
    cleanup();
    setup(null, {}, { ...LOCKED, accessSource: 'local' });
    expect(screen.getByText(/mens rollerne styres i appen/)).toBeInTheDocument();
    expect(screen.getByText(/appen sættes til ACCESS_SOURCE=claims/)).toBeInTheDocument();
    cleanup();

    const t = { ...TEMPLATE, principalTargets: [pt('role', 'sagsbehandler', 'Sagsbehandler', 'active', 4)] };
    const { mock } = setup(t, { [`PUT ${PUT_URL}`]: () => json({ template: t }) }, LOCKED);
    expect(within(screen.getByRole('list', { name: 'Valgte roller og grupper' })).getByText('Sagsbehandler')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Fjern rolle/ })).toBeNull();
    await userEvent.clear(screen.getByLabelText('Navn'));
    await type('Navn', 'Nyt');
    await type('Ændringsbeskrivelse', NOTE);
    await userEvent.click(saveButton('Gem ændringer'));
    expect(body(mock, 'PUT', PUT_URL)).not.toHaveProperty('principalTargets');
  });
});
