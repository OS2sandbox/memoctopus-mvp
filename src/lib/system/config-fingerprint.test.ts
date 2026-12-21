import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ db: {}, pool: { query: vi.fn(), connect: vi.fn() } }));
const recordEvent = vi.fn();
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordEvent: (...a: unknown[]) => recordEvent(...a),
}));

import { validateEvent } from '@/lib/audit/record';
import { __resetConfigCheck, changedSettingNames, checkConfigOnce, CONFIG_FLAG_KEY, configFingerprint, RETRY_DELAYS_MS, recordConfigFingerprint, SETTING_NAMES, settingDigests } from './config-fingerprint';

let dir: string;
beforeEach(() => {
  recordEvent.mockReset().mockResolvedValue({ status: 'stored' });
  __resetConfigCheck();
  dir = mkdtempSync(path.join(tmpdir(), 'fingerprint-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const file = (name: string, content: string) => {
  writeFileSync(path.join(dir, name), content);
  return path.join(dir, name);
};
/** A runner whose system_flags statements answer `rows` (the SELECT reads `value`, the swap `inserted`). */
const run = (rows: Array<Record<string, unknown>>) => makeFakeRunner((sql) => (sql.includes('system_flags') ? rows : []));
/** The flag recordConfigFingerprint stores for `env` (a first start). */
async function stored(env: Record<string, string>) {
  const { runner, calls } = run([{ inserted: true }]);
  await recordConfigFingerprint(env, runner);
  const p = calls.find((c) => c.sql.includes('INSERT INTO public.system_flags'))!.params;
  return { fingerprint: p[1], digests: JSON.parse(String(p[2])), secretDigests: JSON.parse(String(p[3])) as Record<string, string>, keyId: p[4] };
}
/** The details of the event recorded when `after` starts over the flag `before` left. */
async function changeDetails(before: unknown, after: Record<string, string>) {
  await recordConfigFingerprint(after, run([{ inserted: false, value: before }]).runner);
  const event = recordEvent.mock.calls.at(-1)![0];
  expect(validateEvent(event)).toMatchObject({ ok: true });
  return event.details;
}

describe('configFingerprint', () => {
  const env = { ACCESS_SOURCE: 'local', HVISKE_URL: 'https://stt.example/v1', OPENAI_API_KEY: 'sk-secret-1' };

  it('is 16 hex characters, stable, and changes with a non-secret setting only', () => {
    expect(configFingerprint(env)).toMatch(/^[0-9a-f]{16}$/);
    expect(configFingerprint({ ...env, PATH: '/usr/bin' })).toBe(configFingerprint(env));
    expect(configFingerprint({ ...env, HVISKE_URL: 'https://other.example/v1' })).not.toBe(configFingerprint(env));
    expect(configFingerprint({ ROLE_CLAIMS_MAX_SECONDS: '3600' })).not.toBe(configFingerprint({}));
  });

  it('without a key (no BETTER_AUTH_SECRET) only registers WHETHER a secret (or a URL with credentials) is set', () => {
    expect(configFingerprint({ ...env, OPENAI_API_KEY: 'sk-secret-2' })).toBe(configFingerprint(env));
    expect(configFingerprint({ ...env, OPENAI_API_KEY: '' })).not.toBe(configFingerprint(env));
    expect(configFingerprint({ HVISKE_URL: 'http://user:pw1@stt:8000' })).toBe(configFingerprint({ HVISKE_URL: 'http://user:pw2@stt:8000' }));
  });

  it('covers the CONTENT of AUTH_CONFIG_FILE and of the IdP metadata files it names (${ENV} paths expanded)', () => {
    const f = file('auth.json', '{"providers":[]}');
    const before = configFingerprint({ AUTH_CONFIG_FILE: f });
    file('auth.json', '{"providers":[],"roles":{"appRoleMap":{"x":"admin"}}}');
    expect(configFingerprint({ AUTH_CONFIG_FILE: f })).not.toBe(before);
    expect(configFingerprint({ AUTH_CONFIG_FILE: path.join(dir, 'missing.json') })).not.toBe(configFingerprint({}));

    file('idp.xml', '<EntityDescriptor>1</EntityDescriptor>');
    const meta = { AUTH_CONFIG_FILE: file('meta.json', '{"providers":[{"type":"saml","idpMetadataFile":"${IDP_DIR}/idp.xml"}]}'), IDP_DIR: dir };
    const digests = settingDigests(meta);
    file('idp.xml', '<EntityDescriptor>2</EntityDescriptor>');
    expect(changedSettingNames(digests, settingDigests(meta))).toEqual(['AUTH_CONFIG_FILE_METADATA']);
    expect(configFingerprint({ ...meta, IDP_DIR: path.join(dir, 'gone') })).not.toBe(configFingerprint(meta));
    expect(settingDigests({ AUTH_CONFIG_FILE: file('x.json', 'not json') })).not.toHaveProperty('AUTH_CONFIG_FILE_METADATA');
  });
});

describe('rotated secrets (keyed digests, key derived from BETTER_AUTH_SECRET)', () => {
  const keyed = { ACCESS_SOURCE: 'local', BETTER_AUTH_SECRET: 'auth-secret-1', OPENAI_API_KEY: 'sk-secret-1', HVISKE_URL: 'http://user:pw1@stt:8000' };

  it('a rotated secret changes the fingerprint; the stored flag holds keyed digests (no plain sha-256, no value, key-dependent)', async () => {
    expect(configFingerprint({ ...keyed, OPENAI_API_KEY: 'sk-secret-2' })).not.toBe(configFingerprint(keyed));
    expect(configFingerprint({ ...keyed, HVISKE_URL: 'http://user:pw2@stt:8000' })).not.toBe(configFingerprint(keyed));
    expect(settingDigests({ ...keyed, OPENAI_API_KEY: 'sk-secret-2' }).OPENAI_API_KEY).toBe(settingDigests(keyed).OPENAI_API_KEY);
    const flag = await stored(keyed);
    expect(Object.keys(flag.secretDigests).sort()).toEqual(['BETTER_AUTH_SECRET', 'HVISKE_URL', 'OPENAI_API_KEY']);
    const plain = createHash('sha256').update('sk-secret-1').digest('hex');
    for (const d of Object.values(flag.secretDigests)) expect(plain.startsWith(d)).toBe(false);
    expect(JSON.stringify(flag)).not.toMatch(/sk-secret|pw1|auth-secret/);
    expect(flag.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect((await stored({ ...keyed, BETTER_AUTH_SECRET: 'auth-secret-2' })).secretDigests.OPENAI_API_KEY).not.toBe(flag.secretDigests.OPENAI_API_KEY);
  });

  it('a rotation is reported as the setting NAME in changedKeys, never a value or digest', async () => {
    const after = { ...keyed, OPENAI_API_KEY: 'sk-rotated-9' };
    expect(await changeDetails(await stored(keyed), after)).toEqual({ fingerprint: configFingerprint(after), changed: true, changedKeys: ['OPENAI_API_KEY'] });
    expect(JSON.stringify(recordEvent.mock.calls)).not.toMatch(/sk-|secretDigests/);
  });

  it('rotating BETTER_AUTH_SECRET names only that setting (the other digests are not comparable)', async () => {
    expect((await changeDetails(await stored(keyed), { ...keyed, BETTER_AUTH_SECRET: 'auth-secret-2' })).changedKeys).toEqual(['BETTER_AUTH_SECRET']);
  });

  it('a flag from before keyed digests names no secret on the first start after the upgrade', async () => {
    expect(await changeDetails({ fingerprint: 'old', digests: settingDigests(keyed) }, keyed)).toEqual({ fingerprint: configFingerprint(keyed), changed: true });
  });

  it('a secret only referenced by the auth config file (${ENV}) is covered too, with no name or value in the event', async () => {
    const a = { ...keyed, AUTH_CONFIG_FILE: file('auth.json', '{"providers":[{"clientSecret":"${CORP_IDP_SECRET}"}]}'), CORP_IDP_SECRET: 'one' };
    const details = await changeDetails(await stored(a), { ...a, CORP_IDP_SECRET: 'two' });
    expect(details.changedKeys).toEqual(['AUTH_CONFIG_FILE_REFERENCES']);
    expect(JSON.stringify(details)).not.toMatch(/CORP_IDP|one|two/);
  });
});

describe('recordConfigFingerprint', () => {
  const env = { ACCESS_SOURCE: 'local' };

  it('first start: stores the fingerprint and records a baseline (changed: false) in the same transaction', async () => {
    const { runner, calls } = run([{ inserted: true, value: { fingerprint: 'x', digests: { ACCESS_SOURCE: 'aaaa' } } }]);
    expect(await recordConfigFingerprint(env, runner)).toBe('baseline');
    expect([calls[0].sql, calls.at(-1)!.sql]).toEqual(['BEGIN', 'COMMIT']);
    // No BETTER_AUTH_SECRET: no key, so no secret digests and no key id.
    expect(calls.find((c) => c.sql.includes('INSERT'))!.params).toEqual([CONFIG_FLAG_KEY, configFingerprint(env), JSON.stringify(settingDigests(env)), '{}', null]);
    expect(recordEvent).toHaveBeenCalledWith(
      { type: 'system.config_changed', source: 'system', details: { fingerprint: configFingerprint(env), changed: false } },
      { tx: expect.objectContaining({ query: expect.any(Function) }) },
    );
  });

  it('a change names the settings that differ (names only), and none when the stored flag has no digests', async () => {
    const before = { ACCESS_SOURCE: 'local', OPENAI_API_KEY: 'sk-old' };
    const after = { ACCESS_SOURCE: 'rollekatalog', OPENAI_API_KEY: 'sk-new-rotated', ROLLEKATALOG_URL: 'https://rk.example' };
    expect((await changeDetails({ fingerprint: configFingerprint(before), digests: settingDigests(before) }, after)).changedKeys).toEqual(['ACCESS_SOURCE', 'ROLLEKATALOG_URL']);
    expect(JSON.stringify(recordEvent.mock.calls)).not.toMatch(/rk\.example|rollekatalog"|sk-/);
    expect(await recordConfigFingerprint(env, run([{ inserted: false }]).runner)).toBe('changed');
    expect(recordEvent.mock.calls.at(-1)![0].details).toEqual({ fingerprint: configFingerprint(env), changed: true });
  });

  it('the same fingerprint records nothing (the swap matches no row)', async () => {
    expect(await recordConfigFingerprint(env, run([]).runner)).toBe('unchanged');
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it('a failed audit write rolls the stored fingerprint back, so the next start tries again', async () => {
    recordEvent.mockRejectedValue(new Error('audit down'));
    const { runner, calls } = run([{ inserted: true }]);
    await expect(recordConfigFingerprint(env, runner)).rejects.toThrow('audit down');
    expect(calls.at(-1)!.sql).toBe('ROLLBACK');
  });

  it('changedSettingNames lists added, removed and changed names, sorted, capped at 32', () => {
    expect(changedSettingNames({ A_B: '1', C_D: '2', E_F: '3' }, { A_B: '1', C_D: 'x', G_H: '4' })).toEqual(['C_D', 'E_F', 'G_H']);
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`SETTING_${String(i).padStart(2, '0')}`, 'a']));
    expect(changedSettingNames({}, many)).toHaveLength(32);
  });
});

describe('checkConfigOnce', () => {
  it('never throws, retries five times with a growing pause, warns without detail, and runs at most once per process', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const setTimeout = vi.spyOn(globalThis, 'setTimeout');
    // No reachable database in this test: recordConfigFingerprint rejects.
    const result = checkConfigOnce();
    await vi.runAllTimersAsync();
    expect(await result).toBe('failed');
    vi.useRealTimers();
    expect(setTimeout.mock.calls.map((c) => c[1])).toEqual([...RETRY_DELAYS_MS]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[audit\] config fingerprint check failed code=\S+ attempts=5$/);
    expect(await checkConfigOnce({ sleep: async () => {} })).toBe('unchanged');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does nothing during next build, and does not use up the once-per-process check', async () => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sleep = vi.fn(async () => {});
    expect(await checkConfigOnce({ sleep })).toBe('skipped');
    expect(sleep).not.toHaveBeenCalled();
    vi.stubEnv('NEXT_PHASE', '');
    expect(await checkConfigOnce({ sleep: async () => {} })).toBe('failed');
  });
});

// Tripwire: a setting that is read from the environment but missing here would change the system silently.
describe('SETTING_NAMES covers every setting the app reads', () => {
  // Not "system configuration": runtime/framework switches, test lanes and per-process flags.
  const EXCLUDED = new Set(['NODE_ENV', 'NEXT_RUNTIME', 'NEXT_PHASE', 'TEST_DATABASE_URL', 'CI', 'PORT', 'HOSTNAME', 'TZ', 'VITEST', 'PLAYWRIGHT_TEST_BASE_URL']);
  const root = path.join(process.cwd(), 'src');
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !full.includes(`${path.sep}test${path.sep}`)) files.push(full);
    }
  };
  walk(root);

  const readNames = (f: string): string[] => {
    const text = readFileSync(f, 'utf8');
    const names = new Set<string>();
    for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) names.add(m[1]);
    for (const m of text.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) names.add(m[1]);
    // The config.ts files read through small helpers: clean('NAME'), flag('NAME', ...), ...
    if (/(^|[\\/])config\.ts$/.test(f)) for (const m of text.matchAll(/\b[a-zA-Z]+\(\s*['"]([A-Z][A-Z0-9_]{3,})['"]/g)) names.add(m[1]);
    return [...names];
  };

  it('every environment variable read in src is in SETTING_NAMES or deliberately excluded', () => {
    expect(files.length).toBeGreaterThan(100);
    const known = new Set<string>(SETTING_NAMES);
    const missing = files.flatMap((f) => readNames(f).filter((n) => !known.has(n) && !EXCLUDED.has(n)).map((n) => `${n} (${path.relative(root, f)})`));
    expect(missing).toEqual([]);
    for (const name of EXCLUDED) expect(SETTING_NAMES as readonly string[]).not.toContain(name);
  });

  it('every deprecated alias providers.ts still reads is in SETTING_NAMES, except the one it deliberately ignores', async () => {
    const { DEPRECATED_FLAGS } = await import('@/lib/auth/providers');
    for (const alias of Object.values(DEPRECATED_FLAGS)) {
      // microsoftConfig() does not honour NEXT_PUBLIC_MICROSOFT_ENABLED.
      expect((SETTING_NAMES as readonly string[]).includes(alias), alias).toBe(alias !== 'NEXT_PUBLIC_MICROSOFT_ENABLED');
    }
  });
});
