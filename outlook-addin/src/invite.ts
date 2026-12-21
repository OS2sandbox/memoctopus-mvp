/**
 * The invite address on the meeting form. On a meeting with no Teams link yet the
 * add-in cannot arm anything (Outlook makes the link only when the invitation is
 * sent), so it adds the server's invite mailbox as a participant instead; the
 * server arms the meeting once the invitation reaches that mailbox. Removing the
 * address sends the mailbox a cancellation, which switches the meeting off again.
 *
 * Only the form is touched, never saved: Outlook sends the change with the
 * invitation, as if the organizer had typed the address in.
 */

import type { AsyncResult, EmailAddressDetails, OfficeApi, OrganizerItem, Recipients } from './office';

/** How the participant reads in the invitation. */
const DISPLAY_NAME = 'OS2taletiltekst';

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function run<T>(
  office: OfficeApi,
  call: (callback: (result: AsyncResult<T>) => void) => void,
  failure: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    call((res) => {
      if (res.status === office.AsyncResultStatus.Succeeded) resolve(res.value);
      else reject(new Error(`${failure}: ${res.error?.message ?? 'ukendt fejl'}`));
    });
  });
}

function read(office: OfficeApi, list: Recipients): Promise<EmailAddressDetails[]> {
  return run(office, (cb) => list.getAsync(cb), 'Mødets deltagere kunne ikke læses');
}

/** Both attendee lists, required first. */
function readBoth(office: OfficeApi, item: OrganizerItem) {
  return Promise.all([
    read(office, item.requiredAttendees).then((people) => ({ list: item.requiredAttendees, people })),
    read(office, item.optionalAttendees).then((people) => ({ list: item.optionalAttendees, people })),
  ]);
}

/** Whether the address is among the required or the optional attendees, in any case. */
export async function isInvited(office: OfficeApi, item: OrganizerItem, address: string): Promise<boolean> {
  const lists = await readBoth(office, item);
  return lists.some(({ people }) => people.some((p) => same(p.emailAddress, address)));
}

/** Adds the address as an optional attendee, unless it is on the meeting already. */
export async function addInvite(office: OfficeApi, item: OrganizerItem, address: string): Promise<void> {
  if (await isInvited(office, item, address)) return;
  await run<void>(
    office,
    (cb) => item.optionalAttendees.addAsync([{ emailAddress: address, displayName: DISPLAY_NAME }], cb),
    'OS2taletiltekst kunne ikke tilføjes som deltager',
  );
}

/** Takes the address off whichever attendee list holds it, leaving everyone else. */
export async function removeInvite(office: OfficeApi, item: OrganizerItem, address: string): Promise<void> {
  for (const { list, people } of await readBoth(office, item)) {
    const rest = people.filter((p) => !same(p.emailAddress, address));
    if (rest.length === people.length) continue;
    await run<void>(office, (cb) => list.setAsync(rest, cb), 'OS2taletiltekst kunne ikke fjernes fra deltagerne');
  }
}
