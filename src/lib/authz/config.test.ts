import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigError,
  accessSource,
  bootstrapAdminEmails,
  claimsFreshnessSeconds,
  directoryMatchMode,
  directoryUserIdClaim,
  localAdminEnabled,
  requireRoleToLogin,
  roleClaimsMaxSeconds,
} from './config';

afterEach(() => vi.unstubAllEnvs());

describe('accessSource', () => {
  it.each([
    ['', 'local'],
    ['   ', 'local'],
    [' LOCAL ', 'local'],
    ['  Rollekatalog ', 'rollekatalog'],
    [' Claims ', 'claims'],
  ])('"%s" -> %s', (v, mode) => {
    vi.stubEnv('ACCESS_SOURCE', v);
    expect(accessSource()).toBe(mode);
  });

  it.each(['ldap', 'rolekatalog', 'local;', 'rollekatalog,local', 'claim', 'claims,local'])(
    'fails closed on "%s": ConfigError with a fixed message, never a fallback to local',
    (v) => {
      vi.stubEnv('ACCESS_SOURCE', v);
      expect(() => accessSource()).toThrow(ConfigError);
      expect(() => accessSource()).toThrow(/^ACCESS_SOURCE must be "local", "rollekatalog" or "claims"$/);
    },
  );
});

describe('requireRoleToLogin', () => {
  it('outside claims mode: true only for "true" (any case); an invalid ACCESS_SOURCE does not throw here', () => {
    for (const [v, expected] of [['', false], ['1', false], ['false', false], [' TRUE ', true]] as const) {
      vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', v);
      expect(requireRoleToLogin(), v).toBe(expected);
    }
    vi.stubEnv('ACCESS_SOURCE', 'claim');
    vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', '');
    expect(requireRoleToLogin()).toBe(false);
  });

  it('in claims mode defaults to TRUE; only an explicit "false" opens it', () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    for (const v of ['', '1', 'nonsense']) {
      vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', v);
      expect(requireRoleToLogin(), v).toBe(true);
    }
    vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', ' False ');
    expect(requireRoleToLogin()).toBe(false);
  });
});

describe('localAdminEnabled (kill switch ACCESS_LOCAL_ADMIN)', () => {
  it('local mode: on unless "false" (any case)', () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    for (const [v, expected] of [['', true], ['off', true], [' False ', false]] as const) {
      vi.stubEnv('ACCESS_LOCAL_ADMIN', v);
      expect(localAdminEnabled(), v).toBe(expected);
    }
  });

  it('can never be forced on outside local mode, and an invalid ACCESS_SOURCE throws', () => {
    vi.stubEnv('ACCESS_LOCAL_ADMIN', 'true');
    for (const mode of ['rollekatalog', 'claims']) {
      vi.stubEnv('ACCESS_SOURCE', mode);
      expect(localAdminEnabled()).toBe(false);
    }
    vi.stubEnv('ACCESS_SOURCE', 'rolekatalog');
    expect(() => localAdminEnabled()).toThrow(ConfigError);
  });
});

describe('roleClaimsMaxSeconds and claimsFreshnessSeconds', () => {
  it.each([
    ['', 28_800],
    ['60', 60],
    [String(30 * 86_400), 30 * 86_400],
    ['59', 28_800],
    ['1.5', 28_800],
    ['soon', 28_800],
    [String(30 * 86_400 + 1), 28_800],
    ['1e3', 28_800],
  ])('"%s" -> %i (an unusable value is the default, never "unlimited")', (v, expected) => {
    vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', v);
    expect(roleClaimsMaxSeconds()).toBe(expected);
  });

  it('claim rows count only in claims mode, unless overridden', () => {
    vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', '600');
    expect(claimsFreshnessSeconds(undefined, 'claims')).toBe(600);
    expect(claimsFreshnessSeconds(undefined, 'local')).toBeNull();
    expect(claimsFreshnessSeconds(null, 'claims')).toBeNull();
  });
});

it('bootstrapAdminEmails trims, lower-cases, drops blanks and duplicates', () => {
  vi.stubEnv('BOOTSTRAP_ADMIN_EMAILS', ' Admin@Example.DK, ,b@example.dk,admin@example.dk,');
  expect(bootstrapAdminEmails()).toEqual(['admin@example.dk', 'b@example.dk']);
});

it('directory matching settings: known modes any case, else userid-claim; claim name keeps its case', () => {
  for (const [v, mode] of [['EMAIL', 'email'], ['extuuid-claim', 'extuuid-claim'], ['', 'userid-claim'], ['upn', 'userid-claim']]) {
    vi.stubEnv('DIRECTORY_MATCH', v);
    expect(directoryMatchMode()).toBe(mode);
  }
  vi.stubEnv('DIRECTORY_USERID_CLAIM', '  ');
  expect(directoryUserIdClaim()).toBe('preferred_username');
  vi.stubEnv('DIRECTORY_USERID_CLAIM', ' sAMAccountName ');
  expect(directoryUserIdClaim()).toBe('sAMAccountName');
});
