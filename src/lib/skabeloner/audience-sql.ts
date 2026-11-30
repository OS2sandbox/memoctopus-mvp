// "Who holds a role/group", shared by the recipient predicate (resolve.ts) and the holders count
// (central.ts), so the two cannot drift apart.

const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** `"schema".table`; the schema is a trusted constant, but is validated anyway. */
export function qualifyTable(schema: string, table: string): string {
  if (!SCHEMA_RE.test(schema)) throw new Error('invalid schema name');
  return `"${schema}".${table}`;
}

/**
 * When the claim row `ur` counts as held: `fresh` (seconds; null = nobody) is set, the row is younger,
 * and its user is a linked, non-disabled directory user. The catalogue's `active` flag is added by the
 * recipient predicate only (an inactive entry still shows its holders count).
 */
export function heldRoleSql(t: (table: string) => string, ur: string, fresh: string): string {
  return `${fresh}::int IS NOT NULL
       AND ${ur}.seen_at > now() - make_interval(secs => ${fresh}::int)
       AND EXISTS (SELECT 1 FROM ${t('directory_users')} d WHERE d.app_user_id = ${ur}.user_id AND d.disabled = false)`;
}
