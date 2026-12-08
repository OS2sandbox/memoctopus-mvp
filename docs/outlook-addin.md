# The Outlook add-in

A button on Outlook's meeting form, **OS2taletiltekst**, that switches the Teams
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

1. The organizer opens a Teams meeting in Outlook and presses the button. The task
   pane (`outlook-addin/src/`, served from `/outlook-addin/taskpane.html` on this
   host) reads the meeting text and finds the Teams link with
   `src/lib/outlook/join-link-from-body.ts`. In new Outlook and Outlook on the web
   the link is only in the text once the invitation has been sent.
2. The pane signs in with **nested app authentication (NAA)**: Outlook brokers an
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
`TEAMS_ARTIFACT_MODE=transcript-only`, where it is never deleted. The pane's note
says which applies (`deletesRecording` from `GET /api/outlook/config`). A meeting
nobody opens within 30 days (`OUTLOOK_UNOPENED_GIVE_UP_MS`) is marked failed and is
never fetched, even if it is opened later. Its recording is not deleted by us
(nothing was downloaded to identify it by); it stays under the tenant's own Teams
retention. See `isDeferred()` in `src/lib/teams/store.ts` and the top of
`pollMeeting()`.

## Turning it on

### 1. The app registration (Entra admin, once)

On the **existing** app registration the dashboard signs in with (the one in
`MICROSOFT_CLIENT_ID`). All three are additive; the dashboard's sign-in is unaffected.

| Where | What |
|---|---|
| Authentication → Add a platform → Single-page application | Two redirect URIs, both under *Single-page application* (not *Web*): `brk-multihub://<this host>` and `brk-9199bf20-a13f-4107-85dc-02114787ef48://<this host>`, e.g. `brk-multihub://taletiltekst.example.dk`. The host only: no `https://`, no path. The second is Outlook on the web's own broker; without it sign-in there fails with AADSTS700046 |
| Expose an API | Application ID URI `api://<client-id>`; add scope `access_as_user` (who can consent: admins and users; enabled) |
| API permissions → Add → My APIs → this app | Delegated `access_as_user`, then **Grant admin consent** |
| Manifest | `"requestedAccessTokenVersion": 2` (v2 tokens; v1 is accepted too) |

#### Alternative: the add-in's own app registration (`OUTLOOK_ADDIN_CLIENT_ID`)

When the Microsoft 365 admin center deploys the add-in, it creates a second app
registration of its own, usually with the add-in's name (created by "Office 365
Portal", with the add-in listed under `addIns` in its manifest). If the dashboard's
registration cannot be changed, the add-in can sign in with that one instead:

