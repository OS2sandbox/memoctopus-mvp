import { respond } from '@/lib/authz/access-http';
import { accessSource } from '@/lib/authz/config';
import { hasCapability, withAuthz } from '@/lib/authz/guard';
import { catalogueConfigIssue, organisationFromRollekatalog } from '@/lib/rollekatalog/config';
import { listCatalogue } from '@/lib/skabeloner/central';
import { catalogueEntryDto, json } from '../http';

// The role/group catalogue for the target picker: the 'config' and 'rollekatalog' sources merged
// (one table), inactive entries included so a withdrawn target can still be named. Names and
// identifiers only. `canTarget`: whether THIS caller can use roles and groups as targets (claims mode).
// `reason` says why not: 'admin_only' for a bygger once Rollekatalog supplies the organisation (they
// share with their own units only), 'needs_claims' outside claims mode, else null.
// `canRefresh`: whether the refresh button applies (sync.run and a configured Rollekatalog).
export const GET = withAuthz('admin/central-templates/roles GET', 'template.manage', async (_req, { principal }) =>
  respond(async () => {
    const { entries, lastRefreshedAt } = await listCatalogue();
    const source = accessSource();
    // Roles and groups only reach anybody when they come from the users' login claims.
    const reason =
      !hasCapability(principal, 'template.manage_all') && organisationFromRollekatalog(source)
        ? 'admin_only'
        : source !== 'claims'
          ? 'needs_claims'
          : null;
    return json({
      roles: entries.map(catalogueEntryDto),
      canTarget: reason === null,
      reason,
      // The access mode, so the screens can say which sharing route applies (units, or roles/groups via claims).
      source,
      canRefresh: hasCapability(principal, 'sync.run') && catalogueConfigIssue() === null,
      lastRefreshedAt,
    });
  }),
);
