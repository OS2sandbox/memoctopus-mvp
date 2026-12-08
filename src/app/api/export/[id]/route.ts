import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { MinutesContent } from '@/types';
import { minutesToBody } from '@/lib/minutes-format';
import { withHandler } from '@/lib/api-handler';

async function postHandler(req: NextRequest): Promise<NextResponse> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json() as { title?: string; content?: MinutesContent; format?: string };
  const { title = 'Referat', content, format = 'pdf' } = body;

  if (!content || (content.body == null && !content.sections && !content.header)) {
    return NextResponse.json({ error: 'Missing content' }, { status: 400 });
  }

  // Render the same editable document header the preview shows: the title always,
  // the date only when present (it's only set when the "Dato" tag was selected).
  const docTitle = content.header?.title?.trim() || title;
  const docDate = content.header?.date?.trim() || null;
  const markdown = normalizeMarkdown(minutesToBody(content));

  if (format === 'pdf') {
    return exportPdf(docTitle, docDate, markdown);
  } else if (format === 'docx') {
    return exportDocx(docTitle, docDate, markdown);
  } else if (format === 'md') {
    return exportMarkdown(docTitle, docDate, markdown);
  }

  return NextResponse.json({ error: 'Unknown format' }, { status: 400 });
}

export const POST = withHandler('export', postHandler);

// The rich-text editor serialises soft line breaks as CommonMark hard breaks — a
// trailing backslash before the newline (and a lone "\" for an empty break line).
// Left as-is those backslashes render literally in the export; strip the marker so
// the break renders as the blank line the user sees in the editor.
function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\\(\r?\n)/g, '$1');
}

// ─── Lightweight markdown line classification ────────────────────────────────

type Line =
  | { kind: 'heading'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'text'; text: string };

