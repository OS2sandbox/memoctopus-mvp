# The Outlook add-in

A button on Outlook's meeting form, **Teams-møde med referat** (**OS2taletiltekst**
on clients without `VersionOverridesV1_1`), that switches the Teams
integration on for a meeting, so nobody has to paste the join link into the
dashboard. Everything after the button is the existing Graph pipeline
(`src/lib/teams/`).

There are two ways in. With the **invite mailbox** on (`TEAMS_INVITE_MAILBOX`, see
[The invite mailbox](#the-invite-mailbox)), the button adds OS2taletiltekst as a
participant before the invitation is sent, and the server switches the meeting on
when the invitation arrives. Without it, the button switches on a meeting that has
already been sent, as described next (in manifest 1.0 and 1.1 through the pane;
from 1.2 the button does it directly, see [Manifest 1.2](#manifest-12-one-button)).

## How it works

1. The organizer opens a Teams meeting in Outlook and presses the button. The button
   (the pane on clients without `VersionOverridesV1_1`; `outlook-addin/src/`, served
   from `/outlook-addin/` on this host) reads the meeting text and finds the Teams link with
   `src/lib/outlook/join-link-from-body.ts`. In new Outlook and Outlook on the web
   the link is only in the text once the invitation has been sent.
2. It signs in with **nested app authentication (NAA)**: Outlook brokers an
   Entra access token for this app's own API (`api://<client-id>/access_as_user`),
   silently, or with a Microsoft pop-up the first time.
3. It calls `POST /api/outlook/meetings` with that token. The server verifies it
   (`src/lib/outlook/addin-auth.ts`: signature from the tenant's keys, issuer and
   `tid` = our tenant, audience = our API, issued to our client, scope
   `access_as_user`), finds the user by the token's `sub` (the Microsoft account id
   better-auth stored at dashboard sign-in), and registers and arms the meeting
   exactly as the dashboard's Mødelink box does (`src/lib/teams/register.ts`).
   The row is marked `origin = 'outlook'`.
4. The dashboard and the Arkiv import Outlook meetings they have not seen from
   `GET /api/teams/meetings` (`src/lib/outlook/import-meetings.ts`), under the
   server's id, as ordinary Graph-managed Teams meetings.

A user must have signed in to OS2taletiltekst with Microsoft once: that is where the
delegated Graph token the server arms with comes from.

### The storage rule

Someone who arms a meeting from Outlook comes back later, maybe days later. So for
`origin = 'outlook'` rows the background poller does nothing until the user **opens
the meeting** in OS2taletiltekst (the screen's forced poll sets `opened_at`). Until
then the recording stays where Teams put it, in the organizer's OneDrive. Opening it
starts the fetch with the user there to collect the transcript. As for any Teams
meeting, the recording is then deleted from OneDrive once the user's browser has
saved the transcript, unless `TEAMS_DELETE_RECORDING=false` or
`TEAMS_ARTIFACT_MODE=transcript-only`, where it is never deleted. On clients that
still get the pane (no `VersionOverridesV1_1`), its note says which applies
(`deletesRecording` from `GET /api/outlook/config`); the 1.2 button does not. A meeting
nobody opens within 30 days (`OUTLOOK_UNOPENED_GIVE_UP_MS`) is marked failed and is
never fetched, even if it is opened later. Its recording is not deleted by us
(nothing was downloaded to identify it by); it stays under the tenant's own Teams
retention. See `isDeferred()` in `src/lib/teams/store.ts` and the top of
`pollMeeting()`.

## Turning it on

**The IT admin's step-by-step guide is
[`public/docs/setup-outlook-addin.md`](../public/docs/setup-outlook-addin.md)** (in
Danish, like the Teams guide; the app serves it at `/docs/setup-outlook-addin.md`). It
covers the app registration, the server, deploying the add-in, the invite mailbox, how
to check each step, troubleshooting and turning it off again. Keep the steps there;
this section is only the outline.

1. **The app registration** the dashboard signs in with (`MICROSOFT_CLIENT_ID`) gets
   two redirect URIs under *Single-page application*, `brk-multihub://<this host>` and
   `brk-9199bf20-a13f-4107-85dc-02114787ef48://<this host>` (the host only, the second
   being Outlook on the web's own broker), an exposed API `api://<client-id>` with the
   scope `access_as_user`, and admin consent for that scope. All of it is additive; the
   dashboard's sign-in is unaffected.
2. **The server:** `OUTLOOK_ADDIN_ENABLED=true` (needs `TEAMS_GRAPH_ENABLED=true` and a
   tenant-id `MICROSOFT_TENANT_ID`), optionally `OUTLOOK_ADDIN_ALLOWED_USERS`, then a
   restart. The manifest is served at `https://<this host>/outlook-addin/manifest.xml`,
   built from `BETTER_AUTH_URL`. A 404 there means the add-in stayed off, and the log
   says why, once per start
   (`[outlook] OUTLOOK_ADDIN_ENABLED=true, but the add-in stays off: …`).
3. **Microsoft 365 admin center → Integrated apps → Upload custom apps**, as the manifest
   **file** (the URL option needs the server to be reachable from Microsoft's cloud),
   assigned to users or a group. Up to 24 hours before the button shows.
4. Optionally the **invite mailbox**, below.

`OUTLOOK_ADDIN_ID` gives a deployment its own add-in id, for when two deployments
(staging and production) share a tenant. Changing it on a deployment users already
have makes a new add-in, which the admin uploads and assigns again.

### The add-in's own app registration (`OUTLOOK_ADDIN_CLIENT_ID`)

When the Microsoft 365 admin center deploys the add-in, it creates an app registration
of its own, usually with the add-in's name. If the dashboard's registration cannot be
changed, the add-in can sign in with that one instead: it gets the two `brk-…://`
redirect URIs and nothing else, and `OUTLOOK_ADDIN_CLIENT_ID` is set to its client id.

The add-in then asks for that app's **ID token** instead of an access token, and the
server (`verifyAddinIdToken()`) checks its signature, issuer and `tid` (our tenant),
audience (that app), that it is an ID token, and that it carries an `oid`. `sub`
differs per app registration, so the user is found by **object id** instead: the `oid`
in the ID token better-auth stored at their dashboard sign-in. Nothing about Graph
changes; every Graph call still uses the user's dashboard grant. Leave the variable
empty to go back to the dashboard's registration.

### Changing the manifest

When `src/lib/outlook/manifest.ts` changes, bump `ADDIN_VERSION`; the admin uploads
the new file, because the admin center keeps the file it was given (the guide's "Når
der kommer en ny version af knappen" tells them how). `manifest.test.ts` pins a hash of
the output to the version, so a change without a bump fails the tests. Changes to the
pane itself (`outlook-addin/src/`) need only a deploy.

Moving from 1.0 took about a day to reach Outlook. **Rolling back** means updating
the add-in with an older manifest again, built for this host by `buildManifest()` as
of commit `e595ba65` (1.1) or `98fd3ab` (1.0).

### Working on the pane

`npm run build` builds the pane into `public/outlook-addin/` before `next build`,
but `npm run dev` does not build it at all. Run `npm run build:addin` once before
`npm run dev`, and again after every change under `outlook-addin/src/`, then
reload the pane. `public/outlook-addin/` is build output, not checked in.

## Why not just use the Teams toggle?

With Outlook's own **Teams-møde** toggle, the join link only exists once the meeting
is saved or sent. The add-in reads the invitation, so it has to be reopened after
that: save, reopen, press the button. Two ways round that were tried:

- **Arming on Send** (`OnAppointmentSend`, tested 2026-11-02 in Outlook on the web,
  Syddjurs tenant): Outlook does run the send event from the ordinary meeting form,
  but the Teams link is **not** in the body at Send, nor 1.5 s later. Outlook adds it
  after the send, to the stored item; the form the add-in reads never gets it. Dead
  end without reading the calendar (`Calendars.Read`), which we do not want.
- **Detecting the toggle**: Office.js has no API for it.

## Manifest 1.1: the menu command, and what does not work

Manifest 1.1.0.0 (same id) adds a menu command, **Teams-møde med referat**
(`insertOs2Meeting`, `outlook-addin/src/provider.ts`), beside the pane button, and
`ReadWriteItem` (1.0 had `ReadItem`). The command does what the pane's "Slå til" does,
without opening the pane: it reads the Teams link Outlook's own toggle put in the
invitation, arms that meeting, and reports in the form's notification bar. On the
web and in new Outlook that link is only there once the invitation has been sent, so
without the invite mailbox the flow stays **send, reopen, Slå til** (or the menu
command). With it, the command on an unsent meeting adds the invite address instead.

Tried and dropped (2026-11-06), so nobody tries them again:

- **Our own Teams meeting** (`POST /me/onlineMeetings` from a server route, since
  removed): it records fine, but Outlook shows its **Join** button only for
  meetings its own toggle made, or for provider add-ins published in Microsoft's
  Marketplace, so attendees got a bare link in the text.
- **Saving the meeting from the add-in** (`item.saveAsync`) so Outlook makes its link
  before send: Outlook on the web made no Teams meeting on the add-in's save, and
  switched its own Teams toggle **off**. A user who did not notice would send a
  meeting without Teams.
- **Outlook putting the add-in in place of its Teams toggle**, as Microsoft documents
  for online-meeting providers: on the web it shows up as a menu beside the pane button.

Arming before send without the reopen would take `Calendars.Read` on the users'
calendars, which is ruled out. The invite mailbox below gets the same result by
reading one shared mailbox's calendar instead.

### Manifest 1.2: one button

Manifest 1.2.0.0 drops the pane button for current clients (`VersionOverridesV1_1`),
so **Teams-møde med referat** is the add-in's only button. Next to the pane button,
Outlook showed the two as a menu under the add-in's name, and users had to guess
which one to press. Clients without `VersionOverridesV1_1` keep the pane button, the
only command they have. Switching off is still covered: removing OS2taletiltekst as a
participant (the invite mailbox), or **Slå fra** in the dashboard. The pane's
recording note and its recurring-series notice are not (see
[The storage rule](#the-storage-rule) and the Limits at the end). The admin must upload
the new manifest, and Outlook can take up to 24 hours to show the change; the 1.1
manifest keeps working until then.

## The invite mailbox

The organizer adds `os2taletiltekst@<kommune>.dk` as a participant (the add-in
button does it) and sends the invitation with Outlook's own **Teams-møde** toggle
on. Exchange puts the meeting in that mailbox's calendar, and the server reads that
one calendar, finds the Teams link and the organizer, and arms the meeting with the
organizer's own Graph grant from their dashboard sign-in. No reopening, and
attendees can see that the meeting is recorded.

### What the user does

1. On the new-meeting form: switch **Teams-møde** on, then press **Teams-møde med
   referat** (manifest 1.1 has it under **OS2taletiltekst**). The add-in
   first checks with `GET /api/outlook/ready` that this user can be switched on (a
   Microsoft sign-in with the Graph scopes, on the allow-list, and known to
   OS2taletiltekst under the address they use in Outlook) and says why not if they
   cannot. Then it adds the address to the optional attendees.
2. Send. About a minute later the meeting is in the Arkiv.

Typing the address by hand works the same way, so phones, the Teams calendar and
Outlook without the add-in are covered too. Removing the participant again, or
cancelling the meeting, switches it off.

### How the server does it

`src/lib/teams/invite-poller.ts` runs `processInvites()`
(`src/lib/teams/invite-mailbox.ts`) every minute under its own advisory lock. It
lists the mailbox's calendar for the next 60 days with **app-only** Graph
(`src/lib/teams/app-token.ts`, client credentials of the dashboard's app
registration) and compares it with `public.teams_invites`
(`src/lib/teams/invite-store.ts`), one row per calendar event:

- **New event:** the Teams link comes from `onlineMeeting.joinUrl`, else from the
  body. The organizer is matched to an OS2taletiltekst user by e-mail and must be on
  `OUTLOOK_ADDIN_ALLOWED_USERS` when it is set. Then `armFromOutlook()` arms it as an
  Outlook meeting (`origin = 'outlook'`, same storage rule as above), one row per
  occurrence of a series.
- **Changed event:** a new time updates the meeting's schedule; a new Teams link
  switches the old one off and arms the new one.
- **Cancelled event, or a future one that has gone:** switched off, as long as
  nothing has been collected yet.
- **Refused events** are stored with a reason (`forwarded`, `no_teams_link`,
  `unknown_organizer`, `not_allowed`, `forbidden` (disabled, or no role while
  `REQUIRE_ROLE_TO_LOGIN` is on), `reauth_required`, `graph_error`) and tried
  again after an hour or when the event changes. The log line is
  `[invite] <user> refused <event> (<reason>)`; nothing personal is logged and
  nothing but ids, times and the link is stored.
- **Audit log:** every arm and switch-off is a `teams.meeting_register` /
  `teams.meeting_unregister` event with the organizer as actor, source `system` and
  `trigger: invite` (docs/central-access/audit.md); a `forbidden` refusal is the
  `authz.denied` row of the access check.

**Forwarded invitations are refused.** An attendee who forwards the invitation to
the mailbox must not be able to switch on someone else's meeting. The organizer's
own invitation lists the mailbox among the attendees; a forwarded copy does not. That
verdict is kept for good per meeting (`iCalUId`, or the series for an occurrence),
because Exchange afterwards adds a forwardee to the organizer's attendee list, and
the organizer's next update would otherwise pass. An organizer whose meeting was
refused this way can still press **Teams-møde med referat** on the sent meeting, which
switches it on directly from the Teams link.

### Setting it up

Step by step, with the PowerShell, in the guide's *Del B*
([`public/docs/setup-outlook-addin.md`](../public/docs/setup-outlook-addin.md)). In
outline, the Exchange admin:

1. creates a **shared mailbox** (no licence), internal senders only, with
   `AutomateProcessing AutoUpdate` so invitations land in its calendar;
2. locks it down: calendar default permission `None` (its busy times would skew the
   Scheduling Assistant), **no FullAccess holders**, and an MRM retention policy that
   deletes its items after 30 days. MRM ages a calendar item from the meeting's **end**,
   which matters: a rule that counted from arrival would delete meetings booked more
   than 30 days ahead, and the poller switches a future meeting off when it vanishes;
3. grants the dashboard app Exchange's **Application Calendars.Read** role scoped to that
   one mailbox (RBAC for Applications: `New-ServicePrincipal`, `New-ManagementScope`,
   `New-ManagementRoleAssignment`), checked with `Test-ServicePrincipalAuthorization`.
   It can take up to two hours to take effect.

**Never grant `Calendars.Read` under API permissions in Entra**: that is every
calendar in the tenant and bypasses the scope. The mailbox holds the subject, text and
attendee list of every meeting switched on this way, hence the lock-down.

Then on the server:

```bash
TEAMS_INVITE_MAILBOX=os2taletiltekst@<kommune>.dk   # needs TEAMS_GRAPH_ENABLED=true and a tenant-id MICROSOFT_TENANT_ID
```

With it unset, nothing new runs and the add-in behaves as before. If it is set but
stays off, the log says why, once per start
(`[invite] TEAMS_INVITE_MAILBOX is set, but the invite mailbox stays off: …`). The
manifest does not change, so Outlook needs no new upload.
`scripts/invite-mailbox-check.mjs` shows what the app sees in the calendar.

### Limits

- **Silent failures.** The add-in cannot see whether Outlook's Teams toggle is on
  before send, so it says "Husk Teams-møde". A meeting sent without Teams, by an
  organizer who never signed in to OS2taletiltekst with Microsoft, or whose stored
  sign-in has expired (90 days unused, or a password change), is refused in the log
  only.
- **Late meetings.** A meeting sent a minute before it starts is switched on after it
  has started, which needs "Start optagelse" in Teams. "Møde nu" has no invitation.
- **A series is one Teams meeting**, as above. Occurrences more than 60 days ahead
  are picked up as they come into view.
- **The organizer is matched by e-mail.** An organizer whose address differs from the
  one OS2taletiltekst holds is refused (`unknown_organizer`); the add-in's check
  says so before it adds the address, but typing the address by hand gets no warning.
- The participant never answers, and an external attendee who replies to all gets a
  bounce from it (internal senders only).
- What Exchange does with invitations to a shared mailbox is not fully documented by
  Microsoft (the calendar entry, `onlineMeeting.joinUrl` on an attendee's copy, the
  attendee list of a forwarded copy). The first deployment is a pilot that checks it.

## When it does not work

**"Mødet har endnu intet Teams-link."** In new Outlook and Outlook on the web the
Teams link only lands in the meeting text once the invitation is sent. Send it, open
the meeting again from the calendar, and press the button.

**"Microsoft-login mislykkedes … Fejlkode: …"** The button (the pane on clients
without `VersionOverridesV1_1`) shows the code Entra or MSAL gave. The full error is
in the browser console (F12), on the line starting `[os2taletiltekst]`; its
Correlation ID finds the attempt in Entra's sign-in logs.

The codes and their fixes (AADSTS700046, 50011, 500011, 65001, 53003), and what the
invite mailbox's log reasons mean, are in the guide's *Fejlsøgning*
([`public/docs/setup-outlook-addin.md`](../public/docs/setup-outlook-addin.md)).

Lines in the console from Outlook itself (`owa.*.js`, `[Violation] … unload is not
allowed`) are Outlook's own and unrelated.

## Limits

- Outlook must reach this host: on the municipality's network or VPN.
- The button is only on the organizer's meeting form (the manifest declares
  `AppointmentOrganizerCommandSurface` alone): an invitee never sees it. Someone
  who organizes the appointment in Outlook but not the Teams meeting behind its
  link (a pasted link, a delegate) gets the meeting registered, and the button's
  notice says the Teams organizer must start transcription.
- A recurring series is one Teams meeting. Switching OS2taletiltekst on for any
  occurrence sets automatic recording on that meeting, so Teams records every
  occurrence; only the ones switched on are fetched, and the other recordings stay
  in Teams. The pane says so on a recurring appointment; the 1.2 button does not.
  Neither refuses.
- Classic Outlook older than build 2409 and Office LTSC have no NAA. These clients
  read `VersionOverridesV1_1` and so get the 1.2 button; it checks for NAA before
  anything else, as the pane does, and says so (`SIGN_IN_UNSUPPORTED` in
  `outlook-addin/src/meeting.ts`). The Mødelink box still works.
- A Conditional Access rule "Require approved client app" blocks NAA for its users.
