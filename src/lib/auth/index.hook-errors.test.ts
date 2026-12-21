// The real login and audit hooks against a database that is down: login must still succeed.
import { expect, it, vi } from 'vitest';

const down = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED secret@example.dk'), { code: 'ECONNREFUSED' }));
vi.mock('@/lib/db', () => ({ db: {}, pool: { query: down, connect: down } }));

interface AuthHooksView {
  databaseHooks: { session: { create: { after(session: Record<string, unknown>, ctx: unknown): Promise<unknown> } } };
  hooks: { after(ctx: unknown): Promise<{ response?: unknown }> };
}

it('the session and failed-login hooks resolve (never block login) with every database call failing, and log no values', async () => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3004');
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('BOOTSTRAP_ADMIN_EMAILS', 'secret@example.dk');
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const options = (await import('./index')).auth.options as unknown as AuthHooksView;

  const session = { userId: 'u1', token: 'session-token-secret', ipAddress: '203.0.113.5', userAgent: 'UA' };
  await expect(options.databaseHooks.session.create.after(session, { path: '/sign-in/email' })).resolves.toBeUndefined();
  const failed = await options.hooks.after({
    path: '/sign-in/email',
    body: { email: 'secret@example.dk', password: 'pw-secret' },
    headers: new Headers({ 'x-forwarded-for': '203.0.113.6' }),
    context: { returned: Object.assign(new Error('nope'), { statusCode: 401 }) },
    returnHeaders: true,
  });
  expect(failed.response).toBeUndefined();

  // The writes were attempted and dropped, with content-free lines only.
  expect(err).toHaveBeenCalled();
  expect(warn.mock.calls.some((c) => String(c[0]).includes('[audit] event dropped type=auth.login'))).toBe(true);
  const logged = JSON.stringify([...err.mock.calls, ...warn.mock.calls]);
  for (const secret of ['secret@example.dk', 'pw-secret', 'session-token-secret']) expect(logged).not.toContain(secret);
  vi.unstubAllEnvs();
});
