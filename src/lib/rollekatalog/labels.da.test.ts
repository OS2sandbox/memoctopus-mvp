import { describe, expect, it } from 'vitest';
import { ROLLEKATALOG_ERROR_CODES } from './errors';
import { catalogueErrorMessage, syncCountLabels, syncErrorMessage } from './labels.da';
import { SYNC_COUNT_KEYS } from './types';

const GENERIC = 'Synkroniseringen mislykkedes. Intet er ændret.';
const UNKNOWN = ['nope', '', null, undefined, '__proto__', 'constructor'];

describe('labels.da', () => {
  it('has a specific Danish message for every sync code that never shows the code; anything else gets the generic text', () => {
    for (const code of [...ROLLEKATALOG_ERROR_CODES, 'empty_response', 'removal_threshold', 'already_running', 'unexpected']) {
      expect(syncErrorMessage(code), code).not.toBe(GENERIC);
      expect(syncErrorMessage(code)).not.toContain(code);
    }
    for (const c of UNKNOWN) expect(syncErrorMessage(c)).toBe(GENERIC);
    for (const k of SYNC_COUNT_KEYS) expect(syncCountLabels[k]).toBeTruthy();
  });

  it('the catalogue speaks of roles where the sync text would be wrong, and falls back to the sync text', () => {
    for (const c of ['empty_response', 'removal_threshold', 'already_running', 'db_error', 'unexpected', 'invalid_response']) {
      expect(catalogueErrorMessage(c), c).not.toContain(c);
      expect(catalogueErrorMessage(c)).not.toContain('brugere');
    }
    expect(catalogueErrorMessage('timeout')).toBe(syncErrorMessage('timeout'));
    for (const c of UNKNOWN) expect(catalogueErrorMessage(c)).toBe(GENERIC);
  });
});
