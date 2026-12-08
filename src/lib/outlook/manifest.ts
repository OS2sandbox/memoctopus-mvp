/**
 * The Outlook add-in's manifest (add-in-only XML; the unified manifest is not
 * supported on Outlook for Mac or with on-prem mailboxes). An admin uploads it in
 * the Microsoft 365 admin center (Integrated Apps) and assigns it to users.
 *
 * Built from the server's own public URL, so every deployment hands out a
 * manifest that points at itself. The admin center keeps the file it was given,
 * so a change here reaches users only when the admin uploads the new file: bump
 * ADDIN_VERSION whenever the output changes (manifest.test.ts pins the output's
 * hash to the version, so a change without a bump fails the tests).
 *
 * 1.1: the add-in declares itself an online-meeting provider, which gives it one
 * function command, "Teams-møde med referat" (outlook-addin/src/provider.ts). The
 * command arms the Teams meeting Outlook's own toggle made, or, before send, adds
 * the invite address as a participant; it never creates a meeting, and on the web
 * it does not replace Outlook's toggle (docs/outlook-addin.md). Adding a
 * participant writes to the item, hence ReadWriteItem (1.0 was ReadItem).
 *
 * 1.2: current clients get that command alone. Next to the pane button, Outlook
 * showed the two as a menu under the add-in's name. Switching off is still
 * covered (removing the participant, or the dashboard); the pane's recording,
 * series and NAA notices are not (docs/outlook-addin.md). Clients without
 * VersionOverridesV1_1 keep the pane button, the only command they have. To roll
 * back, upload a 1.1 manifest again: buildManifest() as of commit e595ba65.
 * shortcut: VersionOverridesV1_1 still carries the pane button's strings and
 * URL (resources()), unused there since 1.2; drop them with the next
 * ADDIN_VERSION bump, which needs a re-upload anyway.
 */

/** The add-in's id unless OUTLOOK_ADDIN_ID says otherwise: the one it first shipped with. */
export const DEFAULT_ADDIN_ID = '3b8720fe-bdc3-4a89-ab8b-f35412c768bd';
export const ADDIN_VERSION = '1.2.0.0';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Outlook and the admin center key the add-in on its id, so two deployments in
 * one tenant (staging and production) need different ones: OUTLOOK_ADDIN_ID.
 * Fixed for the life of a deployment, since a new id is a new add-in that the
 * admin uploads and assigns again. A value that is not a GUID throws rather
 * than fall back to the default, which would collide with the other deployment.
 * Read per call, like the auth config: a restart is enough.
 */
export function addinId(): string {
  const raw = process.env.OUTLOOK_ADDIN_ID?.trim();
  if (!raw) return DEFAULT_ADDIN_ID;
  if (!GUID_RE.test(raw)) throw new Error(`OUTLOOK_ADDIN_ID must be a GUID, got "${raw}"`);
  return raw.toLowerCase();
}

/** The URL path the add-in's pages are served under (public/outlook-addin/). */
export const ADDIN_PATH = '/outlook-addin';

const LABEL = 'OS2taletiltekst';

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** The pane button on the organizer's meeting form. */
const PANE_BUTTON = `<Control xsi:type="Button" id="os2taletiltekst.armButton">
  <Label resid="ArmButton.Label"/>
  <Supertip>
    <Title resid="ArmButton.Label"/>
    <Description resid="ArmButton.Tooltip"/>
  </Supertip>
  <Icon>
    <bt:Image size="16" resid="Icon.16x16"/>
    <bt:Image size="32" resid="Icon.32x32"/>
    <bt:Image size="80" resid="Icon.80x80"/>
  </Icon>
  <Action xsi:type="ShowTaskpane">
    <SourceLocation resid="Taskpane.Url"/>
  </Action>
</Control>`;

/** The meeting-provider command: the one function command a provider may have. */
const PROVIDER_BUTTON = `<Control xsi:type="Button" id="os2taletiltekst.insertMeetingButton">
  <Label resid="Provider.Label"/>
  <Supertip>
    <Title resid="Provider.Label"/>
    <Description resid="Provider.Tooltip"/>
  </Supertip>
  <Icon>
    <bt:Image size="16" resid="Icon.16x16"/>
    <bt:Image size="32" resid="Icon.32x32"/>
    <bt:Image size="80" resid="Icon.80x80"/>
  </Icon>
  <Action xsi:type="ExecuteFunction">
    <FunctionName>insertOs2Meeting</FunctionName>
  </Action>
</Control>`;

function indent(block: string, by: string): string {
  return block.replace(/\n/g, `\n${by}`);
}

/** The Resources block. `provider` adds the function file and the provider strings. */
function resources(page: (name: string) => string, provider: boolean): string {
  return `<Resources>
  <bt:Images>
    <bt:Image id="Icon.16x16" DefaultValue="${page('assets/icon-16.png')}"/>
    <bt:Image id="Icon.32x32" DefaultValue="${page('assets/icon-32.png')}"/>
    <bt:Image id="Icon.80x80" DefaultValue="${page('assets/icon-80.png')}"/>
  </bt:Images>
  <bt:Urls>
    <bt:Url id="Taskpane.Url" DefaultValue="${page('taskpane.html')}"/>${provider ? `
    <bt:Url id="Commands.Url" DefaultValue="${page('commands.html')}"/>` : ''}
  </bt:Urls>
  <bt:ShortStrings>
    <bt:String id="Group.Label" DefaultValue="${LABEL}"/>
    <bt:String id="ArmButton.Label" DefaultValue="${LABEL}"/>${provider ? `
    <bt:String id="Provider.Name" DefaultValue="${LABEL}"/>
    <bt:String id="Provider.Label" DefaultValue="Teams-møde med referat"/>` : ''}
  </bt:ShortStrings>
  <bt:LongStrings>
    <bt:String id="ArmButton.Tooltip" DefaultValue="Slå OS2taletiltekst til for mødet, så der kommer et referat ud af det."/>${provider ? `
    <bt:String id="Provider.Tooltip" DefaultValue="Slår optagelse og transskription til for Teams-mødet, så OS2taletiltekst kan lave et referat."/>` : ''}
  </bt:LongStrings>
</Resources>`;
}

