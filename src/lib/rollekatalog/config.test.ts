import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  catalogueConfigIssue,
  directoryConfigIssue,
  globalRoles,
  itSystemId,
  maxResponseBytes,
  organisationFromRollekatalog,
  orgKey,
  readKey,
  rollekatalogConfigIssue,
  rollekatalogDomain,
  rollekatalogUrl,
  roleGroupsPath,
  roleStaleMaxSeconds,
  rolesPath,
  syncKindFor,
  syncMaxRemovalPercent,
  timeoutMs,
  transformUserId,
} from './config';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const env = (vars: Record<string, string>) => Object.entries(vars).forEach(([k, v]) => vi.stubEnv(k, v));

describe('ROLLEKATALOG_URL', () => {
  it.each([
    ['', { url: null, issue: 'not_configured' }],
    ['not a url', { url: null, issue: 'not_configured' }],
    ['ftp://rk.example.dk', { url: null, issue: 'not_configured' }],
    ['https://user:pw@rk.example.dk', { url: null, issue: 'not_configured' }],
    ['http://rk.example.dk', { url: null, issue: 'insecure_url' }],
    [' https://rk.example.dk/base/?x=1#h ', { url: 'https://rk.example.dk/base', issue: null }],
    ['https://rk.example.dk/', { url: 'https://rk.example.dk', issue: null }],
    ['http://localhost:8080', { url: 'http://localhost:8080', issue: null }],
    ['http://[::1]:8080', { url: 'http://[::1]:8080', issue: null }],
  ])('%j -> %j', (value, expected) => {
    vi.stubEnv('ROLLEKATALOG_URL', value);
    expect(rollekatalogUrl()).toEqual(expected);
  });

  it('allows plain http to a remote host only with ROLLEKATALOG_ALLOW_HTTP=true', () => {
    env({ ROLLEKATALOG_URL: 'http://rk.internal', ROLLEKATALOG_ALLOW_HTTP: 'true' });
    expect(rollekatalogUrl()).toEqual({ url: 'http://rk.internal', issue: null });
    vi.stubEnv('ROLLEKATALOG_ALLOW_HTTP', '1');
    expect(rollekatalogUrl().issue).toBe('insecure_url');
  });
});

describe('keys and config issues', () => {
  it('keys are trimmed and null when blank; the sync needs both keys, the catalogue only the READ key', () => {
    env({ ROLLEKATALOG_URL: 'https://rk.example.dk', ROLLEKATALOG_READ_API_KEY: ' k1 ', ROLLEKATALOG_ORG_API_KEY: '  ' });
    expect([readKey(), orgKey()]).toEqual(['k1', null]);
    expect(rollekatalogConfigIssue()).toBe('not_configured');
    expect(catalogueConfigIssue()).toBeNull();
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'k2');
    expect(rollekatalogConfigIssue()).toBeNull();
    vi.stubEnv('ROLLEKATALOG_URL', 'http://rk.example.dk');
    expect([rollekatalogConfigIssue(), catalogueConfigIssue()]).toEqual(['insecure_url', 'insecure_url']);
    env({ ROLLEKATALOG_URL: 'https://rk.example.dk', ROLLEKATALOG_READ_API_KEY: '' });
    expect(catalogueConfigIssue()).toBe('not_configured');
  });
});

describe('simple settings fall back to the safe default and are read at call time', () => {
  it.each([
    ['ROLLEKATALOG_TIMEOUT_MS', timeoutMs, 120_000, ['1000', '300000'], ['999', '300001', '-5', '1.5', '10s', ' ', '999999999']],
    ['ROLLEKATALOG_MAX_RESPONSE_BYTES', maxResponseBytes, 64 * 1024 * 1024, ['2048'], ['12']],
    ['ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', syncMaxRemovalPercent, 30, ['0', '100'], ['101']],
    ['ROLE_STALE_MAX_SECONDS', roleStaleMaxSeconds, 86_400, ['3600'], ['-1', '0']],
  ] as const)('%s', (name, read, fallback, good, bad) => {
    expect(read()).toBe(fallback);
    for (const v of good) {
      vi.stubEnv(name, v);
      expect(read(), v).toBe(Number(v));
    }
    for (const v of bad) {
      vi.stubEnv(name, v);
      expect(read(), v).toBe(fallback);
    }
  });

  it('IT system id, domain and global roles', () => {
    expect([itSystemId(), rollekatalogDomain(), globalRoles()]).toEqual(['os2taletiltekst', null, ['admin']]);
    env({ ROLLEKATALOG_ITSYSTEM_ID: '../etc/passwd', ROLLEKATALOG_DOMAIN: ' Administrativt ', ROLLEKATALOG_GLOBAL_ROLES: 'admin, bygger,bygger' });
    expect([itSystemId(), rollekatalogDomain(), globalRoles()]).toEqual(['os2taletiltekst', 'Administrativt', ['admin', 'bygger']]);
    env({ ROLLEKATALOG_ITSYSTEM_ID: 'my-system_1', ROLLEKATALOG_GLOBAL_ROLES: 'none' });
    expect([itSystemId(), globalRoles()]).toEqual(['my-system_1', []]);
    vi.stubEnv('ROLLEKATALOG_GLOBAL_ROLES', 'root,superuser');
    expect(globalRoles()).toEqual(['admin']);
  });
});

