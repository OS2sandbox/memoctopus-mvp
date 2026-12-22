// Shared contract for central (locked) templates (service, routes, UI). The prompt is ONLY part of the
// manager-side shapes: the user-facing CentralSkabelonSummary deliberately has no `prompt` field.

export type CentralStatus = 'active' | 'archived';

export type CentralChangeType = 'create' | 'update' | 'retarget' | 'archive' | 'restore';

/** Field names that may appear in an update's `changedFields` (names only, never values). */
export const CENTRAL_CONTENT_FIELDS = ['name', 'description', 'prompt', 'includeDeltagere', 'includeBeslutningspunkter', 'includeDagsorden', 'includeDato', 'allowUserInstruction', 'allowToggleOverrides'] as const;
export type CentralContentField = (typeof CENTRAL_CONTENT_FIELDS)[number];

export const CENTRAL_LIMITS = {
  name: 120, description: 1000, prompt: 20000, changeNoteMin: 10, changeNoteMax: 2000, targets: 200, principalTargets: 200, principalIdentifier: 200,
} as const;

export interface CentralTarget { orgUnitUuid: string; includeDescendants: boolean }

/** A saved target with the unit's current name: a bygger's unit list may not hold the unit. */
export interface CentralTargetView extends CentralTarget { name: string }

/** A role or group target: a value of the catalogue (public.external_roles). */
export const PRINCIPAL_KINDS = ['role', 'group'] as const;
export interface CentralPrincipalTarget {
  kind: (typeof PRINCIPAL_KINDS)[number];
  identifier: string;
}

/** `kind:identifier`; the kind never contains a colon, so the key is unambiguous. */
export const principalKey = (t: { kind: string; identifier: string }): string => `${t.kind}:${t.identifier}`;

/** A copy ordered by kind, then identifier (code-unit order, locale-independent). */
export const sortPrincipal = <T extends CentralPrincipalTarget>(targets: readonly T[]): T[] =>
  [...targets].sort((a, b) =>
    a.kind !== b.kind ? (a.kind < b.kind ? -1 : 1) : a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0,
  );

export function diffPrincipals<T extends CentralPrincipalTarget>(before: readonly T[], after: readonly T[]): { added: T[]; removed: T[] } {
  const prev = new Set(before.map(principalKey));
  const next = new Set(after.map(principalKey));
  return {
    added: after.filter((t) => !prev.has(principalKey(t))),
    removed: before.filter((t) => !next.has(principalKey(t))),
  };
}

export function principalsEqual(a: readonly CentralPrincipalTarget[], b: readonly CentralPrincipalTarget[]): boolean {
  const d = diffPrincipals(a, b);
  return d.added.length === 0 && d.removed.length === 0;
}

/** A target with the catalogue's current name; `inactive` = withdrawn, `unknown` = not in the catalogue. */
export interface CentralPrincipalTargetView extends CentralPrincipalTarget {
  name: string;
  status: 'active' | 'inactive' | 'unknown';
  /** How many people hold it from their latest (fresh) login: a count, never who. 0 reaches nobody now. */
  holders: number;
}

/** A role/group target as frozen in a version row: the name is the one it had then. */
export interface CentralPrincipalTargetSnapshot extends CentralPrincipalTarget {
  name: string;
}

/** One entry of the role/group catalogue as offered to the target picker. */
export interface CentralCatalogueEntry extends CentralPrincipalTarget {
  name: string;
  source: 'rollekatalog' | 'config' | 'claims';
  active: boolean;
  holders: number;
}

export interface CentralTemplateContent {
  name: string;
  description: string;
  prompt: string;
  includeDeltagere: boolean;
  includeBeslutningspunkter: boolean;
  includeDagsorden: boolean;
  includeDato: boolean;
  allowUserInstruction: boolean;
  allowToggleOverrides: boolean;
}

export interface CentralTemplateListItem {
  id: string;
  name: string;
  description: string;
  status: CentralStatus;
  currentVersion: number;
  targets: CentralTargetView[];
  principalTargets: CentralPrincipalTargetView[];
  updatedAt: string;
  /** Name snapshots (changelog) of whoever wrote version 1 / the current version. Manager-side only. */
  createdByName: string | null;
  lastEditedByName: string | null;
  lastEditedAt: string;
}

/** Manager-side view: includes the prompt. Never returned to ordinary users. */
export interface CentralTemplateAdmin extends CentralTemplateContent, CentralTemplateListItem {
  createdAt: string;
}

/** One changelog entry. `content` and `targets` are the full snapshot as of that version. */
export interface CentralTemplateVersion {
  version: number;
  changeType: CentralChangeType;
  changeNote: string;
  changedByName: string | null;
  changedAt: string;
  content: CentralTemplateContent;
  targets: CentralTarget[];
  principalTargets: CentralPrincipalTargetSnapshot[];
}

/** USER-FACING: what a recipient may see of a central template. No prompt text, by design. */
export interface CentralSkabelonSummary {
  id: string;
  source: 'central';
  name: string;
  description: string;
  includeDeltagere: boolean;
  includeBeslutningspunkter: boolean;
  includeDagsorden: boolean;
  includeDato: boolean;
  locked: true;
  version: number;
  allowUserInstruction: boolean;
  allowToggleOverrides: boolean;
  /** This is the person's default template (set by `/api/skabeloner/:id/default`). Absent from the manager side. */
  isDefault?: boolean;
}

export interface TemplateRef { source: 'personal' | 'central' | 'none'; id: string | null; version: number | null }

/** An org unit as offered to the audience picker. */
export interface CentralScopeOrgUnit { uuid: string; name: string; parentUuid: string | null }
