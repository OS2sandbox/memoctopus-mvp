/**
 * The few Office.js and MSAL surfaces the add-in touches, typed by hand.
 *
 * Office.js has to come from Microsoft's CDN (an add-in may not bundle it), and
 * MSAL comes from a pinned CDN build with a subresource-integrity hash, so neither
 * is an npm dependency. These interfaces cover only what the add-in calls.
 */

export interface AsyncResult<T> {
  status: 'succeeded' | 'failed';
  value: T;
  error?: { name: string; message: string; code: number };
}

/** The add-in's own key/value store on the appointment (Mailbox 1.1). */
export interface CustomProperties {
  get(name: string): unknown;
  set(name: string, value: unknown): void;
  remove(name: string): void;
  saveAsync(callback: (result: AsyncResult<void>) => void): void;
}

/** AppointmentCompose.start / .end (Mailbox 1.1). */
export interface ComposeTime {
  getAsync(callback: (result: AsyncResult<Date>) => void): void;
}

/** One attendee as Outlook reports it (Mailbox 1.1); passed back as is to setAsync. */
export interface EmailAddressDetails {
  emailAddress: string;
  displayName: string;
}

/** AppointmentCompose.requiredAttendees / .optionalAttendees (Mailbox 1.1). */
export interface Recipients {
  getAsync(callback: (result: AsyncResult<EmailAddressDetails[]>) => void): void;
  addAsync(recipients: EmailAddressDetails[], callback: (result: AsyncResult<void>) => void): void;
  setAsync(recipients: EmailAddressDetails[], callback: (result: AsyncResult<void>) => void): void;
}

export interface OrganizerItem {
  start: ComposeTime;
  end: ComposeTime;
  requiredAttendees: Recipients;
  optionalAttendees: Recipients;
  /** Mailbox 1.7: the series an occurrence belongs to; null for a single appointment or a series itself. */
  seriesId?: string | null;
  /** Mailbox 1.7: the series' pattern; the value is null for a single appointment. */
  recurrence?: { getAsync(callback: (result: AsyncResult<unknown>) => void): void } | null;
  body: {
    getAsync(coercionType: string, callback: (result: AsyncResult<string>) => void): void;
  };
  loadCustomPropertiesAsync(callback: (result: AsyncResult<CustomProperties>) => void): void;
}

/** What the menu command uses besides the pane's reads: the form's notification bar. */
export interface ProviderItem extends OrganizerItem {
  notificationMessages: {
    replaceAsync(
      key: string,
      message:
        | { type: 'progressIndicator' | 'errorMessage'; message: string }
        | { type: 'informationalMessage'; message: string; icon: string; persistent: boolean },
      callback?: (result: AsyncResult<void>) => void,
    ): void;
  };
}

export interface OfficeApi {
  onReady(): Promise<{ host: string | null; platform: string | null }>;
  CoercionType: { Html: string; Text: string };
  AsyncResultStatus: { Succeeded: string; Failed: string };
  context: {
    mailbox: {
      item: OrganizerItem | null;
      /** Mailbox 1.0: the signed-in user, which on the organizer's form is the organizer. */
      userProfile: { emailAddress: string };
    };
    requirements: { isSetSupported(name: string, minVersion?: string): boolean };
  };
}

export function getOffice(): OfficeApi | undefined {
  return (globalThis as { Office?: OfficeApi }).Office;
}

// --- MSAL (UMD build, global `msal`) ---------------------------------------

/** Opaque here: only handed back to MSAL. */
export type MsalAccount = Record<string, unknown>;

export interface MsalAuthResult {
  accessToken: string;
  idToken: string;
}

export interface MsalTokenRequest {
  scopes: string[];
  account?: MsalAccount;
  forceRefresh?: boolean;
}

export interface MsalNestablePca {
  getActiveAccount(): MsalAccount | null;
  getAllAccounts(): MsalAccount[];
  acquireTokenSilent(request: MsalTokenRequest): Promise<MsalAuthResult>;
  acquireTokenPopup(request: MsalTokenRequest): Promise<MsalAuthResult>;
}

export interface MsalGlobal {
  createNestablePublicClientApplication(config: {
    auth: { clientId: string; authority: string };
  }): Promise<MsalNestablePca>;
}

export function getMsal(): MsalGlobal | undefined {
  return (globalThis as { msal?: MsalGlobal }).msal;
}
