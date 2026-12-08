import { existsSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// teamsInviteConfig() decides whether the invite mailbox is read. When an operator
// sets TEAMS_INVITE_MAILBOX and it still stays off, invitations to it simply do
// nothing, so the reason has to be in the server log.

const TENANT = '11111111-1111-1111-1111-111111111111';
const saved = { ...process.env };

/** A fresh module each time: the warning is logged once per process. */
async function load() {
  vi.resetModules();
  return (await import('@/lib/auth/providers')).teamsInviteConfig;
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  process.env.TEAMS_INVITE_MAILBOX = 'os2taletiltekst@syddjurs.dk';
  process.env.TEAMS_GRAPH_ENABLED = 'true';
  process.env.MICROSOFT_CLIENT_ID = '33333333-3333-3333-3333-333333333333';
  process.env.MICROSOFT_CLIENT_SECRET = 'secret';
  process.env.MICROSOFT_TENANT_ID = TENANT;
  delete process.env.MICROSOFT_ENABLED;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

describe('teamsInviteConfig', () => {
  it('is on, quietly, with the mailbox lower-cased and trimmed', async () => {
    process.env.TEAMS_INVITE_MAILBOX = ' OS2taletiltekst@Syddjurs.dk ';
    const teamsInviteConfig = await load();
    expect(teamsInviteConfig()).toEqual({ mailbox: 'os2taletiltekst@syddjurs.dk' });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined],
    ['blank', '  '],
  ])('is off, quietly, while the mailbox is %s', async (_name, value) => {
    if (value === undefined) delete process.env.TEAMS_INVITE_MAILBOX;
    else process.env.TEAMS_INVITE_MAILBOX = value;
    delete process.env.TEAMS_GRAPH_ENABLED;
    const teamsInviteConfig = await load();
    expect(teamsInviteConfig()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  const rejected: [string, () => void, RegExp][] = [
    ['the Graph integration is off', () => { delete process.env.TEAMS_GRAPH_ENABLED; }, /TEAMS_GRAPH_ENABLED/],
    ['Microsoft credentials are missing', () => { delete process.env.MICROSOFT_CLIENT_SECRET; }, /MICROSOFT_CLIENT_SECRET/],
    ['the tenant is left at common', () => { delete process.env.MICROSOFT_TENANT_ID; }, /MICROSOFT_TENANT_ID.*common/],
    ['the tenant is not a GUID', () => { process.env.MICROSOFT_TENANT_ID = 'syddjurs.dk'; }, /MICROSOFT_TENANT_ID.*syddjurs\.dk/],
    ['the value is not an e-mail address', () => { process.env.TEAMS_INVITE_MAILBOX = 'os2taletiltekst'; }, /e-mail address.*"os2taletiltekst"/],
  ];

  it.each(rejected)('logs why it stays off when %s, once', async (_name, configure, reason) => {
    configure();
    const teamsInviteConfig = await load();

    expect(teamsInviteConfig()).toBeNull();
    expect(teamsInviteConfig()).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0] as [string];
    expect(message).toMatch(/^\[invite\] TEAMS_INVITE_MAILBOX is set, but the invite mailbox stays off: /);
    expect(message).toMatch(reason);
    expect(message).toMatch(/See public\/docs\/setup-outlook-addin\.md\.$/);
    expect(message).not.toContain('secret');
  });

  it('points the operator at a guide that exists', () => {
    // Both "stays off" log lines (here and the add-in's in providers.ts) name it.
    expect(existsSync('public/docs/setup-outlook-addin.md')).toBe(true);
  });
});
