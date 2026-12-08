# Opsætning af Outlook-knappen

Denne guide er til IT-administratoren i kommunen. Den viser, hvordan I slår
OS2taletiltekst til i Outlook, så medarbejderne kan bestille et Teams-møde med referat
direkte fra mødeindkaldelsen i stedet for at kopiere mødelinket over i OS2taletiltekst.

Opsætningen har to dele:

- **Del A. Knappen i Outlook.** Mødeformularen i Outlook får knappen **Teams-møde med
  referat**. Det kræver en ændring af app-registreringen i Entra, to indstillinger på
  serveren og en udrulning i Microsoft 365 admin center.
- **Del B. Invitationspostkassen.** En delt postkasse, fx
  `os2taletiltekst@kommune.dk`. Når den bliver inviteret til et Teams-møde, slår
  OS2taletiltekst mødet til. Knappen tilføjer postkassen som deltager, og medarbejderen
  sender invitationen som normalt.

Del B er valgfri, men vi anbefaler den. I Outlook på nettet og det nye Outlook laver
Outlook først Teams-linket, når invitationen bliver sendt. Uden del B skal
medarbejderen derfor sende invitationen, åbne mødet igen fra kalenderen og trykke på
knappen en gang til. I klassisk Outlook står linket i mødet med det samme. Dér slår
knappen mødet til direkte og tilføjer ikke postkassen, og mødet slås fra i
OS2taletiltekst.

Regn med en time til del A og en halv time til del B. Derudover går der op til 24
timer, før knappen vises i Outlook, og op til to timer, før postkassens rettighed
virker.

Alt er slået fra som standard. En installation, der ikke sætter indstillingerne i
denne guide, mærker ingen forskel.

## Før I går i gang

- **Teams-referater skal virke.** Følg først [Opsætning af
  Teams-referater](setup-microsoft-teams.md), herunder administrator-samtykket og
  `TEAMS_GRAPH_ENABLED=true`. Knappen og postkassen bruger den samme adgang til
  møderne.
- **`MICROSOFT_TENANT_ID` skal være jeres tenant-id**, et GUID, og ikke `common` eller
  `organizations`. Knappens login bliver kun godkendt fra den tenant.
- **`BETTER_AUTH_URL` skal være OS2taletiltekst' https-adresse uden sti**, fx
  `https://taletiltekst.kommune.dk`. Manifestet til Outlook bygges ud fra den.
- **Outlook skal kunne nå serveren.** Knappen indlæses fra OS2taletiltekst, så den
  virker kun dér, hvor serveren kan nås, fx på kommunens netværk eller over VPN.
- **Outlook-versioner.** Knappen virker i Outlook på nettet, i det nye Outlook og i
  klassisk Outlook fra build 2409. Ældre udgaver af klassisk Outlook og Office LTSC
  understøtter ikke det login, knappen bruger. Dér kan medarbejderne stadig indsætte
  mødelinket i OS2taletiltekst.
- **Conditional Access.** En regel med *Require approved client app* blokerer knappens
  login for de brugere, den gælder.

## Kort version

Del A:

1. **Entra admin center:** giv app-registreringen to redirect-URI'er af typen
   *Single-page application* og et API-scope `access_as_user`, og giv
   administrator-samtykke.
2. **Serveren:** sæt `OUTLOOK_ADDIN_ENABLED=true` og
   `OUTLOOK_ADDIN_ALLOWED_USERS=<pilotbrugerne>`, og genstart appen.
3. **Microsoft 365 admin center:** hent manifestet på
   `https://<adresse>/outlook-addin/manifest.xml`, upload det under **Integrated apps**,
   og tildel det til pilotbrugerne.
4. **Test** med en pilotbruger.

Del B:

5. **Exchange Online PowerShell:** opret den delte postkasse, og luk den ned.
6. **Exchange Online PowerShell:** giv appen læseadgang til netop den postkasses
   kalender.
