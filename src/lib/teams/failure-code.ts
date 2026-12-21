import { GraphError } from './graph-client';
import { ResolveError } from './meeting-resolver';

/** Why a Teams action failed, for the audit log, from a closed set (never the message, which can carry Graph's text). */
export function teamsFailureCode(err: unknown): string {
  if (err instanceof GraphError) {
    if (err.code !== 'http') return err.code;
    return Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? `http_${err.status}` : 'http';
  }
  if (err instanceof ResolveError) return `resolve_${err.code.replace(/-/g, '_')}`;
  return 'unknown';
}
