import { expect, it } from 'vitest';
import { EVENT_TYPES } from './events';
import { eventTypeLabel, eventTypeLabels, sourceBadgeLabels, sourceLabels } from './labels.da';

it('gives every event type its own label, marks client events as self-reported, and names an unknown type with its code', () => {
  expect(new Set(Object.values(eventTypeLabels)).size).toBe(EVENT_TYPES.length);
  expect([sourceLabels.client, sourceBadgeLabels.client]).toEqual(['Selvrapporteret af klienten', 'selvrapporteret']);
  expect(eventTypeLabel('meeting.delete')).toBe('Møde slettet');
  expect(eventTypeLabel('toString')).toBe('Ukendt hændelsestype (toString)');
});
