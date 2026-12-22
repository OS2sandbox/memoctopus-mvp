# Rollekatalog integration: operator guide

For the person who connects the app to a municipality's OS2rollekatalog and keeps it running. Architecture: `README.md`. Audit: `audit.md`.

> **Optional.** Most installations get their roles straight from the IdP's claims (`ACCESS_SOURCE=claims`, `idp.md`) and never run the user and organisation sync (sections 1 to 8); it is dormant unless `ACCESS_SOURCE=rollekatalog`. A municipality may still use OS2rollekatalog *upstream* of the IdP, so that Rollekatalog writes the roles into the IdP's claims; that needs nothing from this guide. What **can** be used in every mode is the read-only **role catalogue** (section 12): the list of roles and role groups a superuser picks from when making a shared prompt available to roles. It needs only a URL and the READ key. In claims mode the sync can also run **for the organisation only** (units and who sits in them, so a bygger can publish to their own unit and the units below it; roles still come from the login): section 14. Which mode you need to share prompts by role or group: section 13.

> **Never run against a live Rollekatalog.** The integration was built from the OS2rollekatalog source (release 2026r4) and tested against synthetic fixtures and an in-process mock server. HTTP statuses for wrong keys, the real size of `organisation/v3` and the menu names in the Rollekatalog UI are modelled, not observed. Do the first sync with a small, known set of users and check the result before you rely on it (section 2).

## 1. What it does

With `ACCESS_SOURCE=rollekatalog`, Rollekatalog decides who holds which role and for which part of the organisation. The app keeps a **read-only mirror** in its own tables (`directory_users`, `org_units`, `org_unit_members`, `role_assignments`, `sync_runs`; rows from this integration have `source='rollekatalog'`). Permission checks read only the mirror, never Rollekatalog, so a Rollekatalog outage does not stop users from working.

```
Rollekatalog --(GET, ApiKey)--> sync --one transaction--> mirror tables --> resolvePrincipal() --> capabilities
```

**The app never writes to Rollekatalog.** It sends only GET requests, and only these (the first two for the sync, the last two for the optional role catalogue, section 12):

| Endpoint | Key (client role) | Used for |
|---|---|---|
| `GET /api/organisation/v3` | `ROLLEKATALOG_ORG_API_KEY` (`ORGANISATION`) | users, org units, positions. Heavy, and synchronized on the Rollekatalog side: do not poll it more often than the sync |
| `GET /api/read/itsystem/roleAssignmentsWithContraints/{system}` | `ROLLEKATALOG_READ_API_KEY` (`READ_ACCESS`) | effective role assignments with resolved org-unit constraint values |
| `GET /api/read/userroles/itsystems`, `GET /api/read/rolegroups` | `ROLLEKATALOG_READ_API_KEY` | the role catalogue: names and identifiers of user roles and role groups, nothing else is kept (unverified paths, section 12) |

An `ORGANISATION` client does not imply `READ_ACCESS` (and vice versa), so a sync needs both keys. Never request `ROLE_MANAGEMENT` or `ADMINISTRATOR` for these clients: they can assign roles, and the app does not need that.

## 2. Setup checklist

Menu names differ by version and language; confirm them in your installation.

1. **Create the IT system and its three system roles by hand (matching the OS2ai roles Admin / Bygger / Bruger) in Rollekatalog.** The app never creates them. IT system identifier: `os2taletiltekst` (or another one, then set `ROLLEKATALOG_ITSYSTEM_ID`). System role identifiers must match exactly (`ROLE_KEYS` in `src/lib/authz/types.ts`); anything else is counted as `assignmentsIgnoredRole` and ignored:

   | Identifier | Name | Org-unit data constraint |
   |---|---|---|
   | `bruger` | Bruger | no |
   | `bygger` | Bygger | no (not tied to units; constraint values are ignored, section 4) |
   | `admin` | Admin | no (constraint values are ignored; all central templates, log access, user and role administration and sync are Admin only) |

   The identifiers are the RoleKeys `admin`, `bygger` and `bruger`. The exact identifiers OS2ai uses for its Admin / Bygger / Bruger roles are **unverified**: if your IT system uses other identifiers, create the system roles with the identifiers above (or the assignments are counted as `assignmentsIgnoredRole`).

   No role needs a data constraint. Constraint types other than the two org-unit types (internal `http://digital-identity.dk/constraints/orgunit/1`, "Enhed", or KOMBIT `.../orgenhed/1`), KLE for instance, are dropped when the answer is parsed (only the fact that such a constraint existed is kept); an `admin` assignment that carries one and no org-unit constraint gets **no row** (section 4).
2. **Build the access.** Create a *jobfunktionsrolle* (UserRole) from each system role, optionally group them in *rollebuketter* (RoleGroups), and assign them to persons, titles or org units. Choose the org unit as the data constraint (*dataafgrænsning*) for `bygger`. Assign `bruger` too if you will use `REQUIRE_ROLE_TO_LOGIN=true`.

   **Every person needs at least one position (*stilling*) in an org unit in Rollekatalog to be mirrored at all.** `organisation/v3` lists only users that have a position, so a person without one is absent from the answer, is never mirrored and cannot log in with a role. This applies to administrators too, and in particular to **external or consultant administrators**, who often have no position: give them one. **Losing the last position disables the person at the next sync and ends their sessions** (section 5), administrators included. Check this before you remove or move a position of an administrator.
