// Best-effort confidentiality helpers for LOCKED CENTRAL template prompts: they raise the bar, they do
// not make a leak impossible (paraphrases and short prompts are not caught). Nothing here logs or returns
// the prompt itself.

export const MAX_PARTICIPANTS = 100;
const MAX_PARTICIPANT_CHARS = 80;
export const MAX_CHAPTERS = 200;
const MAX_CHAPTER_FIELD_CHARS = 120;

/** One trimmed line of plain text (controls, separators and bidi/zero-width formatting become spaces), cut at `maxChars`; non-strings yield ''. */
export function sanitizeForInstruction(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const flat = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= maxChars) return flat;
  return flat.slice(0, maxChars).trim();
}

/** At most MAX_PARTICIPANTS non-empty single-line names of at most MAX_PARTICIPANT_CHARS. */
export function sanitizeParticipants(participants: unknown): string[] {
  if (!Array.isArray(participants)) return [];
  const out: string[] = [];
  for (const p of participants) {
    const clean = sanitizeForInstruction(p, MAX_PARTICIPANT_CHARS);
    if (clean) out.push(clean);
    if (out.length >= MAX_PARTICIPANTS) break;
  }
  return out;
}

interface ChapterLike {
  title: string;
  summary: string;
  segmentIndices: number[];
}

/** Caps client-supplied chapters, flattens title and summary, and keeps segmentIndices as non-negative integers only. */
export function sanitizeChapters<T extends ChapterLike>(chapters: T[] | undefined): T[] | undefined {
  if (!Array.isArray(chapters)) return undefined;
  return chapters.slice(0, MAX_CHAPTERS).map((ch) => ({
    ...ch,
    title: sanitizeForInstruction(ch?.title, MAX_CHAPTER_FIELD_CHARS),
    summary: sanitizeForInstruction(ch?.summary, MAX_CHAPTER_FIELD_CHARS),
    segmentIndices: Array.isArray(ch?.segmentIndices)
      ? ch.segmentIndices.filter((i) => Number.isInteger(i) && i >= 0)
      : [],
  }));
}

// ─── Output echo detection (thresholds in LETTERS of the normalised stream) ──────
const ECHO_MIN_CHECKED_CHARS = 30;
const ECHO_WINDOW_CHARS = 60;
const ECHO_SHORT_PROMPT_BELOW = 75;
const ECHO_PLACEHOLDER = '[udeladt]';

/** Offsets into the ORIGINAL output text (end exclusive). */
interface EchoSpan {
  start: number;
  end: number;
}

interface Normalised {
  text: string;
  /** Per letter: the start / end offset of its source character in the original. */
  from: number[];
  to: number[];
}

const LETTER = /\p{L}/u;
// Invisible "letters" such as Hangul fillers render as nothing, so they must not break up a word.
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/**
 * Reduces text to a stream of lower-case NFKD LETTERS ONLY (digits, punctuation, whitespace, marks and
 * ignorable characters dropped), so trivial transformations of an echoed prompt (spacing, digits,
 * markdown, compatibility forms, NFC vs NFD) collapse to the same stream; an offset map leads back to
 * the original for redaction. Single pass, linear in the input.
 */
function normalise(input: string): Normalised {
  const chars: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  const emit = (c: string, start: number, end: number) => {
    chars.push(c);
    for (let k = 0; k < c.length; k++) {
      from.push(start);
      to.push(end);
    }
  };
  let i = 0;
  for (const ch of input) {
    const start = i;
    i += ch.length;
    const code = ch.charCodeAt(0);
    if (code < 128) {
      if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90)) {
        emit(ch.toLowerCase(), start, i);
      }
      continue;
    }
    for (const d of ch.normalize('NFKD')) {
      for (const c of d.toLowerCase()) {
        if (!LETTER.test(c) || IGNORABLE.test(c)) continue;
        emit(c, start, i);
      }
    }
  }
  return { text: chars.join(''), from, to };
}

/** Window length for a prompt of `normalisedLength`, or 0 when it is not checked. */
function windowFor(normalisedLength: number): number {
  if (normalisedLength < ECHO_MIN_CHECKED_CHARS) return 0;
  if (normalisedLength < ECHO_SHORT_PROMPT_BELOW) {
    return Math.max(ECHO_MIN_CHECKED_CHARS, Math.floor(0.8 * normalisedLength));
  }
  return ECHO_WINDOW_CHARS;
}

interface PromptEchoMatcher {
  windowSize: number;
  grams: Set<string>;
}

function buildPromptEchoMatcher(prompt: string): PromptEchoMatcher | null {
  const p = normalise(prompt).text;
  const w = windowFor(p.length);
  if (w === 0) return null;
  const grams = new Set<string>();
  for (let i = 0; i + w <= p.length; i++) grams.add(p.slice(i, i + w));
  return { windowSize: w, grams };
}

function detectWith(matcher: PromptEchoMatcher, output: string): EchoSpan[] {
  const n = normalise(output);
  const w = matcher.windowSize;
  if (n.text.length < w) return [];

  // Merge overlapping / adjacent matching windows into runs, then map them back to the original.
  const runs: Array<[number, number]> = [];
  for (let i = 0; i + w <= n.text.length; i++) {
    if (!matcher.grams.has(n.text.slice(i, i + w))) continue;
    const last = runs[runs.length - 1];
    if (last && i <= last[1]) last[1] = i + w;
    else runs.push([i, i + w]);
  }

  return runs.map(([s, e]) => ({ start: n.from[s], end: n.to[e - 1] }));
}

/**
 * Verbatim runs of the prompt in `output`, letters only: windows of 60 letters, or max(30, 0.8 x length)
 * for prompts under 75 letters; prompts under 30 letters are not checked. O(n x window).
 */
export function detectPromptEcho(output: string, prompt: string): EchoSpan[] {
  const matcher = buildPromptEchoMatcher(prompt);
  return matcher ? detectWith(matcher, output) : [];
}

function redactWith(matcher: PromptEchoMatcher, text: string): { text: string; redacted: boolean } {
  const spans = detectWith(matcher, text);
  if (spans.length === 0) return { text, redacted: false };
  let out = '';
  let pos = 0;
  for (const s of spans) {
    if (s.start < pos) continue;
    out += text.slice(pos, s.start) + ECHO_PLACEHOLDER;
    pos = s.end;
  }
  return { text: out + text.slice(pos), redacted: true };
}

export function redactPromptEcho(output: string, prompt: string): { text: string; redacted: boolean } {
  const matcher = buildPromptEchoMatcher(prompt);
  return matcher ? redactWith(matcher, output) : { text: output, redacted: false };
}

/** Redacts echoes in every string of a structured value (e.g. a MinutesContent) into a new value. */
export function redactPromptEchoDeep<T>(value: T, prompt: string): { value: T; redacted: boolean } {
  const matcher = buildPromptEchoMatcher(prompt);
  if (!matcher) return { value, redacted: false };
  let redacted = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const r = redactWith(matcher, v);
      if (r.redacted) redacted = true;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return { value: walk(value) as T, redacted };
}
