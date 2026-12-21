import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() } }));

import { MAX_ORG_DEPTH } from '@/lib/authz/scope';
import { listCentralForUser, resolveCentralTemplate, type ResolveEnv } from './resolve';

const ID = '44444444-5555-4666-8777-888888888888';
const SECRET = 'HEMMELIG-PROMPT-TEKST';

const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Dialogmøde',
  description: null,
  include_deltagere: true,
  include_beslutningspunkter: false,
  include_dagsorden: true,
  include_dato: false,
  allow_user_instruction: true,
  allow_toggle_overrides: false,
  current_version: 3,
  ...over,
});

afterEach(() => vi.unstubAllEnvs());

function fakeEnv(rows: Array<Record<string, unknown>>, schema = 'public', claimsMaxSeconds: number | null = null) {
  const query = vi.fn(async (_t: string, _p: unknown[]) => ({ rows }));
  const env: ResolveEnv = { schema, query, claimsMaxSeconds };
  return { env, query };
}

describe('listCentralForUser', () => {
  it('returns prompt-free summaries (no manager-side names) from ONE parameterised query that never reads the prompt', async () => {
    const { env, query } = fakeEnv([row({ prompt: SECRET, created_by_name: 'Anne Admin' })]);
    const out = await listCentralForUser('user-1', env);
    expect(out).toEqual([
      {
        id: ID,
        source: 'central',
        name: 'Dialogmøde',
        description: '',
        includeDeltagere: true,
        includeBeslutningspunkter: false,
        includeDagsorden: true,
        includeDato: false,
        locked: true,
        version: 3,
        allowUserInstruction: true,
        allowToggleOverrides: false,
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/HEMMELIG|Anne Admin/);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(['user-1', MAX_ORG_DEPTH, null]);
    expect(sql).not.toMatch(/\bprompt\b|central_template_versions/);
  });

  it('the role/group branch follows ACCESS_SOURCE: ROLE_CLAIMS_MAX_SECONDS in claims mode, off otherwise', async () => {
    const freshness = async () => {
      const query = vi.fn(async (_t: string, _p: unknown[]) => ({ rows: [] }));
      await listCentralForUser('u', { schema: 'public', query });
      return query.mock.calls[0][1][2];
    };
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    expect(await freshness()).toBe(28800);
    vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', '600');
    expect(await freshness()).toBe(600);
    for (const mode of ['local', 'rollekatalog', '']) {
      vi.stubEnv('ACCESS_SOURCE', mode);
      expect(await freshness()).toBeNull();
    }
  });

  it('an empty user id gets nothing without a query; a malformed schema name throws', async () => {
    const { env, query } = fakeEnv([row()]);
    expect(await listCentralForUser('', env)).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    await expect(listCentralForUser('u', fakeEnv([], 'x"; DROP TABLE y; --').env)).rejects.toThrow('invalid schema name');
  });
});

describe('resolveCentralTemplate', () => {
  it('returns the internal shape with the prompt, through the very same recipient predicate as the list', async () => {
    const one = fakeEnv([row({ prompt: SECRET })], 'public', 600);
    expect(await resolveCentralTemplate('user-1', ID.toUpperCase(), one.env)).toEqual({
      id: ID,
      version: 3,
      prompt: SECRET,
      includeDeltagere: true,
      includeBeslutningspunkter: false,
      includeDagsorden: true,
      includeDato: false,
      allowUserInstruction: true,
      allowToggleOverrides: false,
    });
    expect(one.query.mock.calls[0][1]).toEqual(['user-1', MAX_ORG_DEPTH, 600, ID]);
    const list = fakeEnv([row()], 'public', 600);
    await listCentralForUser('user-1', list.env);
    const where = (sql: string) => sql.slice(sql.indexOf("ct.status = 'active'\n        AND ("), sql.indexOf('ORDER BY') > 0 ? sql.indexOf('ORDER BY') : undefined).trim();
    expect(where(one.query.mock.calls[0][0])).toBe(where(list.query.mock.calls[0][0]));
    expect((await resolveCentralTemplate('user-1', ID, fakeEnv([row({ prompt: null })]).env))?.prompt).toBe('');
  });

  it('null when nothing matches (unknown, archived and not a recipient look the same)', async () => {
    expect(await resolveCentralTemplate('user-1', ID, fakeEnv([]).env)).toBeNull();
  });

  it.each([
    ['user-1', ''],
    ['user-1', 'not-a-uuid'],
    ['user-1', "' OR 1=1 --"],
    ['user-1', `${ID}x`],
    ['user-1', 42 as unknown as string],
    ['', ID],
  ])('(%j, %j) is null before any query', async (user, bad) => {
    const { env, query } = fakeEnv([row({ prompt: SECRET })]);
    expect(await resolveCentralTemplate(user, bad, env)).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});