describe('DIRECTORY_USERID_TRANSFORM', () => {
  it('none (the default, and on junk) leaves the value alone and reports no issue', () => {
    expect(transformUserId('anne.p@example.dk')).toBe('anne.p@example.dk');
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'lowercase');
    expect(transformUserId('anne.p@example.dk')).toBe('anne.p@example.dk');
    expect(directoryConfigIssue()).toBeNull();
  });

  it('strip-upn-domain accepts exactly name@<domain>, case-insensitively, and nothing a guest or a look-alike could use', () => {
    env({ DIRECTORY_USERID_TRANSFORM: 'Strip-UPN-Domain', DIRECTORY_USERID_DOMAIN: '@Example.DK' });
    expect(transformUserId('  Anne.P@EXAMPLE.dk ')).toBe('Anne.P');
    for (const bad of ['abc123@evil.com', 'abc123@example.dk.evil.com', 'abc123@sub.example.dk', 'abc123_example.dk#EXT#@example.dk', 'a@b@example.dk', 'anne.p', '@example.dk', '']) {
      expect(transformUserId(bad), bad).toBeNull();
    }
    expect(directoryConfigIssue()).toBeNull();
  });

  it('strip-upn-domain without a usable domain matches nothing and is a config issue', () => {
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
    for (const blank of ['', '@', 'a@b', 'ex ample.dk']) {
      vi.stubEnv('DIRECTORY_USERID_DOMAIN', blank);
      expect(transformUserId('anne.p@example.dk')).toBeNull();
      expect(directoryConfigIssue()).toBe('userid_domain_missing');
    }
  });
});

describe('role catalogue paths', () => {
  it('default to the read API, take an override under /api/read/, and none switches a list off, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect([rolesPath(), roleGroupsPath()]).toEqual(['/api/read/userroles/itsystems', '/api/read/rolegroups']);
    env({ ROLLEKATALOG_ROLES_PATH: '/api/read/userroles', ROLLEKATALOG_ROLEGROUPS_PATH: 'NONE' });
    expect([rolesPath(), roleGroupsPath()]).toEqual(['/api/read/userroles', null]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    '/api/organisation/v3',
    '/api/read/',
    '/api/read/../organisation/v3',
    '/api/read/userroles?x=1',
    '/api/read//userroles',
    'https://evil.example/api/read/userroles',
    '//evil.example/api/read/x',
    '/api/read/a/b/c/d/e',
    '/api/read/user roles',
  ])('fall back to the default for %j (nothing outside the read API), warning with the name only', (bad) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env({ ROLLEKATALOG_ROLES_PATH: bad, ROLLEKATALOG_ROLEGROUPS_PATH: bad });
    expect([rolesPath(), roleGroupsPath()]).toEqual(['/api/read/userroles/itsystems', '/api/read/rolegroups']);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain('ROLLEKATALOG_ROLES_PATH');
    expect(warn.mock.calls.flat().join(' ')).not.toContain(bad);
  });
});

describe('organisationFromRollekatalog and syncKindFor (the switch of the organisation-only sync)', () => {
  it.each([
    ['', '', false],
    ['https://rk.example.dk', '', false],
    ['', 'org-key', false],
    ['https://rk.example.dk', '  ', false],
    ['https://rk.example.dk', 'org-key', true],
    ['http://rk.example.dk', 'org-key', true], // unusable, but switched on: syncConfigIssue says why, nothing is lifted
  ])('URL %j, ORG key %j -> %s', (url, key, on) => {
    env({ ROLLEKATALOG_URL: url, ROLLEKATALOG_ORG_API_KEY: key, ROLLEKATALOG_READ_API_KEY: '' });
    expect([organisationFromRollekatalog('claims'), organisationFromRollekatalog('rollekatalog'), organisationFromRollekatalog('local')]).toEqual([on, on, false]);
    expect([syncKindFor('claims'), syncKindFor('rollekatalog'), syncKindFor('local')]).toEqual([on ? 'org_only' : null, 'full', null]);
  });
});