/**
 * `origin` must be the https origin the add-in is served from, e.g.
 * https://taletiltekst.example.dk. Throws on anything else: Outlook loads
 * add-ins over https only, and a path or query would end up in every URL.
 */
export function buildManifest(origin: string, id: string = addinId()): string {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`The add-in needs a bare https origin, got ${origin}`);
  }
  const base = xmlEscape(url.origin);
  const page = (name: string) => `${base}${ADDIN_PATH}/${name}`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!--
  OS2taletiltekst for Outlook. Generated by ${base}${ADDIN_PATH}/manifest.xml.
  Permissions: ReadWriteItem, the lowest level that covers it: reading the
  meeting's text, adding OS2taletiltekst as a participant (the "Teams-møde med
  referat" button), and its own per-meeting note (custom properties). Sign-in is
  nested app authentication, which needs no manifest permission.
-->
<OfficeApp
  xmlns="http://schemas.microsoft.com/office/appforoffice/1.1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xmlns:bt="http://schemas.microsoft.com/office/officeappbasictypes/1.0"
  xmlns:mailappor="http://schemas.microsoft.com/office/mailappversionoverrides/1.0"
  xsi:type="MailApp">
  <Id>${xmlEscape(id)}</Id>
  <Version>${ADDIN_VERSION}</Version>
  <ProviderName>OS2taletiltekst</ProviderName>
  <DefaultLocale>da-DK</DefaultLocale>
  <DisplayName DefaultValue="${LABEL}"/>
  <Description DefaultValue="Slår OS2taletiltekst til for et Teams-møde, så der kommer et referat ud af mødet."/>
  <IconUrl DefaultValue="${page('assets/icon-64.png')}"/>
  <HighResolutionIconUrl DefaultValue="${page('assets/icon-128.png')}"/>
  <SupportUrl DefaultValue="${base}/"/>
  <AppDomains>
    <AppDomain>${base}</AppDomain>
  </AppDomains>
  <Hosts>
    <Host Name="Mailbox"/>
  </Hosts>
  <Requirements>
    <Sets>
      <Set Name="Mailbox" MinVersion="1.3"/>
    </Sets>
  </Requirements>
  <FormSettings>
    <Form xsi:type="ItemEdit">
      <DesktopSettings>
        <SourceLocation DefaultValue="${page('taskpane.html')}"/>
      </DesktopSettings>
    </Form>
  </FormSettings>
  <Permissions>ReadWriteItem</Permissions>
  <Rule xsi:type="RuleCollection" Mode="Or">
    <Rule xsi:type="ItemIs" ItemType="Appointment" FormType="Edit"/>
  </Rule>
  <DisableEntityHighlighting>false</DisableEntityHighlighting>

  <!-- Older clients: the pane button only. -->
  <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides" xsi:type="VersionOverridesV1_0">
    <Requirements>
      <bt:Sets DefaultMinVersion="1.3">
        <bt:Set Name="Mailbox"/>
      </bt:Sets>
    </Requirements>
    <Hosts>
      <Host xsi:type="MailHost">
        <DesktopFormFactor>
          <ExtensionPoint xsi:type="AppointmentOrganizerCommandSurface">
            <OfficeTab id="TabDefault">
              <Group id="os2taletiltekst.group">
                <Label resid="Group.Label"/>
                ${indent(PANE_BUTTON, '                ')}
              </Group>
            </OfficeTab>
          </ExtensionPoint>
        </DesktopFormFactor>
      </Host>
    </Hosts>
    ${indent(resources(page, false), '    ')}

    <!-- Current clients: the one-click command alone, so Outlook shows one
         button rather than a menu of two. -->
    <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides/1.1" xsi:type="VersionOverridesV1_1">
      <Description resid="Provider.Name"/>
      <Requirements>
        <bt:Sets DefaultMinVersion="1.3">
          <bt:Set Name="Mailbox"/>
        </bt:Sets>
      </Requirements>
      <Hosts>
        <Host xsi:type="MailHost">
          <DesktopFormFactor>
            <FunctionFile resid="Commands.Url"/>
            <ExtensionPoint xsi:type="AppointmentOrganizerCommandSurface">
              <OfficeTab id="TabDefault">
                <Group id="os2taletiltekst.providerGroup">
                  <Label resid="Provider.Name"/>
                  ${indent(PROVIDER_BUTTON, '                  ')}
                </Group>
              </OfficeTab>
            </ExtensionPoint>
          </DesktopFormFactor>
        </Host>
      </Hosts>
      ${indent(resources(page, true), '      ')}
    </VersionOverrides>
  </VersionOverrides>
</OfficeApp>
`;
}
