import { NextRequest, NextResponse } from 'next/server';
import { generateReferatBody, SkabelonSpec } from '@/lib/ai/minutes';
import { getSkabelon, getDefaultSkabelon, getCentralDefaultId } from '@/lib/skabeloner/server';
import { resolveCentralTemplate, type ResolvedCentralTemplate } from '@/lib/skabeloner/resolve';
import type { TemplateRef } from '@/lib/skabeloner/central-types';
import { TranscriptChapter } from '@/lib/ai/chapters';
import { TranscriptSegment, Skabelon } from '@/types';
import { withHandler } from '@/lib/api-handler';
import { elapsedMs, emitAudit, emitTemplateDenied, outcomeCodeOf } from '@/app/api/meetings/ai-audit';
import { asEntityUuid } from '@/lib/ids';
import { sanitizeChapters, sanitizeParticipants, redactPromptEchoDeep } from '@/lib/ai/prompt-echo';
import { requireAppAccess } from '@/lib/authz/app-access';
import { safeLogError } from '@/lib/audit/safe-log';

export const maxDuration = 120;

const MAX_CUSTOM_PROMPT_CHARS = 2000;

async function postHandler(req: NextRequest) {
  const access = await requireAppAccess();
  if (access instanceof NextResponse) return access;
  const { session } = access;

  const body = await req.json();
  const {
    segments,
    participants,
    chapters,
    skabelonId,
    skabelonSource,
    customPrompt,
    includeDeltagere,
    includeBeslutningspunkter,
    includeDagsorden,
    includeDato,
    meetingId,
  } = body as {
    segments: TranscriptSegment[];
    participants?: string[];
    chapters?: TranscriptChapter[];
    skabelonId?: string;
    skabelonSource?: unknown;
    customPrompt?: unknown;
    includeDeltagere?: boolean;
    includeBeslutningspunkter?: boolean;
    includeDagsorden?: boolean;
    includeDato?: boolean;
    meetingId?: string;
  };

  if (!segments || segments.length === 0) {
    return NextResponse.json({ error: 'No segments provided' }, { status: 400 });
  }

  if (skabelonSource !== undefined && skabelonSource !== 'personal' && skabelonSource !== 'central') {
    return NextResponse.json({ error: 'Ugyldig skabelonkilde' }, { status: 400 });
  }

  // Checked and capped for every template kind, before anything uses it.
  let userInstruction: string | undefined;
  if (customPrompt !== undefined) {
    if (typeof customPrompt !== 'string') {
      return NextResponse.json({ error: 'Instruktionen skal være tekst' }, { status: 400 });
    }
    const trimmed = customPrompt.trim();
    if (trimmed.length > MAX_CUSTOM_PROMPT_CHARS) {
      return NextResponse.json(
        { error: `Instruktionen er for lang (højst ${MAX_CUSTOM_PROMPT_CHARS} tegn)` },
        { status: 400 },
      );
    }
    userInstruction = trimmed || undefined;
  }

  const userId = session.user.id;

  // Central (locked) templates are enforced here, never by the client: the STORED prompt and flags,
  // client overrides only where the template allows them, and one identical 404 for unknown, archived
  // and not-a-recipient. With no template named, the default may be a central one; only "not available"
  // (null) falls back to the personal default, a resolver error is a 500.
  let central: ResolvedCentralTemplate | null = null;
  if (skabelonId === undefined && skabelonSource === undefined) {
    let defaultId: string | null = null;
    try {
      defaultId = await getCentralDefaultId(userId);
    } catch (err) {
      safeLogError('minutes central default', err);
    }
    if (defaultId) central = await resolveCentralTemplate(userId, defaultId);
  }
  if (skabelonSource === 'central') {
    central = typeof skabelonId === 'string' ? await resolveCentralTemplate(userId, skabelonId) : null;
    if (!central) {
      // Named only when a UUID: a secondary type without a usable id would make the event invalid.
      const requestedId = asEntityUuid(skabelonId);
      await emitTemplateDenied(req, {
        type: 'minutes.generate',
        actorUserId: userId,
        outcome: 'denied',
        entityId: asEntityUuid(meetingId),
        ...(requestedId ? { secondaryEntityId: requestedId, secondaryEntityType: 'central_template' as const } : {}),
        details: {
          templateSource: 'central',
          userInstruction: userInstruction !== undefined,
          durationMs: 0,
          segmentCount: segments.length,
          outcomeCode: 'template_unavailable',
        },
      });
      return NextResponse.json({ error: 'Skabelonen er ikke tilgængelig' }, { status: 404 });
    }
  }

  // An explicit empty skabelonId ('') means the user chose "Ingen skabelon" — no
  // skabelon prompt at all. Omitting the field entirely falls back to the default.
  let skabelon: Skabelon | null = null;
  let templateSource: 'personal' | 'default' | 'none' | 'central' = 'none';
  if (central) {
    templateSource = 'central';
  } else if (skabelonId) {
    skabelon = await getSkabelon(userId, skabelonId);
    templateSource = 'personal';
    // A non-empty id that no longer resolves (deleted/stale in another tab) falls
    // back to the default rather than silently generating with an empty prompt.
    if (!skabelon) {
      skabelon = await getDefaultSkabelon(userId);
      templateSource = 'default';
    }
  } else if (skabelonId === undefined) {
    skabelon = await getDefaultSkabelon(userId);
    templateSource = 'default';
  }
  if (!central && !skabelon) templateSource = 'none';

  // Toggle overrides from the gennemgang UI win over the Skabelon defaults;
  // when neither is set we fall back to the Skabelon's own flags.
  const base = central ?? skabelon;
  const pick = (override: boolean | undefined, stored: boolean | undefined): boolean =>
    central
      ? central.allowToggleOverrides && typeof override === 'boolean'
        ? override
        : (stored ?? false)
      : (override ?? stored ?? false);
  const spec: SkabelonSpec = {
    prompt: base?.prompt ?? '',
    includeDeltagere: pick(includeDeltagere, base?.includeDeltagere),
    includeBeslutningspunkter: pick(includeBeslutningspunkter, base?.includeBeslutningspunkter),
    includeDagsorden: pick(includeDagsorden, base?.includeDagsorden),
    includeDato: pick(includeDato, base?.includeDato),
  };
  const effectiveCustomPrompt = central && !central.allowUserInstruction ? undefined : userInstruction;

  const templateId = central?.id ?? skabelon?.id ?? null;
  const templateRef: TemplateRef = central
    ? { source: 'central', id: central.id, version: central.version }
    : { source: templateSource === 'none' ? 'none' : 'personal', id: skabelon?.id ?? null, version: null };

  // Metadata only; the client-supplied meeting id only when it is a UUID.
  const audit = (outcome: 'success' | 'error', t0: number, code?: string) =>
    emitAudit(req, {
      type: 'minutes.generate',
      actorUserId: userId,
      outcome,
      entityId: asEntityUuid(meetingId),
      secondaryEntityId: asEntityUuid(templateId),
      ...(central ? { secondaryEntityType: 'central_template' } : {}),
      details: {
        templateSource,
        ...(central ? { templateVersion: central.version } : {}),
        userInstruction: effectiveCustomPrompt !== undefined,
        durationMs: elapsedMs(t0),
        segmentCount: Array.isArray(segments) ? segments.length : 0,
        ...(code ? { outcomeCode: code } : {}),
      },
    });

  // Locked templates (best effort, src/lib/ai/prompt-echo.ts): client strings flattened, the prompt in
  // the system message (`confidential`), the output scrubbed for verbatim prompt echoes.
  const safeParticipants = central ? sanitizeParticipants(participants) : participants;
  const safeChapters = central ? sanitizeChapters(chapters) : chapters;

  const t0 = Date.now();
  let content;
  try {
    content = await generateReferatBody(
      segments, spec, safeParticipants, safeChapters, effectiveCustomPrompt, central ? { confidential: true } : undefined,
    );
  } catch (err) {
    await audit('error', t0, outcomeCodeOf(err));
    throw err;
  }

  let echoed = false;
  if (central) {
    const scrubbed = redactPromptEchoDeep(content, central.prompt);
    content = scrubbed.value;
    echoed = scrubbed.redacted;
  }
  await audit('success', t0, echoed ? 'prompt_echo' : undefined);

  return NextResponse.json({ content, skabelonId: templateId, templateRef });
}

export const POST = withHandler('minutes', postHandler);