7. **Serveren:** sæt `TEAMS_INVITE_MAILBOX=os2taletiltekst@kommune.dk`, og genstart
   appen.
8. **Test** med en invitation.

Når piloten er overstået, kan I åbne for flere brugere.

# Del A. Knappen i Outlook

## Trin 1. Ret app-registreringen

Foretages i **Entra admin center** ([entra.microsoft.com](https://entra.microsoft.com))
af en bruger med rollen *Global administrator* eller *Privileged role administrator*.

1. Åbn under **Identity / Applications / App registrations** den app-registrering, der
   bruges til Microsoft-login i OS2taletiltekst (den i `MICROSOFT_CLIENT_ID`). Alle
   ændringer kommer oven i det, der står i forvejen, så login på OS2taletiltekst virker
   som før.
2. Vælg **Authentication / Add a platform / Single-page application**, og tilføj to
   redirect-URI'er med jeres adresse uden `https://` og uden sti:

   ```
   brk-multihub://taletiltekst.kommune.dk
   brk-9199bf20-a13f-4107-85dc-02114787ef48://taletiltekst.kommune.dk
   ```

   Begge skal stå under *Single-page application* og ikke under *Web*. Den anden er
   Outlook på nettets egen. Hvis en af dem mangler, fejler login i nogle udgaver af
   Outlook med `AADSTS700046`.
3. Vælg **Expose an API**. Sæt *Application ID URI* til `api://<client-id>`, som er
   forslaget, når du trykker **Add**. Tilføj derefter et scope:

   | Felt | Værdi |
   |---|---|
   | Scope name | `access_as_user` |
   | Who can consent | Admins and users |
   | Admin consent display name | fx *Brug OS2taletiltekst fra Outlook* |
   | State | Enabled |

4. Vælg **API permissions / Add a permission / My APIs**, og vælg app-registreringen
   selv. Sæt flueben ved den delegerede tilladelse `access_as_user`, og tryk **Grant
   admin consent for \<organisation\>**.
5. Valgfrit: sæt `"requestedAccessTokenVersion": 2` under **Manifest**, og gem.
   OS2taletiltekst godtager også version 1.

Tilladelsen giver ikke appen adgang til mere end før. Knappen bruger den kun til at
bevise over for OS2taletiltekst, hvem brugeren er. Selve møderne slås til med den
adgang, brugeren gav ved login i OS2taletiltekst.

### Alternativ: knappens egen app-registrering

Brug denne vej, hvis den eksisterende app-registrering ikke må ændres. Når
tilføjelsesprogrammet bliver udrullet i trin 3, opretter Microsoft 365 admin center
typisk sin egen app-registrering med samme navn. Knappen kan logge ind med den i
stedet:

1. Udfør trin 2 og 3 først, og spring punkt 2-5 ovenfor over.
2. Find den nye app-registrering under **App registrations / All applications**.
3. Tilføj de samme to redirect-URI'er under **Authentication / Single-page
   application**. Hvis siden afviser dem, kan de skrives ind i fanen *Microsoft Graph
   App Manifest* under `"spa"` → `"redirectUris"`.
4. Sæt `OUTLOOK_ADDIN_CLIENT_ID=<dens Application (client) ID>` på serveren, og
   genstart appen.

Der skal ikke tilføjes tilladelser. Hvis brugerne ikke selv må give samtykke i jeres
tenant, skal en administrator give samtykke til login (`openid`, `profile`), første gang
Microsoft beder om det.

## Trin 2. Slå knappen til på serveren

Foretages af driften i OS2taletiltekst' `.env`:

```bash
OUTLOOK_ADDIN_ENABLED=true
OUTLOOK_ADDIN_ALLOWED_USERS=anne@kommune.dk,bo@kommune.dk
```

Genstart appen med `docker compose up -d app` og de overlay-filer, I plejer at bruge.
Knappen er bygget ind i imaget, så der skal ikke bygges et nyt.

`OUTLOOK_ADDIN_ALLOWED_USERS` er en kommasepareret liste over de e-mailadresser, der
må bruge knappen. Hvis den står tom, må alle. Start med en kort liste over pilotbrugere.
Listen gælder også invitationspostkassen i del B.

To variabler skal kun sættes i særlige tilfælde:

| Variabel | Hvornår |
|---|---|
| `OUTLOOK_ADDIN_CLIENT_ID` | Hvis knappen logger ind med sin egen app-registrering (alternativet i trin 1) |
| `OUTLOOK_ADDIN_ID` | Hvis to installationer af OS2taletiltekst deler samme tenant, fx en test og en drift. Giv alle undtagen én et nyt GUID, fx fra `uuidgen`. Ret den ikke på en installation, som brugerne allerede har. Et nyt id er et nyt tilføjelsesprogram, som skal uploades og tildeles igen |

Kontrollér derefter, at knappen er slået til:

1. Åbn `https://<adresse>/outlook-addin/manifest.xml` i en browser. Den skal hente
   filen `os2taletiltekst-outlook.xml`.
2. Hvis adressen svarer 404, står årsagen i appens log én gang efter hver opstart:

   ```
   [outlook] OUTLOOK_ADDIN_ENABLED=true, but the add-in stays off: <årsag>
   ```

   Find den med `docker compose logs app | grep '\[outlook\]'`. De typiske årsager er,
   at `TEAMS_GRAPH_ENABLED` ikke er `true`, eller at `MICROSOFT_TENANT_ID` ikke er et
   tenant-id.
3. Hvis adressen svarer 500, står der `[outlook] cannot build the manifest` i loggen.
   Så er `BETTER_AUTH_URL` ikke en https-adresse uden sti, eller `OUTLOOK_ADDIN_ID` er
   ikke et GUID.

## Trin 3. Udrul knappen i Outlook

Foretages i **Microsoft 365 admin center**
([admin.microsoft.com](https://admin.microsoft.com)) af en *Exchange administrator*
eller *Global administrator*.

1. Hent manifestet på `https://<adresse>/outlook-addin/manifest.xml`.
2. Gå til **Settings / Integrated apps**, og vælg **Upload custom apps**.
3. Vælg app-typen *Office Add-in*, og upload **filen**. Muligheden for at angive en URL
   kræver, at Microsofts cloud kan nå jeres server, og det kan den typisk ikke.
4. Tildel tilføjelsesprogrammet til pilotbrugerne, eller til en gruppe med dem, og
   gennemfør udrulningen.

Der kan gå op til 24 timer, før knappen vises i Outlook.

## Trin 4. Test med en pilotbruger

Pilotbrugeren gør følgende:

1. Logger ind på OS2taletiltekst med Microsoft. Det gemmer den adgang, som serveren
   slår møderne til med, og det skal kun ske én gang.
2. Opretter et nyt møde i Outlook og slår **Teams-møde** til.
3. Trykker på **Teams-møde med referat**. Første gang beder Microsoft om login i et
   pop op-vindue.
4. Uden invitationspostkassen svarer Outlook på nettet og det nye Outlook, at mødet
   endnu ikke har et Teams-link.
   Brugeren sender invitationen, åbner mødet igen fra kalenderen og trykker på knappen
   igen. Nu bliver mødet slået til.
5. Åbner OS2taletiltekst. Mødet står på forsiden og i Arkivet.

Hold et kort testmøde, og åbn det bagefter i OS2taletiltekst. Møder fra Outlook bliver
først hentet, når medarbejderen åbner dem i OS2taletiltekst. Indtil da ligger
optagelsen i arrangørens OneDrive. Et møde, der ikke er åbnet inden for 30 dage, bliver
aldrig hentet.

# Del B. Invitationspostkassen

Exchange lægger hver invitation, som postkassen modtager, i postkassens kalender.
OS2taletiltekst læser kalenderen hvert minut og finder Teams-linket og arrangøren.
Derefter slår den mødet til med den adgang, arrangøren gav ved sit eget login i
OS2taletiltekst. Mødet bliver slået fra igen, hvis arrangøren fjerner postkassen fra
mødet eller aflyser det.

Medarbejderne kan også skrive adressen ind som deltager selv. Så virker det fra
mobilen, fra kalenderen i Teams og fra Outlook uden knappen.

OS2taletiltekst slår kun mødet til, når:

- invitationen kommer fra arrangøren selv. En kopi, som en deltager har videresendt,
  bliver afvist, så ingen kan slå en andens møde til.
- arrangøren har logget ind på OS2taletiltekst med Microsoft, og e-mailadressen i
  OS2taletiltekst er den samme som arrangørens adresse i Outlook.
- arrangøren står i `OUTLOOK_ADDIN_ALLOWED_USERS`, hvis listen er sat.

Appen får læseadgang til denne ene kalender og intet andet. Den kan ikke sende mails
fra postkassen og kan ikke læse andre postkasser.

## Trin 5. Opret postkassen, og luk den ned

Foretages i Exchange Online PowerShell af en *Exchange administrator* eller *Global
administrator*:

```powershell
Install-Module ExchangeOnlineManagement   # kun første gang
Connect-ExchangeOnline
```

Erstat `os2taletiltekst@kommune.dk` med jeres adresse i alle kommandoer.

**Opret postkassen.** En delt postkasse kræver ingen licens.

```powershell
New-Mailbox -Shared -Name "OS2taletiltekst" -DisplayName "OS2taletiltekst" -Alias os2taletiltekst -PrimarySmtpAddress os2taletiltekst@kommune.dk
Set-Mailbox os2taletiltekst@kommune.dk -RequireSenderAuthenticationEnabled $true
Set-CalendarProcessing os2taletiltekst@kommune.dk -AutomateProcessing AutoUpdate
```

`RequireSenderAuthenticationEnabled` betyder, at kun afsendere i organisationen kan
skrive til postkassen. `AutoUpdate` lægger invitationerne i kalenderen. Det er
standard, men en postkasse, der er konverteret fra en almindelig, kan stå til `None`.

**Skjul kalenderen.** Ellers viser planlægningsassistenten postkassens optagede tider,
og de forstyrrer forslagene til mødetidspunkter.

```powershell
$cal = (Get-MailboxFolderStatistics os2taletiltekst@kommune.dk -FolderScope Calendar | Select-Object -First 1).FolderPath -replace '/','\'
Set-MailboxFolderPermission "os2taletiltekst@kommune.dk:$cal" -User Default -AccessRights None
```

**Giv ingen adgang til postkassen.** Den indeholder emne, tekst og deltagerliste for
alle møder, der bliver slået til på denne måde. Kontrollér, at ingen har *FullAccess*:

```powershell
Get-MailboxPermission os2taletiltekst@kommune.dk | Where-Object { $_.AccessRights -match 'FullAccess' -and -not $_.IsInherited -and $_.User -notlike 'NT AUTHORITY\SELF' }
```

Kommandoen må ikke vise noget. Hvis postkassen er oprettet i Exchange admin center med
medlemmer, har medlemmerne FullAccess. Fjern dem med:

```powershell
Remove-MailboxPermission os2taletiltekst@kommune.dk -User <bruger> -AccessRights FullAccess -InheritanceType All
```

**Slet indholdet efter 30 dage.**

```powershell
New-RetentionPolicyTag -Name "OS2taletiltekst 30 dage" -Type All -RetentionEnabled $true -AgeLimitForRetention 30 -RetentionAction PermanentlyDelete
New-RetentionPolicyTag -Name "OS2taletiltekst kalender 30 dage" -Type Calendar -RetentionEnabled $true -AgeLimitForRetention 30 -RetentionAction PermanentlyDelete
New-RetentionPolicy -Name "OS2taletiltekst" -RetentionPolicyTagLinks "OS2taletiltekst 30 dage","OS2taletiltekst kalender 30 dage"
Set-Mailbox os2taletiltekst@kommune.dk -RetentionPolicy "OS2taletiltekst"
```

Exchange regner et kalenderelements alder fra mødets slutning, og for en mødeserie fra
den sidste forekomst. En serie uden slutdato bliver ikke slettet. Exchange rydder op
cirka en gang om ugen, så et element kan ligge op til 37 dage.

> **Brug ikke en regel, der regner fra den dag, invitationen kom.** Den ville slette
> møder, der er booket mere end 30 dage frem. Når et fremtidigt møde forsvinder fra
> kalenderen, tolker OS2taletiltekst det som en aflysning og slår mødet fra.

## Trin 6. Giv appen læseadgang til kalenderen

Appen læser kalenderen med sin egen adgang (app-only) via Microsoft Graph. Adgangen
gives i Exchange og afgrænses til den ene postkasse (*RBAC for Applications*).

> **Giv aldrig `Calendars.Read` under API permissions i Entra.** En tilladelse dér
> gælder alle kalendere i tenanten og går uden om afgrænsningen.

Find først to id'er i Entra admin center:

- `<APP-ID>` er app-registreringens *Application (client) ID*, altså værdien i
  `MICROSOFT_CLIENT_ID`.
- `<OBJECT-ID>` er *Object ID* for samme app under **Enterprise applications**. Brug ikke
  det Object ID, der står under App registrations. Det er et andet.

Kør derefter i Exchange Online PowerShell:

```powershell
New-ServicePrincipal -AppId <APP-ID> -ObjectId <OBJECT-ID> -DisplayName "OS2taletiltekst"
New-ManagementScope -Name "OS2taletiltekst-kalender" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'os2taletiltekst@kommune.dk'"
New-ManagementRoleAssignment -Name "OS2taletiltekst-kalender-laes" -App <APP-ID> -Role "Application Calendars.Read" -CustomResourceScope "OS2taletiltekst-kalender"
```

Kontrollér afgrænsningen. `InScope` skal være `True` for postkassen og `False` for alle
andre:

```powershell
Test-ServicePrincipalAuthorization -Identity <APP-ID> -Resource os2taletiltekst@kommune.dk
Test-ServicePrincipalAuthorization -Identity <APP-ID> -Resource <en anden bruger>
```

Tildelingen kan være op til to timer om at virke.

## Trin 7. Slå postkassen til på serveren

Foretages af driften i `.env`:

```bash
TEAMS_INVITE_MAILBOX=os2taletiltekst@kommune.dk
```

Genstart appen. Manifestet er uændret, så tilføjelsesprogrammet skal ikke uploades igen.
Knappen tilføjer postkassen, næste gang den bliver brugt.

Kontrollér:

1. Loggen skal vise `[invite] started, reading the invite mailbox every 60000 ms`.
   Hvis den i stedet viser
   `[invite] TEAMS_INVITE_MAILBOX is set, but the invite mailbox stays off: <årsag>`,
   står årsagen sidst på linjen.
2. Kør kontrolscriptet fra OS2taletiltekst' mappe på serveren. Det viser, hvad appen kan
   se i kalenderen, og slår ikke noget til:

   ```bash
   docker compose exec -T app node --input-type=module - < scripts/invite-mailbox-check.mjs
   ```

   Hvis scriptet svarer `HTTP 403`, er tildelingen i trin 6 ikke aktiv endnu.
3. Bekræft, at afgrænsningen holder, ved at give scriptet en anden brugers adresse. Det
   forventede svar er 403:

   ```bash
   docker compose exec -T -e OTHER=<en anden bruger> app node --input-type=module - < scripts/invite-mailbox-check.mjs
   ```

## Trin 8. Test med en invitation

Brug Outlook på nettet eller det nye Outlook til testen. I klassisk Outlook tilføjer
knappen ikke postkassen. Tilføj `os2taletiltekst@kommune.dk` som deltager i hånden dér.

Pilotbrugeren gør følgende:

1. Opretter et møde i Outlook og slår **Teams-møde** til.
2. Trykker på **Teams-møde med referat**. I Outlook på nettet og det nye Outlook svarer
   Outlook *"OS2taletiltekst er tilføjet. Husk Teams-møde, og send."*, og
   OS2taletiltekst står som valgfri deltager.
3. Sender invitationen.

Inden for et par minutter skal loggen vise en linje som
`[invite] <bruger-id> armed <møde-id> (armed)`. Mødet står i OS2taletiltekst, næste gang
brugeren åbner appen. Find linjerne med `docker compose logs app | grep '\[invite\]'`.

Test også disse tilfælde:

| Brugeren gør | Loggen viser |
|---|---|
| Flytter mødet | `updated` |
| Fjerner OS2taletiltekst fra deltagerne og sender opdateringen | `switched off` |
| Aflyser mødet | `switched off` |
| En kollega videresender invitationen til postkassen | `refused … (forwarded)` |

# Når knappen er i drift

## Åbn for flere brugere

1. Tilføj brugerne i `OUTLOOK_ADDIN_ALLOWED_USERS`, eller tøm variablen for at åbne for
   alle. Genstart appen.
2. Åbn OS2taletiltekst under **Integrated apps**, og tildel tilføjelsesprogrammet til de
   samme brugere.
3. Send medarbejderne vejledningen nedenfor.

## Det skal medarbejderne vide

- Log ind på OS2taletiltekst med Microsoft én gang, før knappen bruges.
- Åbn mødet i OS2taletiltekst efter mødet. Referatet bliver først hentet dér, og det
  skal ske inden for 30 dage.

Med invitationspostkassen (del B):

- Nyt møde: slå **Teams-møde** til, tryk på **Teams-møde med referat**, og send.
- Uden knappen, fx på mobilen: tilføj `os2taletiltekst@kommune.dk` som deltager.
- Fjern OS2taletiltekst fra deltagerne for at slå mødet fra igen.
- Deltagerne kan se OS2taletiltekst på deltagerlisten. Det er meningen, for så ved de,
  at mødet bliver optaget.

Uden del B: slå **Teams-møde** til, send invitationen, åbn mødet igen fra kalenderen, og
tryk på **Teams-møde med referat**. Slå mødet fra i OS2taletiltekst.

Der er nogle begrænsninger, som er gode at kende:

- En mødeserie er ét Teams-møde. Hvis en forekomst slås til, optager Teams dem alle, men
  OS2taletiltekst henter kun dem, medarbejderen åbner.
- Hvis invitationen sendes få minutter før mødet, kan mødet være gået i gang, når det bliver
  slået til. Så skal optagelsen startes i Teams (**Start optagelse**).
- *Møde nu* i Teams har ingen invitation og kan ikke slås til med postkassen.
- Postkassen svarer aldrig på invitationen, så arrangøren ser ingen svar fra den.
- Postkassen giver ikke besked, når et møde ikke kan slås til. Knappen tjekker det meste
  på forhånd, men en adresse, der er skrevet ind i hånden, bliver ikke tjekket. Årsagen
  står i loggen (se fejlsøgning).

## Når der kommer en ny version af knappen

Ændringer i selve knappen følger med, når appen bliver opdateret. Ændringer i manifestet
kræver derimod, at det bliver uploadet igen, fordi Microsoft 365 admin center beholder
den fil, det fik.

Sammenlign versionen under **Integrated apps / OS2taletiltekst** med `<Version>` i det
manifest, serveren udleverer på `https://<adresse>/outlook-addin/manifest.xml`. Hvis
serverens version er højere, skal I hente filen og opdatere tilføjelsesprogrammet med
den under **Integrated apps**. Der kan gå op til 24 timer, før Outlook viser ændringen.
Indtil da virker den gamle version.

## Slå det fra igen

- **Invitationspostkassen:** fjern `TEAMS_INVITE_MAILBOX`, og genstart appen. Fjern
  derefter appens læseadgang med
  `Remove-ManagementRoleAssignment "OS2taletiltekst-kalender-laes"`. Knappen virker
  som før, men tilføjer ikke længere postkassen.
- **Knappen:** fjern OS2taletiltekst under **Integrated apps**, fjern
  `OUTLOOK_ADDIN_ENABLED`, og genstart appen.

Møder, der allerede er slået til, bliver ikke slået fra. Medarbejderne kan slå dem fra i
OS2taletiltekst.

# Fejlsøgning

## Det brugeren ser i Outlook

| Det brugeren ser | Årsag | Løsning |
|---|---|---|
| Ingen knap | Tilføjelsesprogrammet er ikke tildelt brugeren, eller der er ikke gået 24 timer | Kontrollér tildelingen under **Integrated apps**, og vent |
| To knapper, eller en menu under *OS2taletiltekst* | Outlook har en version før 1.2 | Upload det nye manifest (se "Når der kommer en ny version af knappen") |
| "OS2taletiltekst er ikke slået til for Outlook endnu." | Knappen er slået fra på serveren | Se trin 2 |
| "Outlook-tilføjelsesprogrammet er ikke slået til for dig endnu." | Brugeren står ikke i `OUTLOOK_ADDIN_ALLOWED_USERS` | Tilføj brugeren, og genstart appen |
| "Du skal logge ind på OS2taletiltekst med Microsoft én gang …" | Brugeren har aldrig logget ind med Microsoft | Log ind på OS2taletiltekst med Microsoft |
| "… Log ind med Microsoft igen." | Den gemte Microsoft-adgang er udløbet efter 90 dage uden brug eller tilbagekaldt, fx ved skift af adgangskode | Log ud af OS2taletiltekst, og log ind igen med Microsoft |
| "OS2taletiltekst kender dig under en anden e-mailadresse …" | E-mailen i OS2taletiltekst er ikke den adresse, brugeren har i Outlook. Postkassen finder arrangøren på e-mailadressen | Log ud og ind med Microsoft, så OS2taletiltekst henter adressen fra Entra igen. Hvis det ikke hjælper, kan brugeren sende invitationen og trykke på knappen på det sendte møde |
| En login-fejl ("Microsoft-login …") i klassisk Outlook før build 2409 eller i Office LTSC | Disse versioner understøtter ikke det login, knappen bruger | Brug Outlook på nettet eller det nye Outlook, eller indsæt mødelinket i OS2taletiltekst |
| "Mødet har endnu intet Teams-link." | Invitationen er ikke sendt, og invitationspostkassen er ikke slået til | Send invitationen, åbn mødet igen, og tryk på knappen. Eller sæt del B op |
| "Microsoft-login mislykkedes … Fejlkode: …" | Se login-fejlene nedenfor | |

## Login-fejl

Hele fejlen står i browserens konsol (F12) på linjen, der starter med
`[os2taletiltekst]`. Dens *Correlation ID* finder forsøget i Entras sign-in logs.
Linjer fra Outlook selv (`owa.*.js`, `[Violation] …`) har intet med knappen at gøre.

| Fejlkode | Årsag | Løsning i app-registreringen |
|---|---|---|
| `AADSTS700046` *"Reply Address must have scheme brk-…://"* | En af redirect-URI'erne mangler, eller den står under *Web* | Tilføj den URI, fejlen nævner, under *Single-page application* (trin 1, punkt 2) |
| `AADSTS50011` | Redirect-URI'en passer ikke til adressen | Kontrollér, at adressen i begge `brk-…://`-URI'er er præcis den, knappen indlæses fra |
| `AADSTS500011` *"resource principal … not found"* | *Application ID URI* er ikke `api://<client-id>` | Ret den under **Expose an API** |
| `AADSTS65001` | Der er ikke givet samtykke til `access_as_user` | **API permissions / Grant admin consent** |
| `AADSTS53003` | En Conditional Access-regel blokerer login | Lav en undtagelse for appen |

## Invitationspostkassen

Postkassen giver ikke arrangøren besked. Svaret står i loggen:

```bash
docker compose logs app | grep '\[invite\]'
```

| Loggen viser | Årsag | Løsning |
|---|---|---|
| `armed … (armed)` | Mødet er slået til | |
| `armed … (armed_late)` | Mødet blev slået til mindre end 15 minutter før start eller efter start | Start optagelsen i Teams (**Start optagelse**) |
| `armed … (not_organizer)` | Arrangøren i Outlook er ikke arrangør af Teams-mødet bag linket, fx fordi linket er sat ind fra et andet møde | Teams-mødets arrangør skal starte transskriptionen |
| `armed … (policy_blocked)` | Teams-politikken tillader ikke optagelse eller transskription | Se trin 2 i [Opsætning af Teams-referater](setup-microsoft-teams.md) |
| `refused … (no_teams_link)` | Invitationen blev sendt uden Teams-møde | Slå **Teams-møde** til, og send en opdatering |
| `refused … (unknown_organizer)` | Arrangørens adresse passer ikke til nogen bruger i OS2taletiltekst | Arrangøren logger ind på OS2taletiltekst med Microsoft. Se også fejlen om e-mailadresse ovenfor |
| `refused … (not_allowed)` | Arrangøren står ikke i `OUTLOOK_ADDIN_ALLOWED_USERS` | Tilføj arrangøren, og genstart appen |
| `refused … (reauth_required)` | Arrangørens Microsoft-adgang er udløbet eller tilbagekaldt | Arrangøren logger ud og ind med Microsoft |
| `refused … (forwarded)` | En deltager videresendte invitationen | Arrangøren trykker på knappen på det sendte møde |
| `refused … (graph_error)` | Microsoft Graph kunne ikke slå mødet op | Prøves igen automatisk |
| `listing the invite mailbox failed … (forbidden 403)` | Tildelingen i trin 6 mangler eller er ikke aktiv endnu | Vent op til to timer, og kør `Test-ServicePrincipalAuthorization` |

En afvist invitation bliver prøvet igen hver time og hver gang, mødet bliver ændret. En
videresendt invitation bliver ved med at blive afvist, også efter en opdatering fra
arrangøren.

# Hvor ligger data?

- **Postkassen** indeholder emne, tekst og deltagerliste for hver invitation, indtil
  opbevaringsreglen i trin 5 sletter dem. Ingen har adgang til den, og appen kan kun
  læse kalenderen.
- **OS2taletiltekst' database** gemmer for hver invitation kun id'er, tidspunkter,
  Teams-linket, arrangørens bruger-id og en status. Tekst og deltagere bliver ikke
  gemt. Rækken slettes cirka et døgn efter mødet. En invitation, der er afvist som
  videresendt, gemmes dog uden tidsgrænse (kun id'er og tidspunkter), så afvisningen
  også gælder seriens senere forekomster. Selve mødet gemmes hos arrangøren
  med emne og tidspunkt, ligesom når et mødelink indsættes i OS2taletiltekst.
- **Loggen** indeholder bruger-id, et forkortet møde-id og en årsag. Navne, emner og
  e-mailadresser bliver ikke logget.
- **Optagelse og transskription** følger de samme regler som andre Teams-møder, se
  "Hvor ligger data?" i [Opsætning af Teams-referater](setup-microsoft-teams.md). Et
  møde fra Outlook bliver dog først hentet, når medarbejderen åbner det i
  OS2taletiltekst. Hvis det ikke er åbnet inden for 30 dage, henter OS2taletiltekst det
  aldrig, og optagelsen bliver liggende i arrangørens OneDrive efter kommunens egne
  regler.
