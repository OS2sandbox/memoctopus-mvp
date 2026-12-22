'use client';

import { useMemo } from 'react';
import type { CentralTarget, CentralTargetView } from '@/lib/skabeloner/central-types';
import { flattenOrgTree, type TreeUnit } from './org-tree';

interface Props {
  /** The org units the viewer may choose (scope route): all of them, or a bygger's own tree. */
  units: readonly TreeUnit[];
  /** The template's saved targets, which name the units outside `units`. */
  savedTargets?: readonly CentralTargetView[];
  value: readonly CentralTarget[];
  onChange: (targets: CentralTarget[]) => void;
  /** Roles or groups are chosen too, so zero units is not "nobody". */
  hasOtherAudience?: boolean;
}

/** Availability picker ("who has the template at their disposal"): any unit of the organisation. */
export function OrgUnitTargetPicker({ units, savedTargets = [], value, onChange, hasOtherAudience }: Props) {
  const rows = useMemo(() => flattenOrgTree(units), [units]);

  const byUuid = useMemo(() => new Map(value.map((t) => [t.orgUnitUuid, t])), [value]);
  const offered = new Set(rows.map((r) => r.unit.uuid));
  const savedNames = new Map(savedTargets.map((t) => [t.orgUnitUuid, t.name]));
  // Targets the list cannot show (outside a bygger's own units, or deleted since): still removable so they cannot get stuck.
  const orphans = value.filter((t) => !offered.has(t.orgUnitUuid));

  const toggle = (uuid: string, on: boolean) =>
    onChange(on ? [...value, { orgUnitUuid: uuid, includeDescendants: true }] : value.filter((t) => t.orgUnitUuid !== uuid));
  const setDescendants = (uuid: string, includeDescendants: boolean) =>
    onChange(value.map((t) => (t.orgUnitUuid === uuid ? { ...t, includeDescendants } : t)));

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium text-[var(--ink)]">Hvem skal have skabelonen til rådighed?</legend>
      <p className="text-[13px] text-[var(--muted)]">
        Vælg de enheder, hvis medarbejdere kan bruge skabelonen. Underenheder kan vælges med.
      </p>

      <ul className="max-h-56 overflow-y-auto rounded-[var(--radius)] border border-[var(--line)] py-1" aria-label="Enheder" hidden={rows.length === 0}>
        {rows.map(({ unit, depth }) => {
          const target = byUuid.get(unit.uuid);
          const checked = target !== undefined;
          return (
            <li key={unit.uuid} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-1.5" style={{ paddingLeft: 12 + depth * 20 }} data-depth={depth}>
              <label className="flex items-center gap-2 text-sm text-[var(--ink)]">
                <input type="checkbox" checked={checked} onChange={(e) => toggle(unit.uuid, e.target.checked)} aria-label={`Til rådighed for: ${unit.name}`} />
                {unit.name}
              </label>
              {checked && (
                <label className="flex items-center gap-2 text-[13px] text-[var(--ink-2)]">
                  <input type="checkbox" checked={target.includeDescendants} onChange={(e) => setDescendants(unit.uuid, e.target.checked)} aria-label={`Inkl. underenheder: ${unit.name}`} />
                  inkl. underenheder
                </label>
              )}
            </li>
          );
        })}
      </ul>

      {orphans.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label="Øvrige enheder">
          {orphans.map((t) => (
            <li key={t.orgUnitUuid} className="flex items-center gap-3 text-[13px] text-[var(--ink-2)]">
              <span>{savedNames.get(t.orgUnitUuid) ?? 'Enhed, der ikke findes længere'}</span>
              <button type="button" className="underline underline-offset-2" onClick={() => toggle(t.orgUnitUuid, false)}>Fjern</button>
            </li>
          ))}
        </ul>
      )}

      {value.length === 0 && !hasOtherAudience && (
        <p role="status" className="text-[13px]" style={{ color: 'var(--warn)' }}>
          Skabelonen er ikke til rådighed for nogen, før du vælger mindst én enhed.
        </p>
      )}
    </fieldset>
  );
}
