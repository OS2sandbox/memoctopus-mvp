import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from './events';
import { CATEGORIES, CATEGORY_KEYS, eventTypesOfCategory, isCategoryKey } from './categories';

// CATEGORY_OF is an exhaustive Record over EventType (a type without a category does not compile).
describe('audit categories', () => {
  it('put every catalogue type into exactly one of the six labelled categories', () => {
    const all = CATEGORY_KEYS.flatMap((k) => eventTypesOfCategory(k));
    expect([...all].sort()).toEqual([...EVENT_TYPES].sort());
    expect(CATEGORIES.map((c) => c.label)).toEqual(['Login og adgang', 'Skabeloner', 'Møder og optagelser', 'Visning og afspilning', 'Redigering af møder', 'Loggen og systemet']);
    expect([...eventTypesOfCategory('login')].sort()).toEqual(['auth.login', 'auth.login_failed', 'authz.denied']);
    expect([...eventTypesOfCategory('views')].sort()).toEqual(['meeting.audio_play', 'meeting.minutes_view', 'meeting.transcript_view']);
  });

  it('isCategoryKey narrows safely', () => {
    expect(isCategoryKey('login')).toBe(true);
    expect(isCategoryKey('constructor')).toBe(false);
    expect(isCategoryKey(undefined)).toBe(false);
  });
});
