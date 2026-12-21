// Shows what the invite mailbox's calendar holds, as the app sees it: for the
// pilot of TEAMS_INVITE_MAILBOX (docs/outlook-addin.md, "The invite mailbox").
// It checks the Exchange behaviour Microsoft does not document: does each
// invitation land in the calendar, does it carry onlineMeeting.joinUrl, does a
// forwarded copy leave the mailbox out of its attendees, does a cancellation
// arrive. Read-only; arms nothing.
//
// Run inside the app container, which has the Microsoft settings:
//   docker compose exec -T app node --input-type=module - < scripts/invite-mailbox-check.mjs
// Optionally prove the scope holds, with any other user's address as OTHER
// (expected: 403):
//   docker compose exec -T -e OTHER=someone@example.dk app node --input-type=module - < scripts/invite-mailbox-check.mjs

const env = (k) => process.env[k]?.trim() || '';
const mailbox = env('TEAMS_INVITE_MAILBOX');
const tenant = env('MICROSOFT_TENANT_ID');
const clientId = env('MICROSOFT_CLIENT_ID');
const secret = env('MICROSOFT_CLIENT_SECRET');
const graph = (env('GRAPH_BASE_URL') || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');

if (!mailbox || !tenant || !clientId || !secret) {
  console.error('Needs TEAMS_INVITE_MAILBOX, MICROSOFT_TENANT_ID, MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET.');
  process.exit(1);
}

const tokenRes = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: clientId,
    client_secret: secret,
    grant_type: 'client_credentials',
    scope: 'https://graph.microsoft.com/.default',
  }),
});
const tokenBody = await tokenRes.json();
if (!tokenRes.ok) {
  console.error(`Token refused: ${tokenBody.error} ${tokenBody.error_description?.split('\r\n')[0] ?? ''}`);
  process.exit(1);
}
const headers = { Authorization: `Bearer ${tokenBody.access_token}`, Prefer: 'outlook.timezone="UTC"' };

async function get(url) {
  const res = await fetch(url, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function window() {
  const now = Date.now();
  const start = new Date(now - 7 * 86_400_000).toISOString();
  const end = new Date(now + 60 * 86_400_000).toISOString();
  return `startDateTime=${start}&endDateTime=${end}`;
}

if (env('OTHER')) {
  const { status } = await get(`${graph}/users/${encodeURIComponent(env('OTHER'))}/calendarView?${window()}&$top=1`);
  console.log(`Other mailbox ${env('OTHER')}: HTTP ${status} ${status === 403 ? '(good: out of scope)' : '(EXPECTED 403: the scope does not hold!)'}`);
}

const select = 'id,iCalUId,seriesMasterId,type,changeKey,subject,start,end,isCancelled,organizer,attendees,onlineMeeting,body';
let url = `${graph}/users/${encodeURIComponent(mailbox)}/calendarView?${window()}&$select=${select}&$top=50`;
const events = [];
while (url) {
  const { status, body } = await get(url);
  if (status !== 200) {
    console.error(`calendarView: HTTP ${status} ${body.error?.code ?? ''} ${body.error?.message ?? ''}`);
    console.error(status === 403 ? 'The role assignment is missing or not active yet (up to 2 hours).' : '');
    process.exit(1);
  }
  events.push(...body.value);
  url = body['@odata.nextLink'];
}

const teamsLink = /https:\/\/teams\.microsoft\.com\/(l\/meetup-join|meet)\/[^"'<\s]+/i;
console.log(`${events.length} events in ${mailbox}, last 7 days to 60 days ahead (UTC):\n`);
for (const e of events.sort((a, b) => a.start.dateTime.localeCompare(b.start.dateTime))) {
  const attendees = (e.attendees ?? []).map((a) => a.emailAddress?.address?.toLowerCase());
  console.log([
    `${e.start.dateTime.slice(0, 16)}  ${e.subject ?? '(no subject)'}`,
    `  organizer: ${e.organizer?.emailAddress?.address ?? '?'}   type: ${e.type}   cancelled: ${e.isCancelled}`,
    `  mailbox in attendees: ${attendees.includes(mailbox.toLowerCase())}   attendees: ${attendees.length}`,
    `  onlineMeeting.joinUrl: ${e.onlineMeeting?.joinUrl ? 'yes' : 'no'}   link in body: ${teamsLink.test(e.body?.content ?? '') ? 'yes' : 'no'}`,
    `  iCalUId: ${e.iCalUId?.slice(-16)}   series: ${e.seriesMasterId ? e.seriesMasterId.slice(-16) : '-'}   changeKey: ${e.changeKey}`,
  ].join('\n'));
}
