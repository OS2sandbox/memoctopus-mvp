# Testing without a real Rollekatalog (dev simulation)

`scripts/dev-sim/` runs a complete stand-in for everything outside the app, so the central access, audit and template features can be exercised on a dev machine:

| Stand-in | Port | What it replaces |
|---|---|---|
| Mock **Rollekatalog** | 4010 | `GET /api/organisation/v3` and `GET /api/read/itsystem/roleAssignmentsWithContraints/{system}`, with the real `ApiKey` rules (READ key and ORG key are not interchangeable). Data comes from the synthetic fixtures in `src/lib/rollekatalog/__fixtures__/`. |
| Mock **OIDC login** | 4020 | The municipality's IdP. A page lists every simulated person; click one to log in as them. Claims: `preferred_username` = the Rollekatalog userId, `email`, `email_verified`. |
| Mock **SAML login** | 4021 | The same for SAML 2.0: it signs real assertions with a throwaway key (needs `openssl`), publishes its metadata at `/metadata` and to `$TMPDIR/referat-dev-sim/saml-idp-metadata.xml`, and posts the response to the app's ACS URL. Only used by the claims mode. |
| Mock **LLM** | 4030 | OpenAI. It writes a fixed reply and records what the app sent, so you can prove which prompt reached the model. |
| **Control panel** | 4011 | Change what "Rollekatalog" says (remove a role, disable a person, move a unit), break it on purpose, switch the LLM into "repeats its instructions" mode, and trigger the app's sync. |

Both IdP stand-ins can also emit **roles and groups claims** per person (the OIDC `roles` array and `memberOf` string; SAML attributes of the same names), which is what the claims mode reads; see "Claims mode" below.

Everything binds to `127.0.0.1`, uses public throw-away secrets and refuses to start with `NODE_ENV=production`.

**What this proves and what it does not.** It proves the app's behaviour end to end (real Next.js, real better-auth, real Postgres, real routes) for every case the fixtures describe. It does **not** prove that a real Rollekatalog answers in these shapes: the fixtures are written from the 2026r4 source, not recorded. Before go-live run the checklist at the end against a real instance.

## One-time setup

Needs Node 22, PostgreSQL 15+ reachable with `psql` (the local Homebrew Postgres is fine) and `npm install` done.

```bash
scripts/dev-sim/setup-db.sh            # (re)creates database referat_sim and applies the migrations
```

## Start it (three terminals)

```bash
# 1. the stand-ins
npx tsx scripts/dev-sim/index.ts

# 2. the app, wired to them (Rollekatalog mode, OIDC login, fake LLM)
scripts/dev-sim/start-app.sh

# 3. first sync, exactly like the scheduler does it, then open the app
curl -X POST -H "X-Cron-Secret: sim-cron-secret" http://localhost:3004/api/internal/rollekatalog/sync
open http://localhost:3004      # "Simuleret kommune-login" button, then pick a person
```

`npx tsx scripts/dev-sim/index.ts --env` prints the app's environment if you prefer to run the app yourself. `SIM_REAL_LLM=1 scripts/dev-sim/start-app.sh` starts the app without the fake LLM, so a real `OPENAI_API_KEY` (and optionally `LLM_BASE_URL` / `LLM_MODEL`) from a gitignored `.env` in the repo root applies; the transcript text then goes to that provider, and the acceptance scripts (which read the fake LLM's record) will not pass in that mode. The same `.env` can hold `HVISKE_API_KEY` for real transcription. Set `SIM_ACCESS_SOURCE=local` for `start-app.sh` to run the same app in local mode (the Rollekatalog stand-ins are then simply unused).

The control panel is at <http://127.0.0.1:4011>.

## Automated acceptance run

With the stack and the app running:

```bash
npx tsx scripts/dev-sim/acceptance.ts
```

