'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ErrorBanner } from '@/components/ui/error-banner';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useMe } from '@/lib/hooks/use-me';
import type { CentralCatalogueEntry, CentralScopeOrgUnit, CentralTemplateAdmin, CentralTemplateListItem } from '@/lib/skabeloner/central-types';
import { apiRequest } from './api';
import { AdminPage } from './AdminPage';
import { CentralTemplateEditor } from './CentralTemplateEditor';
import { CentralTemplatesStateDialog, type StateChange } from './CentralTemplatesStateDialog';
import {
  FLAG_TEXT,
  NO_HOLDERS_TEXT,
  audienceEntries,
  formatTime,
  truncateAudience,
  emptyAudienceHint,
  sharingModeNote,
  type SharingContext,
  type SharingSource,
  type TargetLockedReason,
  unitNameLookup,
} from './central-template-utils';
import { TemplateVersionHistory } from './TemplateVersionHistory';

type Filter = 'active' | 'archived' | 'all';
type EditorState = { open: false } | { open: true; template: CentralTemplateAdmin | null };

export function CentralTemplatesAdmin() {
  const { data: me, loading: meLoading, error: meError } = useMe();
  const [filter, setFilter] = useState<Filter>('active');
  const [templates, setTemplates] = useState<CentralTemplateListItem[]>([]);
  // null until a scope request has succeeded: "not loaded" must not read as "no units".
  const [units, setUnits] = useState<CentralScopeOrgUnit[] | null>(null);
  const [catalogue, setCatalogue] = useState<CentralCatalogueEntry[]>([]);
  // From the catalogue endpoint: can roles and groups be targeted (claims mode), and may this caller
  // refresh the catalogue from Rollekatalog.
  const [catalogueInfo, setCatalogueInfo] = useState({ canTarget: false, reason: null as TargetLockedReason | null, source: null as SharingSource | null, canRefresh: false });
  // false when the catalogue request failed: the editor then shows each target's server-side state.
  const [catalogueLoaded, setCatalogueLoaded] = useState(true);
  // Set by a refresh that aborted on the removal threshold: the manager may confirm and force it.
  const [forceOffer, setForceOffer] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>({ open: false });
  const [stateChange, setStateChange] = useState<{ template: CentralTemplateListItem; mode: StateChange } | null>(null);
  const [history, setHistory] = useState<CentralTemplateListItem | null>(null);

  // Only the newest request may write state (a quick filter switch cannot leave the old list on screen).
  const requestSeq = useRef(0);
  const catalogueSeq = useRef(0);

  // The list follows the filter; the role/group catalogue does not, so it is NOT part of this.
  const loadList = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setLoadError(null);
    const [list, scope] = await Promise.all([
      apiRequest<{ templates: CentralTemplateListItem[] }>(`/api/admin/central-templates?status=${filter}`),
      apiRequest<{ orgUnits: CentralScopeOrgUnit[] }>('/api/admin/central-templates/scope'),
    ]);
    if (seq !== requestSeq.current) return;
    if (list.ok) setTemplates(list.data.templates);
    else setLoadError(list.message);
    if (scope.ok) setUnits(scope.data.orgUnits);
    else setLoadError((prev) => prev ?? scope.message);
    setLoading(false);
  }, [filter]);
  useEffect(() => void loadList(), [loadList]);

  // On mount, after a catalogue refresh and whenever the editor opens (so holder counts are current).
  const loadCatalogue = useCallback(async () => {
    const seq = ++catalogueSeq.current;
    const roles = await apiRequest<{
      roles: CentralCatalogueEntry[]; canTarget: boolean; reason?: TargetLockedReason | null; source?: SharingSource | null; canRefresh: boolean;
    }>('/api/admin/central-templates/roles');
    if (seq !== catalogueSeq.current) return;
    if (roles.ok) {
      setCatalogue(roles.data.roles);
      setCatalogueLoaded(true);
      setCatalogueError(null);
      const d = roles.data;
      setCatalogueInfo({ canTarget: d.canTarget, reason: d.reason ?? null, source: d.source ?? null, canRefresh: d.canRefresh });
    } else {
      setCatalogueLoaded(false);
      setCatalogueError(roles.message);
    }
  }, []);
  useEffect(() => void loadCatalogue(), [loadCatalogue]);

  const retry = () => {
    loadList();
    loadCatalogue();
  };

  const unitName = useMemo(() => unitNameLookup(units ?? [], templates.flatMap((t) => t.targets)), [units, templates]);
  const sharing: SharingContext = {
    source: catalogueInfo.source,
    hasUnits: units && units.length > 0,
    ownUnitsOnly: catalogueInfo.reason === 'admin_only',
  };

  // The page gate guarantees template.manage; the controls only wait for /api/me. The server decides on every write.
  const canManage = !!me;

  async function refreshCatalogue(force = false) {
    setRefreshing(true);
    setActionError(null);
    setRefreshNote(null);
    setForceOffer(null);
    const res = await apiRequest<{ counts: { fetched: number; added: number; deactivated: number } }>(
      '/api/admin/central-templates/roles/refresh',
      { method: 'POST', json: force ? { force: true } : {} },
    );
    setRefreshing(false);
    if (!res.ok) {
      // The removal threshold is the one abort a manager may override, after a confirmation.
      if (res.code === 'removal_threshold' && !force) return setForceOffer(res.message);
      return setActionError(res.message);
    }
    const c = res.data.counts;
    setRefreshNote(`Rollekataloget er opdateret: ${c.fetched} roller og grupper, ${c.added} nye, ${c.deactivated} fjernet.`);
    loadList();
    loadCatalogue();
  }

  async function openEditor(item: CentralTemplateListItem | null) {
    setActionError(null);
    if (item === null) {
      await loadCatalogue();
      return setEditor({ open: true, template: null });
    }
    const [res] = await Promise.all([
      apiRequest<{ template: CentralTemplateAdmin }>(`/api/admin/central-templates/${item.id}`),
      loadCatalogue(),
    ]);
    if (!res.ok) return setActionError(res.message);
    setEditor({ open: true, template: res.data.template });
  }

  return (
    <AdminPage
      title="Centrale skabeloner"
      description={`Fælles skabeloner, som du gør til rådighed for enheder, roller og grupper. Brugerne kan bruge dem, men ikke læse eller ændre dem. ${
        me?.capabilities.includes('template.manage_all')
          ? 'Som administrator ser og ændrer du alle centrale skabeloner.'
          : 'Du ser og ændrer de skabeloner, du selv har oprettet.'
      }`}
    >
      <ErrorBanner message={meError} />
      <ErrorBanner message={loadError ?? catalogueError} onRetry={retry} />
      <ErrorBanner message={actionError} />
      {sharingModeNote(sharing) && <p className="text-[13px] text-[var(--ink-2)]">{sharingModeNote(sharing)}</p>}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="central-templates-filter">Vis</Label>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Select
            id="central-templates-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value as Filter)}
            wrapperClassName="w-48"
          >
            <option value="active">Aktive</option>
            <option value="archived">Arkiverede</option>
            <option value="all">Alle</option>
          </Select>
          <div className="flex flex-wrap items-center gap-2">
            {canManage && catalogueInfo.canRefresh && (
              <Button type="button" variant="outline" onClick={() => refreshCatalogue()} disabled={refreshing}>
                {refreshing ? 'Opdaterer …' : 'Opdatér rollekatalog'}
              </Button>
            )}
            {canManage && (
              <Button type="button" onClick={() => openEditor(null)}>
                Ny central skabelon
              </Button>
            )}
          </div>
        </div>
      </div>
      {refreshNote && (
        <p role="status" className="text-[13px] text-[var(--ink-2)]">
          {refreshNote}
        </p>
      )}

      {loading || meLoading ? (
        <p role="status" className="text-sm text-[var(--muted)]">Indlæser …</p>
      ) : (
        <Table>
          <caption className="sr-only">Centrale skabeloner</caption>
          <TableHeader>
            <TableRow>
              <TableHead>Skabelon</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Version</TableHead>
              <TableHead>Til rådighed for</TableHead>
              <TableHead>Oprettet af</TableHead>
              <TableHead>Senest ændret</TableHead>
              <TableHead>Handlinger</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {templates.length === 0 && !loadError ? (
              <TableEmptyRow colSpan={7}>Ingen centrale skabeloner</TableEmptyRow>
            ) : (
              templates.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>
                    <div className="font-medium">{t.name}</div>
                    {t.description && <div className="text-[13px] text-[var(--muted)]">{t.description}</div>}
                  </TableCell>
                  <TableCell>
                    <Badge variant={t.status === 'active' ? 'success' : 'secondary'}>
                      {t.status === 'active' ? 'Aktiv' : 'Arkiveret'}
                    </Badge>
                  </TableCell>
                  <TableCell>{t.currentVersion}</TableCell>
                  <TableCell>
                    <Audience template={t} unitName={unitName} sharing={sharing} />
                  </TableCell>
                  <TableCell>{t.createdByName ?? <span className="text-[var(--muted)]">Ukendt</span>}</TableCell>
                  <TableCell>
                    <div>{t.lastEditedByName ?? <span className="text-[var(--muted)]">Ukendt</span>}</div>
                    <div className="text-[13px] text-[var(--muted)]">{formatTime(t.lastEditedAt)}</div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      {canManage && t.status === 'active' && (
                        <Button type="button" size="sm" variant="outline" aria-label={`Rediger ${t.name}`} onClick={() => openEditor(t)}>Rediger</Button>
                      )}
                      <Button type="button" size="sm" variant="outline" aria-label={`Historik for ${t.name}`} onClick={() => setHistory(t)}>Historik</Button>
                      {canManage && (() => {
                        const active = t.status === 'active';
                        const label = active ? 'Arkivér (fjerner for alle)' : 'Gendan';
                        return (
                          <Button type="button" size="sm" variant={active ? 'danger-ghost' : 'outline'} aria-label={`${label} ${t.name}`} onClick={() => setStateChange({ template: t, mode: active ? 'archive' : 'restore' })}>
                            {label}
                          </Button>
                        );
                      })()}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      )}

      {canManage && editor.open && (
        <CentralTemplateEditor
          open
          onOpenChange={(o) => !o && setEditor({ open: false })}
          template={editor.template}
          units={units}
          catalogue={catalogue}
          canTargetPrincipals={catalogueInfo.canTarget}
          targetLockedReason={catalogueInfo.reason}
          accessSource={catalogueInfo.source}
          catalogueLoaded={catalogueLoaded}
          onSaved={loadList}
        />
      )}

      <Dialog open={forceOffer !== null} onOpenChange={(o) => !o && setForceOffer(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Gennemtving opdateringen?</DialogTitle>
            <DialogDescription>{forceOffer}</DialogDescription>
          </DialogHeader>
          <p className="text-[13px] text-[var(--ink-2)]">
            Roller og grupper, der ikke længere findes i Rollekatalog, deaktiveres. Skabeloner, der er rettet mod dem,
            når ikke længere nogen, indtil de vender tilbage.
          </p>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => setForceOffer(null)}>
              Annuller
            </Button>
            <Button type="button" onClick={() => refreshCatalogue(true)} disabled={refreshing}>
              Gennemtving opdateringen
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CentralTemplatesStateDialog
        open={stateChange !== null}
        onOpenChange={(o) => !o && setStateChange(null)}
        template={stateChange?.template ?? null}
        mode={stateChange?.mode ?? 'archive'}
        onDone={loadList}
      />

      <Dialog open={history !== null} onOpenChange={(o) => !o && setHistory(null)}>
        <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Ændringshistorik</DialogTitle>
            <DialogDescription>{history ? `»${history.name}«. Nyeste version først.` : ''}</DialogDescription>
          </DialogHeader>
          {history && <TemplateVersionHistory templateId={history.id} unitName={unitName} />}
        </DialogContent>
      </Dialog>
    </AdminPage>
  );
}

/** Who the template is made available to, by name: roles, groups and units, a few shown and "+N" for the rest. */
function Audience({ template, unitName, sharing }: { template: CentralTemplateListItem; unitName: (uuid: string) => string; sharing: SharingContext }) {
  const { shown, more } = truncateAudience(audienceEntries(template, unitName));
  if (shown.length === 0) {
    const hint = emptyAudienceHint(sharing);
    return (
      <div className="flex flex-col items-start gap-1">
        <Badge variant="warning">Ikke til rådighed for nogen</Badge>
        {hint && <span className="text-[13px] text-[var(--muted)]">{hint}</span>}
      </div>
    );
  }
  const line = (e: (typeof shown)[number]) => (
    <li key={e.key} style={e.flagged || e.empty ? { color: 'var(--warn)' } : undefined}>
      {e.label}
      {e.flagged && ` (${FLAG_TEXT})`}
      {e.empty && ` (${NO_HOLDERS_TEXT})`}
    </li>
  );
  return (
    <ul aria-label={`Til rådighed for, ${template.name}`} className="flex flex-col gap-0.5 text-[13px]">
      {shown.map(line)}
      {more.length > 0 && (
        <li className="text-[var(--muted)]">
          {/* A native disclosure: works with keyboard and touch, unlike a title tooltip. */}
          <details>
            <summary className="cursor-pointer">+{more.length} flere</summary>
            <ul aria-label={`Flere, ${template.name}`} className="mt-0.5 flex flex-col gap-0.5">
              {more.map(line)}
            </ul>
          </details>
        </li>
      )}
    </ul>
  );
}