3. **Create two API clients**: one with client role `READ_ACCESS`, one with `ORGANISATION`. Keep the keys apart.
4. **Set the environment** (`.env.example` lists every variable): `ROLLEKATALOG_URL` (https), `ROLLEKATALOG_READ_API_KEY`, `ROLLEKATALOG_ORG_API_KEY`, `ROLLEKATALOG_ITSYSTEM_ID`, `INTERNAL_CRON_SECRET`. Restart (`docker compose up -d app`); no rebuild.
5. **Choose how logins are matched** (section 3) and make sure at least one person who can log in via SSO holds `admin` in Rollekatalog and matches a Rollekatalog user. In rollekatalog mode there is no bootstrap administrator and local assignments are ignored.
6. **Run the first sync.** A dry run in local mode is not possible: the admin button "Synkroniser nu" and the cron route answer 409 unless `ACCESS_SOURCE=rollekatalog`, and a 409 from the cron route writes no `sync_runs` row. So set `ACCESS_SOURCE=rollekatalog` (keep `REQUIRE_ROLE_TO_LOGIN=false` meanwhile), restart, and trigger the first sync through the cron route, because the mirror is empty and nobody is an administrator yet:

   ```bash
   curl -s -X POST -H "X-Cron-Secret: $INTERNAL_CRON_SECRET" http://localhost:8080/api/internal/rollekatalog/sync
   # {"status":"success","counts":{...},"errorCode":null}
   ```

   On failure the body carries the `errorCode` (section 10), and the same code is in `sync_runs.error_code` and the "Seneste synkronisering" panel on Administration → Brugere og roller. Fix it and call again; to back out, set `ACCESS_SOURCE=local` and restart. After a good run, log in as the administrator, compare users and organisation in `/admin` with Rollekatalog, and check the counts.
7. **Schedule the sync** (section 6).

## 3. Matching a login to a Rollekatalog user