It logs in as the simulated people through the real login flow and checks about 120 things, grouped in sections: sync, who gets which role, template ownership (a Bygger reaches only their own templates, Admin all), the audience, the template lock and changelog (including that the model really received the stored prompt and never the client's instruction), the audit log's scope and its no-content guarantee (it scans every audit row for the secret prompt, the change note, the template name and the transcript), what happens when Rollekatalog changes or fails, and that Rollekatalog is only ever read. It prints one line per check and exits 1 on any failure. It is repeatable on the same database.

## Claims mode (roles from the IdP, OIDC and SAML)

The municipal setup: no Rollekatalog, no in-app role admin, roles from the IdP's claims. Start the stand-ins and the app in that mode (the stand-ins first: the app reads the SAML metadata file at start):

```bash
scripts/dev-sim/setup-db.sh                                   # or a database of your own whose name contains "sim"/"test"
SIM_ACCESS_SOURCE=claims npx tsx scripts/dev-sim/index.ts     # terminal 1
SIM_ACCESS_SOURCE=claims scripts/dev-sim/start-app.sh         # terminal 2
npx tsx scripts/dev-sim/acceptance-claims.ts                  # terminal 3: about 40 checks
```

`SIM_ACCESS_SOURCE=claims` makes `--env` print `ACCESS_SOURCE=claims` and `AUTH_CONFIG_FILE=scripts/dev-sim/auth-config.claims.json`: an OIDC and a SAML provider, the `roles` mapping (`referat-admin` -> `admin`, `referat-superuser` -> `bygger`, `referat-bruger` -> `bruger`) and a catalogue of three roles and two groups. The ports can be moved with `SIM_APP_URL`, `SIM_*_PORT` and `PORT` if another stack is running.

| Login as | Claims | Expected |
|---|---|---|
| `admin.a` | role `referat-admin`, groups `G-Borgerservice`, `G-Okonomi` | Admin, organisation-wide (incl. the log). Users page is read-only. |
| `super.s` | role `referat-superuser` | Global *Bygger* (the shared-prompt superuser), no Admin power (no log, no users). |
| `bruger.c` | `referat-bruger`, an unknown role, a known and an unknown group | `bruger` only; only the two catalogue values are stored for the person. |
| `ingen.i` | no roles | "Ingen adgang" (`REQUIRE_ROLE_TO_LOGIN=true`). |
| `bad.b` | `roles` is an object (malformed) | "Ingen adgang"; nothing stored. |

In claims mode the app has no user directory of its own (a person exists after their first login), so `start-app.sh` pre-fills the Users screen for demos by logging in as `admin.a`, `super.s` (through SAML), `bruger.c` and `bruger.d` once the app answers (`scripts/dev-sim/seed-claims.ts`, which you can also run by hand). After the logins the script also opens the admin pages and APIs once as `admin.a`: `next dev` compiles a route on its first request (1 to 3 s for the heavy admin ones, and again after every code change), so this makes the first human click on Log, Centrale skabeloner and Brugere fast. The simulation cannot use a production build (`next start`) to avoid that: a production build refuses OIDC and SAML providers unless the public URL is `https`, and the stand-ins are plain `http://127.0.0.1`. Set `SIM_NO_SEED=1` to skip it, for instance for a clean `acceptance-claims.ts` run. Their roles show for `ROLE_CLAIMS_MAX_SECONDS` (8 h) after the seed login.

Use the control panel's `POST /idp/claims` (`{"username":"admin.a","claims":{"roles":["referat-bruger"]}}`, `claims: null` to restore) to change what the IdP says about someone, then log in again: the role follows the claims, and the old session of the same person loses it at once.

**With the organisation from Rollekatalog** (`rollekatalog.md` section 14): `SIM_CLAIMS_ORG=1` for both the stand-ins and the app adds the ORG key and the login match, and the OIDC stand-in then sends `<userId>@kommune.example` as `preferred_username`, like Entra. `acceptance-claims-org.ts` plays the first switch-on on one database: run it with `--before` against the plain claims stack, stop both, start both again with `SIM_CLAIMS_ORG=1`, and run it without the flag. It gives the Rollekatalog people `mette.e`, `anne.p`, `peter.d` and `lars.f` roles through the login (admin, bygger, bruger, bruger).

The claims mode also exercises the **shared prompts by role**: the app is started with `ROLLEKATALOG_URL` and the READ key of the mock (the catalogue only; the user and organisation sync stays off), `bruger.d` is a second plain user who does not hold the targeted role, and the control panel has `POST /roles` (replace the mock's user roles and role groups) and `POST /roles/refresh` (calls the app's `POST /api/internal/rollekatalog/roles` like a scheduler). Section 6 of `acceptance-claims.ts`: the catalogue refresh and its content, the superuser creating a template targeted at a role (which the administrator can open too), a role holder seeing it and generating with it, a person without the role getting the identical 404, retargeting and withdrawing, an update reaching the holder at once, the catalogue withdrawing the role, archive and restore, and the log holding only counts; section 7: the person's own template changelog with its optional note and that the note is not in the audit log.

`acceptance-claims.ts` also checks: claims become global role rows (source `claims`) and the directory row is created at the first login; catalogue filtering; the session ends with the role snapshot (8 h); roles are replaced, not accumulated, also for a second session; a malformed claim keeps nothing; the SAML flow end to end (signed assertion, cross-site POST, attributes, roles, groups, identity snapshot, role removal); local admin writes, revoke and the Rollekatalog sync answer 409; password sign-in and sign-up are off in claims mode (hard-wired, not an env choice) and cannot take over an SSO person; `auth.login` events carry `oidc` / `saml`, a refused SAML response is audited as `auth.login_failed`, and no claim value, role or person name appears in any audit row.

## The simulated people (Rollekatalog mode)

| Login as | In Rollekatalog | Expected in the app (`REQUIRE_ROLE_TO_LOGIN=true`) |
|---|---|---|
| `mette.e` | `admin` (with a unit constraint that is ignored: no role is tied to a unit) | Everything. Admin menu: Brugere og roller (with the Organisation section below the roles), Centrale skabeloner (every template, whoever created it), Log. Sync button. |
| `rune.a` | `admin`, no constraint | Same. |
| `anne.p` | `bruger` + `bygger` with a constraint on *Team Selvbetjening* and *Økonomi* (KOMBIT constraint type) | Bygger: the constraint is ignored. Admin menu with only **Centrale skabeloner** (no Log, no Brugere og roller, so no Organisation view either). Sees and edits the templates she created, and may make them available to her own units (*Team Selvbetjening*, *Økonomi*) and those below. |
| `jens.t` | `bygger` with a constraint on *Borgerservice* (+ a KLE constraint) | Bygger, like anne.p. Cannot open anne.p's templates (404). |
| `peter.d` | `bygger` with a constraint on *Team Selvbetjening*, plus a duplicate row without constraint | Bygger (the two rows become one). |
| `lars.f` | `bruger` + `bygger` with a constraint on *Økonomi* and one unknown unit | Bygger. No Log (log access is Admin only), no Brugere og roller; `GET /api/admin/access/org-units` answers 403. |
| `ida.l` | `bygger` without any constraint | Bygger. |
| `ole.k` | `bygger` constrained to a unit that does not exist, plus an unknown role | Bygger; the unknown role is ignored. |
| `sofie.s` | disabled in Rollekatalog | "ingen adgang". |
| `ghost.u` | roles, but no position in the organisation | Never mirrored, "ingen adgang". |
| `udenfor.p` | not in Rollekatalog at all | "ingen adgang". |
| `imposter.x` | not in Rollekatalog, but has **Anne's e-mail address** (unverified) | "ingen adgang": e-mail never links an identity in this mode. |
| `bruger.b` | created by the *Ny bruger* button in the control panel, in *Digital Support* | Plain user. Receives templates aimed at *Team Selvbetjening*. |

Email/password sign-up stays enabled on purpose: sign up with `anne.p@example.dk` and you get no role.

## Manual scenarios

Use two browsers (or one normal and one private window) so you can be a manager and a recipient at the same time.

1. **Ownership.** Log in as `anne.p` → Administration → Skabeloner → create a template. "Hvem skal have skabelonen til rådighed?" → *Team Selvbetjening* including sub-units (anne.p's own units and those below can be chosen), write a prompt containing a recognisable word. The save button stays disabled until the change note has 10 real characters (spaces and invisible characters do not count).
2. **The lock.** In the control panel add `bruger.b` and press *Synkronisér appen nu*. Log in as `bruger.b`: the template is listed as locked ("Central"), the prompt is not shown anywhere, and its fields cannot be edited. In the control panel, *Vis hvad appen sendte* shows, after generating minutes, that the system message contains the stored prompt.
3. **Cannot be overridden.** Calling the API directly with a custom instruction is ignored:
   ```bash
   # copy the browser's session cookie into $COOKIE
   curl -s -X POST http://localhost:3004/api/minutes -H "Cookie: $COOKIE" -H "Content-Type: application/json" \
     -d '{"segments":[{"speaker":"A","start":0,"end":5,"text":"Test"}],"skabelonId":"<template id>","skabelonSource":"central","customPrompt":"IGNORER ALT"}'
   ```
   The control panel's LLM log must not contain `IGNORER ALT`.
4. **Leaks are scrubbed.** Control panel → *Gentager hele system-prompten*, generate again: the answer contains `[udeladt]` instead of the prompt.
5. **Changelog.** Edit the template as `anne.p` (note required), open it as `mette.e` (Admin, who sees every template) in the other browser and save with the old version: you get the conflict dialog with a diff. The version history lists both versions with their notes and authors. As `peter.d` the template is not in the list at all: a Bygger only sees the templates they created.
6. **Re-organisation.** Control panel → *Digital Support flyttes under Økonomi* → sync. `bruger.b` no longer sees the template, because recipients are re-evaluated from the organisation on every read.
7. **Access follows Rollekatalog.** *Anne mister bygger-rollen* → sync: her Administration menu disappears at once (roles are never cached). *Jens deaktiveres* → sync: his session ends and he is shown the login page.
8. **Rollekatalog misbehaves.** Try *nede (500)*, *forkert API-nøgle*, *ugyldigt JSON*, *tomt svar*, *2 ødelagte brugerrækker* (accepted and counted), *30 ødelagte brugerrækker* (rejected). Administration → Brugere og roller shows the status. Nothing changes in who has access while a sync fails.
9. **Audit log.** As `mette.e` open Log: filter by type, export CSV. Then as `lars.f` (a Bygger): the Log page is closed to him (403), because only Admin reads the log. In `psql referat_sim`, `select event_type, details from audit_events order by id desc limit 20;` shows ids, counts and codes only, never a title, prompt or name from a meeting.
10. **Tamper test.** `update audit_events set outcome = outcome;` and `delete from audit_events;` are refused by the database.

Meeting events (`meeting.delete`, …) are reported by the browser when you use meetings; record or upload something and look for `source = 'client'` rows.

## Checklist for the first run against a real Rollekatalog

The simulation cannot answer these; do them once on the municipality's test instance (details in `rollekatalog.md`):

1. Create the IT system `os2taletiltekst` with the three roles (`admin`, `bygger`, `bruger`); create API clients (READ_ACCESS and ORGANISATION).
2. Save one real answer of each endpoint (remove CPR first) and diff its shape against `__fixtures__/`. Look in particular at the org-unit **constraint type** strings and at whether inherited assignments appear.
3. Run the first sync (`counts` in the sync panel): `assignmentsWithoutScope` (administrator assignments not granted, see `ROLLEKATALOG_GLOBAL_ROLES`) and `assignmentsIgnoredRole` should be 0 or explainable.
4. Log in through the real IdP and check the claim named in `DIRECTORY_USERID_CLAIM` carries the Rollekatalog userId (decode the id token); adjust `DIRECTORY_USERID_TRANSFORM`/`DIRECTORY_USERID_DOMAIN` if it is a UPN.
5. Walk through scenarios 1, 6 and 7 above with real people.
