import { describe, it, expect } from 'vitest';
import { addInvite, isInvited, removeInvite } from './invite';
import type { AsyncResult, EmailAddressDetails, OfficeApi, OrganizerItem } from './office';

const ADDRESS = 'os2taletiltekst@kommune.dk';
const person = (emailAddress: string, displayName = emailAddress): EmailAddressDetails => ({ emailAddress, displayName });

/** A compose form's two attendee lists, as Outlook's Recipients objects. */
function fakeAttendees(required: EmailAddressDetails[] = [], optional: EmailAddressDetails[] = [], { readFails = false } = {}) {
  const lists = { required: [...required], optional: [...optional] };
  const calls: string[] = [];
  const recipients = (name: keyof typeof lists) => ({
    getAsync: (cb: (r: AsyncResult<EmailAddressDetails[]>) => void) =>
      cb(readFails
        ? { status: 'failed', value: [], error: { name: 'x', message: 'busy', code: 9 } }
        : { status: 'succeeded', value: [...lists[name]] }),
    addAsync: (add: EmailAddressDetails[], cb: (r: AsyncResult<void>) => void) => {
      calls.push(`${name}.add`);
      lists[name].push(...add);
      cb({ status: 'succeeded', value: undefined });
    },
    setAsync: (set: EmailAddressDetails[], cb: (r: AsyncResult<void>) => void) => {
      calls.push(`${name}.set`);
      lists[name] = [...set];
      cb({ status: 'succeeded', value: undefined });
    },
  });
  const item = { requiredAttendees: recipients('required'), optionalAttendees: recipients('optional') } as unknown as OrganizerItem;
  const office = { AsyncResultStatus: { Succeeded: 'succeeded', Failed: 'failed' } } as unknown as OfficeApi;
  return { office, item, lists, calls };
}

describe('the invite address on the meeting', () => {
  it.each([
    ['required', [person('OS2taletiltekst@Kommune.dk')], []],
    ['optional', [], [person(` ${ADDRESS.toUpperCase()} `)]],
  ] as const)('finds it among the %s attendees, whatever its case', async (_list, required, optional) => {
    const o = fakeAttendees([...required], [...optional]);
    expect(await isInvited(o.office, o.item, ADDRESS)).toBe(true);
  });

  it('adds it once, as an optional attendee named OS2taletiltekst', async () => {
    const o = fakeAttendees([person('a@kommune.dk')]);
    expect(await isInvited(o.office, o.item, ADDRESS)).toBe(false);

    await addInvite(o.office, o.item, ADDRESS);
    await addInvite(o.office, o.item, ADDRESS);

    expect(o.lists.optional).toEqual([{ emailAddress: ADDRESS, displayName: 'OS2taletiltekst' }]);
    expect(o.calls).toEqual(['optional.add']);
  });

  it('does not add it when the organizer already typed it in as a required attendee', async () => {
    const o = fakeAttendees([person(ADDRESS.toUpperCase())]);
    await addInvite(o.office, o.item, ADDRESS);
    expect(o.calls).toEqual([]);
  });

  it.each(['required', 'optional'] as const)('removes it from the %s attendees and leaves everyone else', async (list) => {
    const others = [person('a@kommune.dk')];
    const o = list === 'required'
      ? fakeAttendees([...others, person(ADDRESS.toUpperCase())], [person('b@kommune.dk')])
      : fakeAttendees([person('b@kommune.dk')], [...others, person(ADDRESS)]);

    await removeInvite(o.office, o.item, ADDRESS);

    expect(o.lists[list]).toEqual(others);
    expect(o.calls).toEqual([`${list}.set`]);
    expect(await isInvited(o.office, o.item, ADDRESS)).toBe(false);
  });

  it('says so in Danish when the attendees cannot be read, and changes nothing', async () => {
    const o = fakeAttendees([], [], { readFails: true });
    await expect(addInvite(o.office, o.item, ADDRESS)).rejects.toThrow(/Mødets deltagere kunne ikke læses/);
    expect(o.calls).toEqual([]);
  });
});