This section applies with `ACCESS_SOURCE=rollekatalog`, and in `claims` mode once the organisation-only sync is configured (section 14), where the link only gives the person their units (the login's own claims are the roles, `idp.md`). In `local` mode a login is linked by an administrator (never inferred from claims).

A login is linked automatically from a whitelisted snapshot of the person's identity (`public.external_identities`: only `sub`, `email`, `email_verified`, `preferred_username`, `upn`, `oid`, `tid` and `name`, never roles or groups). Which providers feed it, with the providers described in `AUTH_CONFIG_FILE` (or the legacy `MICROSOFT_*` / `OIDC_*` variables when there is no file):

| Provider type | Where the snapshot comes from | What this means for `DIRECTORY_USERID_CLAIM` |
|---|---|---|
| `oidc` (any generic provider) and `entra` (id `microsoft`) | the **id token's own claims**, read once at login from the token the app received from the IdP's token endpoint (its signature is not re-verified, see `idp.md` section 5). Claims that exist only at the userinfo endpoint are not part of it, and neither is the config file's `claims` mapping (`claims.userId` decides the account id only). | any claim of the whitelist the id token carries: `preferred_username` (default), `upn`, `email`, `sub`, `oid`, `name`. |
| `saml` | the **mapped assertion attributes**: `sub` is the attribute named in `claims.userId` (the NameID when it is not set), `email` from `claims.email`, `name` from `claims.name`, `upn` from `claims.upn`, `preferred_username` from `claims.preferredUsername`. There is no `oid` and no `tid` in a SAML identity, and `email_verified` is in practice never true (the plugin's trust option is off), so `DIRECTORY_MATCH=email` **never links a SAML login**. | `sub` (point `claims.userId` at the attribute that holds the Rollekatalog userId or `extUuid`), `upn` or `preferred_username` (map them in `claims`). An attribute you did not map is simply absent: no match, no error. |

`DIRECTORY_USERID_CLAIM` is **one value for the whole installation**: with an OIDC and a SAML provider side by side, both must deliver the Rollekatalog userId under that same name (for SAML: map it with `claims.preferredUsername` or `claims.upn`, whichever you chose). The tenant rule below applies to the Entra provider (id `microsoft`) only. A SAML provider has no tenant check: like a generic OIDC provider it is the operator's own IdP, so make sure it only authenticates your own people. Only trusted SSO providers are matched, never `credential` (email/password) accounts; zero or several candidates never link. The SAML path in `ACCESS_SOURCE=rollekatalog` is covered by unit tests, not by the dev simulation's acceptance run (its SAML stand-in is used by the claims mode only).

| `DIRECTORY_MATCH` | Compares | Notes |
|---|---|---|
| `userid-claim` (default) | the claim named by `DIRECTORY_USERID_CLAIM` (default `preferred_username`) with `ext_user_id` (Rollekatalog `userId`), case-insensitively | usual choice |
| `extuuid-claim` | the same claim with `ext_uuid` (Rollekatalog `extUuid`); must be a uuid | only if the IdP really carries that uuid |
| `email` | the `email` claim with the mirrored email | only with `email_verified === true`; many IdPs do not guarantee that |

Disabled Rollekatalog rows are never link targets, so a reused userId does not make a new person ambiguous. (In claims mode the sync disables nobody; there only the people listed in the latest sync are targets, section 14.) A person deleted and re-created in Rollekatalog (new uuid, same userId) is re-linked at the next login from the old, now disabled row to the new one. A row linked to a different app user is never taken over (logged as `conflict`).

**Entra ID.** `preferred_username` and `upn` are the user principal name, typically `abc123@kommune.dk`, while Rollekatalog's `userId` is usually the plain `abc123`. `oid` is Entra's object id; Rollekatalog's `extUuid` comes from the municipality's own identity source, so the two are generally different values: do not choose `extuuid-claim` with `oid` before you have compared both for a few known users. `DIRECTORY_USERID_TRANSFORM=strip-upn-domain` (`userid-claim` only; default `none`) turns `abc123@kommune.dk` into `abc123` before comparing, but **only when the claim is exactly `<name>@<DIRECTORY_USERID_DOMAIN>`**: one `@`, the domain equal (case-insensitive) to `DIRECTORY_USERID_DOMAIN` (set it to your UPN domain, for example `kommune.dk`), and no `#EXT#` guest marker. Any other claim (a guest or self-edited `abc123@evil.example`, `a@b@kommune.dk`, a name without a domain) is **no match**, because stripping the domain unchecked would let such a user take over the Rollekatalog identity `abc123`. With `strip-upn-domain` and a blank `DIRECTORY_USERID_DOMAIN` nobody matches; the app then logs one content-free line (`userid_domain_missing`) per process on the first affected login. The tenant part is thrown away, which is only safe together with the tenant rule below.

**Microsoft logins never link unless the Entra tenant is ONE tenant (the `tenantId` of the `entra` provider in the config file, or the legacy `MICROSOFT_TENANT_ID`, as a GUID; not `common`, `organizations`, `consumers`, and not a domain name such as `kommune.onmicrosoft.com`, which a login's `tid` (always the GUID) can never equal) and the login's `tid` equals it.** This holds for every `DIRECTORY_MATCH` mode and every `DIRECTORY_USERID_TRANSFORM`: `preferred_username`, `upn` and `email` are mutable and, with the multi-tenant authority, any Entra tenant (guests included) can present a value equal to a Rollekatalog userId. Fix: set `tenantId` (or `MICROSOFT_TENANT_ID`) to your tenant id. The first refusal for this reason logs one content-free line (`microsoft_tenant_not_pinned`) per process; a tenant that is neither a GUID nor a multi-tenant authority also logs `microsoft_tenant_not_guid` once. Generic OIDC providers (`oidc` entries, or the legacy `OIDC_*`) are not restricted this way: you control that IdP, so make sure it only authenticates your own users.

**Where administrators see this in the app.** Administration → Brugere og roller (needs `access.manage`) explains that roles are assigned in Rollekatalog under the IT system `ROLLEKATALOG_ITSYSTEM_ID`, lists the three role identifiers (`bruger`, `bygger`, `admin`), shows the last sync time and, for `sync.run`, the sync panel with "Synkroniser nu". There is no separate overview page.

Verify with a known user before go-live (also one who signs in through SAML, if you use it): log in, then check in `/admin` (Brugere og roller) that the person is linked to the right Rollekatalog user.

**Several Rollekatalog domains.** Role assignments are matched to users on `extUuid` first. The `userId` fallback (for entries without an `extUuid`, only when the `userId` is unique in the mirror) is only safe when `ROLLEKATALOG_DOMAIN` selects **one** domain: userIds are only unique within a domain, so on an installation that serves several domains through one mirror a shared `userId` could attach an assignment to the wrong person. In that case do not rely on the fallback; make sure `extUuid` is set on the assignments, or run one domain per app instance.

## 4. Constraints on roles

No role in the app is tied to org units: a Bygger manages the central templates they created, whatever unit Rollekatalog names in the constraint, and shares them with the units they sit in and those below (`templates.md`). The sync therefore **ignores the org-unit constraint** on every role and writes one unscoped row per person and role.

- `bruger` and `bygger` are granted whatever constraint the assignment carries.
- `admin` is granted only when it is listed in `ROLLEKATALOG_GLOBAL_ROLES` (default `admin`); `none` removes every Rollekatalog administrator.
- **Unreadable constraints fail closed for `admin`.** An `admin` assignment with a non-empty constraint of a type that is not one of the two org-unit types (KLE, or a type a newer Rollekatalog adds) and no org-unit constraint gets no row: it is restricted in a way the app cannot read. Counted in `assignmentsWithoutScope` ("Roller uden område (ikke tildelt)").
- If **any** entry for a person and role fails validation and is dropped (counted under `assignmentRowsSkippedInvalid`), the **whole group** for that person and role is dropped.


## 5. Staleness, removal and guards

- **Staleness.** Every successful sync refreshes `synced_at` on all mirrored assignments. An assignment older than `ROLE_STALE_MAX_SECONDS` (default 86400, 24 h) is ignored: elevated capabilities vanish, the baseline `bruger` stays (unless `REQUIRE_ROLE_TO_LOGIN=true`). If syncs fail for longer than that, administrators lose access, so alert on failed runs and keep the interval well below the limit. Staleness affects roles only; membership and the `disabled` flag keep their last known value.
- **Removal means disabled and signed out.** A user missing from Rollekatalog's answer, or `disabled` there, becomes `disabled=true` in the mirror (the two cases are not told apart): no roles, no baseline, 403 from the APIs and "Ingen adgang" in the app. Rollekatalog does not blank the roles of a disabled user, so the app relies on this flag. **In the same transaction the sync deletes the better-auth sessions of every disabled linked user**, so existing cookies die at once (counter "Sessioner afsluttet", `sessionsRevoked`). The person is re-enabled by a later sync that lists them as active, and then logs in again. Org units are never deleted (a unit that disappears keeps its row, loses its members and assignments); assignments and memberships follow the answer exactly.
- **Org units that Rollekatalog stops exporting keep their old parent link (known limitation).** Units are never deleted, and a unit that is no longer in the answer is not updated, so its row keeps the `parent_uuid` it had at the last sync it appeared in. Children that are still exported are repointed normally. Until an administrator removes such a unit by hand, the stale link can place it in the old tree.
- **Mode symmetry.** In local mode `source='rollekatalog'` assignments are ignored, in rollekatalog mode `source='local'` ones are (and rows of an unknown source in both). The same goes for `source='claims'` rows (written by `ACCESS_SOURCE=claims`, `idp.md`): they count only in claims mode.

A sync fetches everything first and applies it in **one transaction**: a failure rolls back and the mirror stays as it was.

| Guard | Condition | Result |
|---|---|---|
| Single run | another sync holds the Postgres advisory lock | `already_running` (HTTP 409), no new `sync_runs` row |
| Empty response | zero users or zero org units | `empty_response`, nothing changed, cannot be forced |
| Invalid rows | more than `max(3, 5 %)` of the rows of one array fail validation (see below) | `invalid_response`, nothing changed, cannot be forced |
| Removal threshold | the run would disable more than `ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT` (default 30) percent of the enabled mirrored users, or delete more than that share of mirrored assignments, or delete more than that share of the **elevated** assignments (every role except the baseline `bruger`) | `removal_threshold`, nothing changed. The first sync into an empty mirror has no threshold |

The elevated check exists because one `bruger` row per user dominates the overall assignment count: losing most administrators or builders could stay under 30 % of all rows. It compares the elevated rows that would go against all mirrored elevated rows with the same percentage. Assignment rows skipped as invalid are not in the answer, so they count as removals here. On a small installation with only one or two elevated rows, removing any of them trips the guard (one of two is 50 %), so a deliberate change needs "Gennemtving".

**A few malformed rows do not fail the sync.** Rollekatalog's own user and unit ids are free text (`varchar(36)`) supplied by whichever system imported them, so one legacy row with an id that is not a uuid must not stop a 50,000-user organisation. The `organisation/v3` arrays (`users`, `orgUnits`) and the role-assignment answer are therefore validated **row by row**. A row that fails (a user or unit `uuid` that is not a uuid, a user without the `disabled` flag, a unit without a name, a row that is not an object, an assignment entry without `roleIdentifier`) is **dropped and counted**, never stored and never logged. A malformed payload as a whole (not an object, `users` or `orgUnits` missing or not an array, the role-assignment answer not an array) still fails as `invalid_response`.

- **Allowance.** Per array (users, units, assignment rows, assignment entries) at most `max(3, 5 % of its rows, rounded down)` bad rows are accepted: 3 of 10 pass and 4 abort; of 1,000 rows 50 pass and 51 abort. Above that the run fails with `invalid_response` **before anything is written**, so a structurally corrupt export still fails loudly. The constants are `INVALID_ROWS_MIN_ALLOWANCE` and `INVALID_ROWS_MAX_PERCENT` in `src/lib/rollekatalog/schemas.ts` (not exported).
- **A skipped user is simply absent from the answer.** It is treated like any user missing from Rollekatalog: if it was mirrored before it is **disabled** (and signed out), subject to the removal threshold above. Role assignments of a skipped user count as `assignmentsSkippedUnknownUser`. A skipped unit is not stored: its child units become roots (`parent_uuid` NULL, fail closed) and its members lose that membership.
- **Positions.** A position with a malformed shape (not an object, wrong field types) is dropped and counted as `membershipsSkippedInvalid`; the user is kept. A position that points to a unit id that is not a uuid is dropped quietly, because that unit is itself a skipped unit and already counted.
- **Status panel.** The run shows "Brugere sprunget over (ugyldig række)" (`usersSkippedInvalid`), "Enheder sprunget over (ugyldig række)" (`orgUnitsSkippedInvalid`), "Rolle-rækker sprunget over (ugyldig række)" (`assignmentRowsSkippedInvalid`, dropped rows plus dropped entries) and "Stillinger sprunget over (ugyldig række)" (`membershipsSkippedInvalid`). Anything above 0 means Rollekatalog holds rows the app cannot read: fix them there.
- **When the abort happens** (`invalid_response` and the message about too many invalid rows): the run records no counts and the log holds no row content. In Rollekatalog look for users and org units whose uuid is not a 36-character uuid (typically legacy or hand-imported rows, or a broken import that wrote another field into the id) and correct or remove them. If the export as a whole looks wrong (a new Rollekatalog version, a proxy page), check the URL and version as for any `invalid_response`. The abort clears itself on the next run once the rows are fixed.

"Synkroniser nu" can be sent with **"Gennemtving"** (`{"force": true}`) to bypass the removal threshold after you have checked in Rollekatalog that the removal is intended (a reorganisation, say). Only a holder of `sync.run` can; the cron route never forces. The would-be numbers are written to the server log only. Every run leaves a `sync_runs` row (`success` or `failed`, counts, error code) and one `integration.sync_run` audit event (`kind: org_sync`, `trigger`, `status` `success`/`aborted`/`error`, the short code and, on success, the counts; the actor is the administrator for the button and absent for cron; never a name, a person or a role, and not who got or lost a role, see `audit.md`); a run left as `running` by a crashed process is closed as `failed` / `abandoned` by the next run.

## 6. Scheduling

The Rollekatalog sync, the role catalogue refresh and the audit prune are not scheduled by the app, so call the route from a host or cluster cron. The only in-process timers are the Teams poller and the TTL sweep of the server-held Teams transcripts; they are unrelated to Rollekatalog and run in every instance (the poller serialised by an advisory lock; see `DEPLOY.md`; `TEAMS_POLLER_DISABLED` stops the poller on an instance):

```
*/15 * * * * curl -fsS -m 600 -X POST -H "X-Cron-Secret: $INTERNAL_CRON_SECRET" https://app.example.dk/api/internal/rollekatalog/sync -o /dev/null
```

It answers 404 while `INTERNAL_CRON_SECRET` is unset and 401 on a wrong secret. **409** `not_rollekatalog_mode` or `not_configured` (URL or a key missing or unusable) when the mode has no sync (`local`, or `claims` with the URL or ORG key blank) or the integration is unconfigured; nothing is written then. Otherwise `200` success, `409` already running, `502` aborted or upstream failure, `500` unexpected, with the body `{status, counts, errorCode}`. Choose an interval comfortably below `ROLE_STALE_MAX_SECONDS` and no shorter than a few minutes. **Give the cron caller a long client timeout** (the example uses `-m 600`): a sync on a big installation can run for minutes, and a caller that hangs up early only sees an error while the sync carries on.

**Reverse proxy timeouts.** The admin button "Synkroniser nu" waits for the sync to finish. nginx and most proxies cut a request after 60 s by default (`proxy_read_timeout`), so on a slow instance the button shows a 504 even though the sync **continues and completes** on the server. Look at the latest run (the "Seneste synkronisering" panel, `GET /api/admin/access/sync`) instead of pressing again, or raise `proxy_read_timeout` for that route. Monitor with `GET /api/admin/access/sync` (latest run), or the Brugere og roller page.

## 7. Switching modes

**local to rollekatalog.** Complete the checklist, including a first sync and a login of the administrator. From then on local role and org-unit writes answer 409, local assignments are ignored, and a user linked to a local row is moved to the matching Rollekatalog row at the next login.

**claims to rollekatalog.** Same checklist. The `source='claims'` directory row that claims logins left behind is released and the person is linked to the matching Rollekatalog row at the next login (claims role rows are ignored in this mode).

**rollekatalog to local** (also the way out of a lock-out): set `ACCESS_SOURCE=local` and restart. Local assignments apply again and `source='rollekatalog'` assignments are ignored. A user who was moved to a Rollekatalog row has no local link until an administrator links them again, and a linked Rollekatalog row keeps its `disabled` flag. `BOOTSTRAP_ADMIN_EMAILS` is one-shot: if it was already used, recover with `DELETE FROM system_flags WHERE key = 'bootstrap_admin_done';` (`README.md`).

**A typo is not local.** `ACCESS_SOURCE` must be `local`, `rollekatalog` or `claims` (or empty, meaning `local`). Any other value makes access control answer 503 "Adgangskontrol er midlertidigt utilgængelig" and the pages show the retry screen until it is fixed.

## 8. Environment variables

Every variable, its default and its meaning is in `.env.example` (section "Rollekatalog", the single place for it); they are read at call time (restart, no rebuild) and an invalid value falls back to the default (except `ACCESS_SOURCE`). Behaviours worth knowing that the template does not spell out:

- An unset or unusable `ROLLEKATALOG_URL` means "not configured"; credentials inside the URL are refused.
- `ROLLEKATALOG_TIMEOUT_MS` accepts 1000 to 300000; a larger value is rejected and the default (2 minutes) used, because the HTTP client ends a wait for response headers after 300 s anyway. Both calls are bulk downloads.
- `ROLLEKATALOG_MAX_RESPONSE_BYTES` (default 64 MiB, a guess): a larger response is `too_large`.
- `ROLLEKATALOG_ITSYSTEM_ID` accepts letters, digits, `_` and `-`; `ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT` is 0 to 100.
- `ROLLEKATALOG_GLOBAL_ROLES`: section 4. `ROLE_STALE_MAX_SECONDS`: section 5. `ROLLEKATALOG_ROLES_PATH` / `ROLLEKATALOG_ROLEGROUPS_PATH`: section 12 (a path under `/api/read/`, or `none`).
- `DIRECTORY_USERID_TRANSFORM=strip-upn-domain` needs `DIRECTORY_USERID_DOMAIN`, otherwise nothing matches.
- `INTERNAL_CRON_SECRET` is shared by all the `/api/internal/*` cron routes (`DEPLOY.md`).

Related: `ACCESS_SOURCE`, `REQUIRE_ROLE_TO_LOGIN`, `DIRECTORY_MATCH`, `DIRECTORY_USERID_CLAIM`, `MICROSOFT_TENANT_ID`.

## 9. Secrets and the URL

- The two API keys are secrets: keep them in `.env` or your secret store. They are never logged and never part of an error, an audit event or a route response.
- The URL must be `https://`, except for `localhost`, `127.0.0.1` and `::1`. On a trusted private network you can opt out with `ROLLEKATALOG_ALLOW_HTTP=true`. An insecure or malformed URL makes the integration "not configured" (`insecure_url`, `not_configured`).
- Redirects are **not followed** (the `ApiKey` header would be sent to the target); a 3xx is `invalid_response`. Point the URL at the final address.
- GET only, at most 2 retries with back-off on 5xx, 429 and network errors; never on a timeout (the Rollekatalog side is usually still working, and a retry would only queue more load behind it), and never on 401, 403 or 404.

## 10. Troubleshooting by error code

The codes appear in the sync responses, `sync_runs.error_code`, and the admin panel.

| Code | Meaning | Check |
|---|---|---|
| `not_configured` | URL or one of the two keys missing or malformed | `ROLLEKATALOG_URL`, both keys; restart after a change |
| `insecure_url` | `http://` to a non-local host | use https, or `ROLLEKATALOG_ALLOW_HTTP=true` on a trusted network |
| `unauthorized` | key refused (401) | the key, and that READ is used for assignments and ORG for organisation |
| `forbidden` | key valid, client role wrong (403) | READ key must be `READ_ACCESS`, ORG key `ORGANISATION` |
| `not_found` | 404 | `ROLLEKATALOG_ITSYSTEM_ID` (does the IT system exist?), `ROLLEKATALOG_DOMAIN`, the URL path |
| `timeout` | the whole response (headers and body) did not arrive within `ROLLEKATALOG_TIMEOUT_MS`; not retried | `organisation/v3` can be slow and large on a big installation: raise the timeout (up to 300000) and check Rollekatalog's load |
| `network` | connection failed (DNS, TLS, refused) | firewall, DNS, certificate chain |
| `server_error` | 5xx or 429 after the retries | Rollekatalog's own log and load |
| `invalid_response` | not JSON, did not match the whitelist schema, **more bad rows than the allowance** (section 5), a redirect or another unexpected status | version mismatch, a login page instead of the API (wrong URL), or many rows with ids that are not uuids in Rollekatalog |
| `too_large` | above `ROLLEKATALOG_MAX_RESPONSE_BYTES` | raise the cap if the size is legitimate |
| `empty_response` | zero users or zero org units (catalogue refresh: zero roles and zero groups) | Rollekatalog may be mid-import or the domain is wrong; nothing changed |
| `removal_threshold` | too many users or assignments would go (claims mode: too many people would end up in no unit) | verify in Rollekatalog, then "Gennemtving" |
| `already_running` | another sync runs | wait |
| `db_error` | the transaction failed and was rolled back | app log (content-free), database, migrations |
| `abandoned` | run left as `running` by a crashed process | informational |
| `unexpected` | anything else | app log |

Symptoms:
- **A user has no elevated role although Rollekatalog shows one.** In the last run's counts look at `assignmentsWithoutScope` (an `admin` assignment while `admin` is not in `ROLLEKATALOG_GLOBAL_ROLES`, or one with an unreadable constraint), `assignmentsIgnoredRole` (identifier is not one of our three) and `assignmentsSkippedUnknownUser` (the entry matches no user in the organisation answer: assignments are matched on `extUuid`, or on `userId` only when the entry has no `extUuid` and the userId is unique). Also check that the last successful sync is younger than `ROLE_STALE_MAX_SECONDS`.
- **A user is not linked.** For Microsoft logins first `MICROSOFT_TENANT_ID` (must be your one tenant id, a GUID; the log shows `microsoft_tenant_not_pinned` when it is not), then `DIRECTORY_MATCH`, the claim, `DIRECTORY_USERID_TRANSFORM` and, with `strip-upn-domain`, `DIRECTORY_USERID_DOMAIN` (section 3); the person must exist in the mirror (sync first).
- **Everybody lost access.** Look at the last sync run (failing for longer than `ROLE_STALE_MAX_SECONDS`?). Temporary way out: `ACCESS_SOURCE=local` (section 7).

## 11. Privacy

- `organisation/v3` returns, per user, a **CPR number and a NemLog-in uuid**, plus phone numbers and KLE lists. The response schemas are whitelists: these fields are stripped when the answer is parsed and never enter our types, the database, logs or audit events (a test scans the parsed result for `/cpr|nemlogin|phone|kle/i`). The raw response does pass through the app's memory over TLS; Rollekatalog offers no way to leave the fields out, so keep the connection inside your network if you can.
- Stored per user: Rollekatalog uuid, `extUuid`, `userId`, name, email, the disabled flag, unit memberships (no job titles) and role assignments. Per org unit: uuid, name and parent (no manager). No CPR, NemLog-in id, phone, KLE or title data.
- The sync records one `integration.sync_run` audit event per run (counts and a short code only, no role or person) and a `sync_runs` row with counts and short codes.

## Assumptions taken from the Rollekatalog source, release 2026r4, not verified against a live instance

- **`GET /api/organisation/v3`** needs client role `ORGANISATION` and is `synchronized`. It lists active, non-excluded org units and users that are not deleted and have at least one position; **disabled users are included** with `disabled: true`. The user DTO also holds `cpr`, `nemloginUuid`, `email`, `phone` and KLE lists; org units hold `manager` and `titleIdentifiers`. Our schemas keep only uuid, `extUuid`, `userId`, name, email, `disabled` and positions, and org-unit uuid, name and parent.
- **`GET /api/read/itsystem/roleAssignmentsWithContraints/{system}`** needs `READ_ACCESS`. Shape: `[{extUuid, userId, assignments: [{roleIdentifier, roleName, roleConstraintValues: [{constraintType, constraintValues: string[]}]}]}]`. `constraintType` is the constraint type's `entityId` URL, not its name or uuid. The org-unit constraints are `http://digital-identity.dk/constraints/orgunit/1` (internal) and `http://sts.kombit.dk/constraints/orgenhed/1` (KOMBIT); their values are org-unit uuids. KLE is `http://sts.kombit.dk/constraints/KLE/1`.
- The answer is **effective**: direct and role-group assignments, assignments on org units (inherited down unless `doNotInherit`), title-conditioned ones and negative exceptions, read from the materialised `current_assignment` table; deleted users and ended assignments are excluded, disabled users are not. It is filtered to one domain (default the primary one; the `domain` query parameter). The same `roleIdentifier` can repeat per user with different constraints.
- **Empty constraints are silently dropped:** a constraint whose resolved value is empty is left out, so such a role looks unconstrained. This is why "no scope" is never read as "everywhere".
- Authentication is the header `ApiKey: <key>` (not `Authorization`). A `READ_ACCESS` client carries only that authority and an `ORGANISATION` client only its own; `ADMINISTRATOR` carries all. A missing or invalid key is 401, a missing role 403 (Spring defaults, not observed).
- The OpenAPI document (`/v3/api-docs`) sits behind SAML login and is not readable with an ApiKey, so response shapes come from the DTO sources of the pinned release (the fixtures in `src/lib/rollekatalog/__fixtures__/`). Shape drift in a newer release is a maintenance risk.

## 12. The role catalogue (optional, any `ACCESS_SOURCE`)

Shared prompts (central templates, `templates.md`) can be made available to **roles and groups** instead of org units. The roles and groups a superuser can pick from are the **catalogue**, the table `external_roles` (`kind` `role` or `group`, `identifier`, `name`, `source`, `active`). It has two sources, merged in one table: the `catalogue` section of `AUTH_CONFIG_FILE` (`idp.md`; source `config`, works without Rollekatalog) and **Rollekatalog** (source `rollekatalog`, this section). Only a catalogue value is ever stored for a person at login and only one can be a target, so the catalogue is also the privacy filter on what the IdP claims.

**What is read.** Two more GET endpoints, both with the **READ key** (no `ORGANISATION` key needed):

| Endpoint | Becomes | Fields kept |
|---|---|---|
| `GET /api/read/userroles/itsystems` (default `ROLLEKATALOG_ROLES_PATH`) | `kind='role'`, jobfunktionsroller of every IT system | `identifier` (else the numeric `id`), `name` |
| `GET /api/read/rolegroups` (default `ROLLEKATALOG_ROLEGROUPS_PATH`) | `kind='group'`, rollebuketter | `id` (as the identifier), `name` |

**The whitelisting zod schemas keep nothing but kind, identifier and name** (`userRolesCatalogueSchema`, `roleGroupsCatalogueSchema` in `schemas.ts`): the DTOs also carry `itSystemName` and a description, which are dropped at parse time (a test proves it). Adding a field is a privacy decision. Bad rows are dropped and counted (same allowance as the sync), duplicates are dropped (first wins).

> **UNVERIFIED against a real instance.** The paths come from the OS2rollekatalog source (`ReadOnlyApi.java`: `/api/read/userroles`, `/api/read/userroles/itsystems`, `/api/read/rolegroups`; all need `READ_ACCESS`) and were read from the **current development branch**, not from a pinned release and not from a running installation. The mock server and the fixtures model them. Before relying on it: call both endpoints with a READ key and check the answer, and set `ROLLEKATALOG_ROLES_PATH` / `ROLLEKATALOG_ROLEGROUPS_PATH` if your version differs (only a path under `/api/read/` is accepted; `none` switches one list off). Two open questions that only the client can answer: (1) **do the claim values the IdP sends equal these identifiers?** Targeting only works where they match; a role's string `identifier` is used when the endpoint lists it, otherwise the numeric id, and `ROLLEKATALOG_ROLES_PATH=/api/read/userroles` lists ids only. (2) What counts as a "role" and what as a "group" (jobfunktionsrolle, systemrolle, rollebuket, IdP group): here user roles are `role` and role groups are `group`, provisionally; the `config` catalogue can say anything. Two roles of different IT systems can have the same name; the picker shows the identifier small next to the name. `itSystemName` is **not** kept, so adding it to the displayed name would be a conscious privacy and UX decision.

**Refresh.** A refresh fetches both lists first, then writes in one transaction under an advisory lock, like the sync: an entry that is new is added, a known one gets its name refreshed (and is reactivated if it had been withdrawn), and an entry that left Rollekatalog is **deactivated, never deleted**, so people's role rows (`user_external_roles`) and the templates' targets (`central_template_principal_targets`, `RESTRICT`) keep their reference; an inactive entry matches nobody and is not offered for picking. Only `source='rollekatalog'` rows are written, and a key that already exists as a `config` row is left out of the upsert and the deactivation (the config entry wins; the reverse order, a config entry added for a key Rollekatalog already owns, is up to the config sync, which only refreshes rows it owns). Guards (all fail closed, nothing is written): an empty answer (`empty_response`, cannot be forced), **an empty list of one kind while active Rollekatalog entries of that kind exist** (also `empty_response`, also not forceable: a configured endpoint that answers nothing is a broken endpoint, not "everything was withdrawn"; a kind whose path is `none` is not read and its entries are never touched), too many bad rows (`invalid_response`), more than `ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT` percent of the active entries would be deactivated (`removal_threshold`; up to 3 removals are always allowed, and the admin button can force after the manager confirms in a dialog), an overlapping run (`already_running`). Timeout and response size cap are the sync's (`ROLLEKATALOG_TIMEOUT_MS`, `ROLLEKATALOG_MAX_RESPONSE_BYTES`); failures are the same short codes (section 10) plus `db_error`; keys never appear in logs, errors or audit. A refresh leaves no `sync_runs` row but one `integration.sync_run` audit event (`kind: role_catalogue`, `trigger`, `status`, the short code and, on success, the counts `fetched`/`added`/`updated`/`deactivated`/`skipped`; no role or group identifier or name); `external_roles.synced_at` of the Rollekatalog rows is "last refreshed" (shown by `GET /api/admin/central-templates/roles`).

**Calling it.**
- Cron (independent of `ACCESS_SOURCE`): `curl -fsS -m 120 -X POST -H "X-Cron-Secret: $INTERNAL_CRON_SECRET" https://app.example.dk/api/internal/rollekatalog/roles`. 404 while `INTERNAL_CRON_SECRET` is unset, 401 on a wrong secret, 409 `not_configured` / `insecure_url` without a usable URL and READ key, 200 success, 409 already running, 502 aborted or upstream failure, 500 unexpected; body `{status, counts: {fetched, added, updated, deactivated, skipped}, errorCode}`. A daily run is plenty.
- Admin: the button "Opdatér rollekatalog" on Administration → Centrale skabeloner (`POST /api/admin/central-templates/roles/refresh`, `sync.run`, optional `{"force": true}`), shown only when the caller holds `sync.run` and a URL and READ key are configured. `sync.run` is admin-only, so in claims mode only an administrator (or the cron route above) can refresh. When the removal threshold aborts a run the screen asks "Gennemtving opdateringen?" and only a confirmed click sends `force`. A configured path that is not under `/api/read/` falls back to the default with a one-line warning in the log that names the variable, never its value.

The catalogue is **not** part of the role matrix and grants nothing by itself: a catalogue entry is a label that a prompt can be targeted at. Which capability a role gives is still `appRoleMap` in the auth config (`idp.md`).

## 13. Which mode do I need to share prompts by role?

Short answer: **role and group sharing needs `ACCESS_SOURCE=claims`; in the Rollekatalog sync mode a shared prompt is shared with org units.** Both are by design, and the app shows the same explanation in Danish where the choice is made (Administration, Centrale skabeloner).

| You run | A shared prompt can be made available to | Roles come from | Use it when |
|---|---|---|---|
| `ACCESS_SOURCE=claims` + IdP claims (recommended for role/group sharing) | roles and groups (administrators), and org units when the organisation-only sync is configured (section 14) | the login: the IdP sends role and group values with every login | the municipality can let its IdP carry the roles (the usual FKA / Entra / OS2faktor / Authentik setup) |
| `ACCESS_SOURCE=rollekatalog` (sync) | org units, with or without sub-units (and the whole organisation) | the sync of users, org units and role assignments | the municipality wants Rollekatalog's org tree to decide who gets a prompt and has no role claims in the login |
| `ACCESS_SOURCE=local` | org units kept in the app | the in-app administration | development and demos |

**Why the sync mode cannot share by role.** The sync mirrors who holds the app's three roles (`admin`, `bygger`, `bruger`) and where; it does not carry which Rollekatalog role or role group a person holds into a form a shared prompt can match. A person only has a role or group value for sharing when it arrives with their login (`user_external_roles`, written only in claims mode). So in the sync mode the role catalogue (section 12) can be refreshed and viewed, but adding a role or group as a target is refused (409 `principal_targets_need_claims`) and the picker says so. There is deliberately **no extra API call and no sync of role holders** for this.

**Recommended setup for sharing by role or group: IdP claims fed by OS2rollekatalog.** Roles stay administered in OS2rollekatalog; the municipality's identity provider sends them with the login; the app reads them from the claims.

1. In OS2rollekatalog, provision the roles and role groups to the identity provider the municipality logs in with, so the IdP can emit them as a claim (OIDC) or attribute (SAML). **UNVERIFIED:** how a given municipality's OS2rollekatalog writes roles to its IdP (a provisioning target, a directory group, a role attribute) and what the values look like depends on their setup; ask them for a decoded login token (OIDC) or the SAML response with one test person per role.
2. Describe the provider and the claim in `AUTH_CONFIG_FILE` (`idp.md`, with the recipe that fits: Entra, Authentik, FKA or OS2faktor) and map the claim values for the three app roles in `roles.appRoleMap` / `groupRoleMap`.
3. Put the role and group values that a shared prompt may be aimed at into the `catalogue` section of the file, or refresh them from Rollekatalog (section 12, optional; the identifiers must equal what the IdP sends, section 12 open question 1).
4. Set `ACCESS_SOURCE=claims`, restart, log in with one person per role and check Administration, Brugere og roller; create a test prompt aimed at a role and check that a holder sees it and a non-holder gets the identical 404.

What you give up by moving from the full sync to claims: the roles from Rollekatalog's sync (they come with the login instead). The organisation tree can stay: run the organisation-only sync of section 14.

## 14. Claims mode: the organisation only

With `ACCESS_SOURCE=claims`, the roles (`admin`, `bygger`, `bruger`) come from the login. Rollekatalog can still supply the **organisation**: the units and who sits in them, so that a `bygger` can make a template available to their own unit and the units below it (`templates.md`, Audience). Nothing about roles is fetched or written.

**What it needs.** `ROLLEKATALOG_URL` and `ROLLEKATALOG_ORG_API_KEY` (a client with the `ORGANISATION` role only, IP-restricted to the app server). The READ key is not needed (only for the optional role catalogue, section 12). Plus the login match of section 3, usually `DIRECTORY_MATCH=userid-claim`, `DIRECTORY_USERID_TRANSFORM=strip-upn-domain` and `DIRECTORY_USERID_DOMAIN=<the municipality's UPN domain>` for an Entra login whose `preferred_username` is `<AD username>@<domain>`. `organisationFromRollekatalog()` is the switch: while the URL **or** the ORG key is blank, the sync (409 `not_rollekatalog_mode`), the linking, the admin screens and the bygger's own-unit rule are all off, and claims mode works as without the feature (a bygger may then share with roles and groups). With both filled in the own-unit rule applies even if the URL is unusable: a typo stops the sync (409 `insecure_url` / `not_configured`), it does not lift the restriction, and logins are still linked to the people already synced.

**What it does** (`runSync({ kind: 'org_only' })`, the same cron route `POST /api/internal/rollekatalog/sync` and the same "Synkroniser nu" button; `syncKindFor()` in `rollekatalog/config.ts` picks the kind from the mode):

- Fetches only `GET /api/organisation/v3`; never the role assignments.
- Writes `directory_users`, `org_units` and `org_unit_members` in one transaction under the same advisory lock, with the same empty-response guard. The removal threshold counts the people who would go from sitting in some unit to sitting in none (they left, were disabled, or their positions name no known unit), out of everybody who sits in a unit now.
- **Never disables a user, never re-enables one and never ends a session.** In claims mode Entra decides who gets in. `directory_users.disabled` set by hand is the operator's block and survives both the sync and the login link. A person disabled in Rollekatalog is written as enabled the first time and loses their unit memberships; a person missing from Rollekatalog keeps their row and loses their memberships. Either way they keep their login and their roles and get no unit templates.
- Stamps `directory_users.synced_at` only on the people Rollekatalog lists as **active** in that answer. Login matching considers only rows with the latest stamp, so an entry that left or was re-created (new uuid, same userId) never makes a reused userId ambiguous.
- Writes no `role_assignments` and leaves the claims rows alone.

**The login.** At every OIDC, Entra or SAML login in claims mode, `matchDirectoryUser` links the person to their Rollekatalog row (section 3) **before** the claims step writes the login's roles. The claims step then writes those roles on the linked row, so units and roles belong to the same person. A `source='claims'` row left from logins before the first sync is released and the link moves to the Rollekatalog row (the old row stays, unlinked). The same happens to a link to a Rollekatalog row that is no longer listed, when the login matches a listed one. A disabled row is never released. A failed or ambiguous link is logged by code only and means no units; the login and the roles are unaffected.

**Switching it on in a running installation.** No migration. Everybody signed in keeps their session and roles; the units arrive at each person's next login (at most `ROLE_CLAIMS_MAX_SECONDS` later). From the restart a bygger can no longer add roles, groups or other people's units to a template, and until they have signed in again after the first sync they have no unit to add either. What is already shared stays shared. So: set the variables, restart, run the first sync at once, and ask the byggere to sign out and in.

**Switching it off.** Blank `ROLLEKATALOG_ORG_API_KEY` and restart. People stay linked to their Rollekatalog row and keep their roles; units, memberships and unit templates stay in the database as of the last sync (the audience keeps working on that snapshot) and a bygger may again pick any unit, role or group.

**What to check after the first sync.** Log in as a bygger and open Centrale skabeloner: the unit picker shows that person's own unit and the units below it. If it says "Du er ikke placeret i en enhed i Rollekatalog", either the login did not match (check the `[authz] directory link` warnings and the username transform) or the person has no position in Rollekatalog.
