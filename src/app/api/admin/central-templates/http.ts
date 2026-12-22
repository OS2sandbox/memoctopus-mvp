// Shared plumbing of the manager-side central template routes: strict parsing and explicit DTO
// whitelists (a column added to the service never reaches the browser by accident). Responses carry
// prompt text, so they are never cached.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { ZodTypeAny } from 'zod';
import { parseWith } from '@/lib/authz/access-http';
import type {
  CentralCatalogueEntry,
  CentralPrincipalTargetSnapshot,
  CentralPrincipalTargetView,
  CentralScopeOrgUnit,
  CentralTarget,
  CentralTargetView,
  CentralTemplateAdmin,
  CentralTemplateContent,
  CentralTemplateListItem,
  CentralTemplateVersion,
} from '@/lib/skabeloner/central-types';

const idParamsSchema = z.object({ id: z.string().uuid() }).strict();

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

// Only our own Danish field messages are forwarded; zod's English ones can echo input (path + code only).
const OWN_MESSAGE_FIELDS = new Set(['name', 'description', 'prompt', 'changeNote', 'targets', 'principalTargets']);

type Parsed<S extends ZodTypeAny> = { ok: true; data: z.output<S> } | { ok: false; response: NextResponse };

/** Like access-http parseJsonBody, but 400s carry the Danish field messages of the central schemas. */
export async function parseBody<S extends ZodTypeAny>(req: NextRequest, schema: S): Promise<Parsed<S>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { ok: false, response: json({ error: 'Ugyldig JSON', code: 'invalid_json' }, 400) };
  }
  const r = schema.safeParse(raw);
  if (r.success) return { ok: true, data: r.data };

  const issues = r.error.issues.map((i) => {
    const own = OWN_MESSAGE_FIELDS.has(String(i.path[0] ?? '')) && i.code !== 'unrecognized_keys' && i.code !== 'invalid_string';
    return { path: i.path.join('.'), code: i.code, ...(own ? { message: i.message } : {}) };
  });
  const first = issues.find((i) => 'message' in i) as { message: string } | undefined;
  return { ok: false, response: json({ error: first?.message ?? 'Ugyldigt input', code: 'invalid', issues }, 400) };
}

export function parseParams(params: unknown): Parsed<typeof idParamsSchema> {
  return parseWith(idParamsSchema, params);
}

const target = (t: CentralTarget): CentralTarget => ({ orgUnitUuid: t.orgUnitUuid, includeDescendants: t.includeDescendants });

const targetView = (t: CentralTargetView): CentralTargetView => ({ ...target(t), name: t.name });

const principalView = (t: CentralPrincipalTargetView): CentralPrincipalTargetView => ({
  kind: t.kind,
  identifier: t.identifier,
  name: t.name,
  status: t.status,
  holders: t.holders ?? 0,
});

const principalSnapshot = (t: CentralPrincipalTargetSnapshot): CentralPrincipalTargetSnapshot => ({ kind: t.kind, identifier: t.identifier, name: t.name });

export const catalogueEntryDto = (e: CentralCatalogueEntry): CentralCatalogueEntry => ({
  kind: e.kind,
  identifier: e.identifier,
  name: e.name,
  source: e.source,
  active: e.active,
  holders: e.holders ?? 0,
});

const content = (c: CentralTemplateContent): CentralTemplateContent => ({
  name: c.name,
  description: c.description,
  prompt: c.prompt,
  includeDeltagere: c.includeDeltagere,
  includeBeslutningspunkter: c.includeBeslutningspunkter,
  includeDagsorden: c.includeDagsorden,
  includeDato: c.includeDato,
  allowUserInstruction: c.allowUserInstruction,
  allowToggleOverrides: c.allowToggleOverrides,
});

export function listItemDto(t: CentralTemplateListItem): CentralTemplateListItem {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    status: t.status,
    currentVersion: t.currentVersion,
    targets: t.targets.map(targetView),
    principalTargets: t.principalTargets.map(principalView),
    updatedAt: t.updatedAt,
    createdByName: t.createdByName ?? null,
    lastEditedByName: t.lastEditedByName ?? null,
    lastEditedAt: t.lastEditedAt,
  };
}

export const adminDto = (t: CentralTemplateAdmin): CentralTemplateAdmin => ({ ...listItemDto(t), ...content(t), createdAt: t.createdAt });

export function versionDto(v: CentralTemplateVersion): CentralTemplateVersion {
  return {
    version: v.version,
    changeType: v.changeType,
    changeNote: v.changeNote,
    changedByName: v.changedByName ?? null,
    changedAt: v.changedAt,
    content: content(v.content),
    targets: v.targets.map(target),
    principalTargets: (v.principalTargets ?? []).map(principalSnapshot),
  };
}

export function scopeUnitDto(u: CentralScopeOrgUnit): CentralScopeOrgUnit {
  return { uuid: u.uuid, name: u.name, parentUuid: u.parentUuid ?? null };
}