| Where (on the add-in's registration) | What |
|---|---|
| Authentication → Single-page application | The same two `brk-…://<this host>` redirect URIs as above. If the page refuses them, the *Microsoft Graph App Manifest* tab takes them under `"spa"` → `"redirectUris"` |
| API permissions | Nothing to add. If the tenant does not let users consent, **Grant admin consent** for sign-in (`openid`, `profile`) when the pop-up asks for approval |

Then set `OUTLOOK_ADDIN_CLIENT_ID=<that app's client id>` on the server. The add-in
asks for that app's **ID token** instead of an access token, and the server
(`verifyAddinIdToken()`) checks its signature, issuer and `tid` (our tenant), audience
(that app), that it is an ID token, and that it carries an `oid`. `sub` differs per
app registration, so the user is found by **object id** instead: the `oid` in the ID
token better-auth stored at their dashboard sign-in. Nothing about Graph changes;
every Graph call still uses the user's dashboard grant. Leave the variable empty to go
back to the dashboard's registration.

### 2. The server

```bash
OUTLOOK_ADDIN_ENABLED=true   # needs TEAMS_GRAPH_ENABLED=true and a tenant-id MICROSOFT_TENANT_ID
OUTLOOK_ADDIN_ALLOWED_USERS=someone@example.dk   # optional: only these users; empty = everyone
OUTLOOK_ADDIN_CLIENT_ID=     # optional: the add-in's own app registration (see above)
docker compose … up -d app   # a restart is enough; the add-in is built into the image
```

The manifest is then served at `https://<this host>/outlook-addin/manifest.xml`.
If it answers 404 although the flag is set, the server log says why, once per
start (`[outlook] OUTLOOK_ADDIN_ENABLED=true, but the add-in stays off: …`).

Outlook and the admin center tell add-ins apart by the manifest's id. Every
deployment uses the same one unless told otherwise, so when two deployments share
a tenant (staging and production), give all but one its own:

```bash
OUTLOOK_ADDIN_ID=<a new GUID>   # e.g. from `uuidgen`; must be a GUID, or the manifest is refused
```

Leave it unset on the deployment users already have: changing the id makes a new
add-in, which the admin uploads and assigns again (and removes the old one).

### 3. Deploying the add-in (Exchange or Global admin)

Microsoft 365 admin center → **Settings → Integrated apps → Upload custom apps** →
app type *Office Add-in* → upload the manifest **file** (the URL option needs the
server to be reachable from Microsoft's cloud). Assign it to specific users or a
group. It can take up to 24 hours before the button appears in Outlook.

When `src/lib/outlook/manifest.ts` changes, bump `ADDIN_VERSION` and upload the new
file: the admin center keeps the file it was given. `manifest.test.ts` pins a hash
of the output to the version, so a change without a bump fails the tests. Changes
to the pane itself (`outlook-addin/src/`) need only a deploy.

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

### Manifest 1.2: one button

Manifest 1.2.0.0 drops the pane button for current clients (`VersionOverridesV1_1`),
so **Teams-møde med referat** is the add-in's only button. Next to the pane button,
Outlook showed the two as a menu under the add-in's name, and users had to guess
which one to press. Clients without `VersionOverridesV1_1` keep the pane button, the
only command they have. Nothing is lost: a meeting is switched off by removing
OS2taletiltekst as a participant (the invite mailbox), or with **Slå fra** in the
dashboard. The admin must upload the new manifest, and Outlook can take up to 24 hours
to show the change; the 1.1 manifest keeps working until then.

Arming before send without the reopen would take `Calendars.Read` on the users'
calendars, which is ruled out. The invite mailbox below gets the same result by
reading one shared mailbox's calendar instead.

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

### Setting it up (Exchange admin, about 15 minutes)

In Exchange Online PowerShell (`Connect-ExchangeOnline`), with the dashboard app's
client id as `<APP-ID>` and its **Enterprise application** Object ID (not the one
under App registrations) as `<OBJECT-ID>`:

```powershell
# A shared mailbox: no licence, internal senders only, invitations go into its calendar
New-Mailbox -Shared -Name "OS2taletiltekst" -DisplayName "OS2taletiltekst" -Alias os2taletiltekst -PrimarySmtpAddress os2taletiltekst@<kommune>.dk
Set-Mailbox os2taletiltekst@<kommune>.dk -RequireSenderAuthenticationEnabled $true
Set-CalendarProcessing os2taletiltekst@<kommune>.dk -AutomateProcessing AutoUpdate

# Nobody sees its calendar (its busy times would skew the Scheduling Assistant)
$cal = (Get-MailboxFolderStatistics os2taletiltekst@<kommune>.dk -FolderScope Calendar | Select-Object -First 1).FolderPath -replace '/','\'
Set-MailboxFolderPermission "os2taletiltekst@<kommune>.dk:$cal" -User Default -AccessRights None

# The app may read this one calendar, and no other (RBAC for Applications)
New-ServicePrincipal -AppId <APP-ID> -ObjectId <OBJECT-ID> -DisplayName "OS2taletiltekst"
New-ManagementScope -Name "OS2taletiltekst-kalender" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'os2taletiltekst@<kommune>.dk'"
New-ManagementRoleAssignment -Name "OS2taletiltekst-kalender-laes" -App <APP-ID> -Role "Application Calendars.Read" -CustomResourceScope "OS2taletiltekst-kalender"

# Check: InScope True for the mailbox, False for anyone else
Test-ServicePrincipalAuthorization -Identity <APP-ID> -Resource os2taletiltekst@<kommune>.dk
```

**Never grant `Calendars.Read` under API permissions in Entra**: that is every
calendar in the tenant and bypasses the scope. The role assignment can take up to two
hours to take effect. Give nobody FullAccess to the mailbox, and delete its items
after 30 days with a retention policy: it holds the subject, text and attendee list
of every meeting switched on this way.

Then on the server:

```bash
TEAMS_INVITE_MAILBOX=os2taletiltekst@<kommune>.dk   # needs TEAMS_GRAPH_ENABLED=true and a tenant-id MICROSOFT_TENANT_ID
```

With it unset, nothing new runs and the add-in behaves as before. If it is set but
stays off, the log says why, once per start
(`[invite] TEAMS_INVITE_MAILBOX is set, but the invite mailbox stays off: …`). The
manifest does not change, so Outlook needs no new upload.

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

**It must be admin-installed.** Moving from 1.0: Integrated Apps → *OS2taletiltekst*
→ update it with the new `manifest.xml`; it took about a day to reach Outlook.
**Rolling back** to 1.0 = updating it with a 1.0 manifest again: `buildManifest()` as
of commit `98fd3ab`, for this host.

## When it does not work

**"Mødet har endnu intet Teams-link."** In new Outlook and Outlook on the web the
Teams link only lands in the meeting text once the invitation is sent. Send it, open
the meeting again from the calendar, and press the button.

**"Microsoft-login mislykkedes … Fejlkode: …"** The pane shows the code Entra or
MSAL gave. The full error is in the browser console (F12), on the line starting
`[os2taletiltekst]`; its Correlation ID finds the attempt in Entra's sign-in logs.

| Code | Cause | Fix (app registration) |
|---|---|---|
| `AADSTS700046` "Reply Address must have scheme brk-…://" | The redirect URI for that Outlook's broker is missing, or registered as *Web* | Add the URI the message names, `brk-<id>://<this host>`, under *Single-page application* |
| `AADSTS50011` | Redirect URI does not match the host | Check the host in both `brk-…://` URIs is exactly the one the add-in loads from |
| `AADSTS500011` "resource principal … not found" | Application ID URI is not `api://<client-id>` | Expose an API → set it to `api://<client-id>` |
| `AADSTS65001` | No consent for `access_as_user` | API permissions → Grant admin consent |
| `AADSTS53003` | Conditional Access blocks the sign-in | An exception for the app, or for NAA |

Lines in the console from Outlook itself (`owa.*.js`, `[Violation] … unload is not
allowed`) are Outlook's own and unrelated.

## Limits

- Outlook must reach this host: on the municipality's network or VPN.
- The button is only on the organizer's meeting form (the manifest declares
  `AppointmentOrganizerCommandSurface` alone): an invitee never sees it. Someone
  who organizes the appointment in Outlook but not the Teams meeting behind its
  link (a pasted link, a delegate) gets the meeting registered, and the pane says
  the Teams organizer must start transcription.
- A recurring series is one Teams meeting. Switching OS2taletiltekst on for any
  occurrence sets automatic recording on that meeting, so Teams records every
  occurrence; only the ones switched on are fetched, and the other recordings stay
  in Teams. The pane says so on a recurring appointment, but does not refuse.
- Classic Outlook older than build 2409 and Office LTSC have no NAA; the pane says
  so, and the Mødelink box still works.
- A Conditional Access rule "Require approved client app" blocks NAA for its users.