function parseLines(markdown: string): Line[] {
  return markdown
    .split('\n')
    .map((raw) => raw.trimEnd())
    .filter((l) => l.trim().length > 0)
    .map((l): Line => {
      const heading = l.match(/^#{1,6}\s+(.*)$/);
      if (heading) return { kind: 'heading', text: heading[1].trim() };
      const bullet = l.match(/^\s*[-*]\s+(.*)$/);
      if (bullet) return { kind: 'bullet', text: bullet[1] };
      const ordered = l.match(/^\s*\d+\.\s+(.*)$/);
      if (ordered) return { kind: 'bullet', text: ordered[1] };
      return { kind: 'text', text: l };
    });
}

type Run = { text: string; bold: boolean; italic: boolean };

// Splits a line's inline markdown into styled runs: ***bold italic***, **bold**,
// *italic* (also nested, as the note's tools make them), and `code` as plain text
// (neither Word nor the PDF has a code style here).
function inlineRuns(s: string, outer: { bold: boolean; italic: boolean } = { bold: false, italic: false }): Run[] {
  const runs: Run[] = [];
  // Bold may hold *italic* and italic may hold **bold**, so a closing marker is not
  // mistaken for the inner one's (`**helt *straks***`). The inner groups are greedy:
  // a lazy one would close `*a **b** c*` at the first star of `**b**`.
  const pattern = /\*\*\*(.+?)\*\*\*|\*\*((?:[^*]|\*[^*]+\*)+)\*\*|\*((?:[^*]|\*\*[^*]+\*\*)+)\*|`(.+?)`/g;
  let last = 0;
  for (const m of s.matchAll(pattern)) {
    if (m.index > last) runs.push({ text: s.slice(last, m.index), ...outer });
    if (m[1] !== undefined) runs.push(...inlineRuns(m[1], { bold: true, italic: true }));
    else if (m[2] !== undefined) runs.push(...inlineRuns(m[2], { ...outer, bold: true }));
    else if (m[3] !== undefined) runs.push(...inlineRuns(m[3], { ...outer, italic: true }));
    else runs.push({ text: m[4], ...outer });
    last = m.index + m[0].length;
  }
  if (last < s.length) runs.push({ text: s.slice(last), ...outer });
  return runs;
}

// A heading is already bold; its emphasis markers are dropped.
const plain = (s: string) => inlineRuns(s).map((r) => r.text).join('');

const pdfStyle = (r: Run) => (r.bold && r.italic ? 'bolditalic' : r.bold ? 'bold' : r.italic ? 'italic' : 'normal');

function exportMarkdown(title: string, date: string | null, markdown: string): NextResponse {
  const lines = [
    `# ${title}`,
    ...(date ? ['', `*${date}*`] : []),
    '',
    markdown.trim() || '*(ingen indhold)*',
    '',
  ];
  return new NextResponse(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="referat.md"`,
    },
  });
}

async function exportPdf(title: string, date: string | null, markdown: string): Promise<NextResponse> {
  const { jsPDF } = await import('jspdf');

  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const marginLeft = 20;
  const marginRight = 20;
  const pageWidth = doc.internal.pageSize.getWidth();
  const contentWidth = pageWidth - marginLeft - marginRight;
  let y = 20;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text(title, marginLeft, y);
  y += 10;

  if (date) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(115, 115, 112);
    doc.text(date, marginLeft, y);
    y += 8;
  }

  doc.setDrawColor(229, 229, 226);
  doc.line(marginLeft, y, pageWidth - marginRight, y);
  y += 8;

  const lines = parseLines(markdown);
  if (lines.length === 0) {
    doc.setTextColor(115, 115, 112);
    doc.text('(ingen indhold)', marginLeft, y);
  }

  for (const line of lines) {
    if (y > 270) { doc.addPage(); y = 20; }

    if (line.kind === 'heading') {
      y += 2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(15, 15, 14);
      const wrapped = doc.splitTextToSize(plain(line.text), contentWidth) as string[];
      for (const w of wrapped) {
        if (y > 270) { doc.addPage(); y = 20; }
        doc.text(w, marginLeft, y);
        y += 6;
      }
      y += 1;
      continue;
    }

    doc.setFontSize(10);
    doc.setTextColor(61, 61, 58);
    const indent = line.kind === 'bullet' ? 3 : 0;
    const runs = inlineRuns(line.text);
    if (line.kind === 'bullet') runs.unshift({ text: '•  ', bold: false, italic: false });
    // jsPDF wraps only single-style text, so styled runs are laid out word by word.
    const left = marginLeft + indent;
    let x = left;
    for (const run of runs) {
      doc.setFont('helvetica', pdfStyle(run));
      // A word wider than the line (a pasted link) is broken into line-wide pieces.
      const words = run.text.split(/(?<=\s)/).flatMap((word) =>
        doc.getTextWidth(word.trimEnd()) > contentWidth - indent
          ? (doc.splitTextToSize(word, contentWidth - indent) as string[])
          : [word]);
      for (const word of words) {
        const width = doc.getTextWidth(word);
        if (x > left && x + doc.getTextWidth(word.trimEnd()) > left + contentWidth - indent) {
          x = left;
          y += 5.5;
          if (y > 270) { doc.addPage(); y = 20; }
        }
        if (x === left && !word.trim()) continue;
        doc.text(word, x, y);
        x += width;
      }
    }
    y += 5.5;
  }

  const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
  return new NextResponse(pdfBuffer, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="referat.pdf"`,
    },
  });
}

async function exportDocx(title: string, date: string | null, markdown: string): Promise<NextResponse> {
  const { Document, Packer, Paragraph, TextRun, HeadingLevel, BorderStyle } = await import('docx');

  const children = [];

  children.push(new Paragraph({ text: title, heading: HeadingLevel.HEADING_1, spacing: { after: date ? 200 : 400 } }));
  if (date) {
    children.push(new Paragraph({
      children: [new TextRun({ text: date, size: 18, color: '737370' })],
      spacing: { after: 400 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 1, color: 'E5E5E2' } },
    }));
  }

  const lines = parseLines(markdown);
  if (lines.length === 0) {
    children.push(new Paragraph({
      children: [new TextRun({ text: '(ingen indhold)', size: 22, color: '737370' })],
    }));
  }

  for (const line of lines) {
    if (line.kind === 'heading') {
      children.push(new Paragraph({ text: plain(line.text), heading: HeadingLevel.HEADING_2, spacing: { before: 300, after: 120 } }));
    } else {
      children.push(new Paragraph({
        children: inlineRuns(line.text).map((r) =>
          new TextRun({ text: r.text, bold: r.bold, italics: r.italic, size: 22, color: '3d3d3a' })),
        spacing: { after: 120 },
        ...(line.kind === 'bullet' ? { bullet: { level: 0 } } : {}),
      }));
    }
  }

  const doc = new Document({
    sections: [{ children }],
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
  });

  const buffer = await Packer.toBuffer(doc);
  return new NextResponse(buffer as unknown as BodyInit, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="referat.docx"`,
    },
  });
}
