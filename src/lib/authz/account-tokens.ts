import { defaultRunner, errorLabel, type SqlQueryable } from './pg-runner';

/**
 * Removes the stored id token of the person's Microsoft account: at every login, and after every Graph token
 * fetch, because a better-auth refresh stores Entra's fresh id token (with its claims) in plaintext. Never throws.
 */
export async function scrubMicrosoftIdToken(userId: string, runner: SqlQueryable = defaultRunner()): Promise<void> {
  try {
    await runner.query(
      `UPDATE public.accounts SET id_token = NULL
        WHERE user_id = $1 AND provider_id = 'microsoft' AND id_token IS NOT NULL`,
      [userId],
    );
  } catch (err) {
    console.error(`[authz] token step failed: scrub_id_token (${errorLabel(err)})`);
  }
}
