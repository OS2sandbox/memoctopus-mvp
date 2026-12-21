// The note's formatting tools: markdown typed into the plain text, which the export
// route renders as headings, emphasis and lists. Each tool works on a selection
// (start..end, as a textarea reports it) and answers the new text and where the
// selection lands in it. Applied twice, a tool takes its formatting off again.

export type NoteFormat = 'heading' | 'bold' | 'italic' | 'list';

type Edit = { text: string; start: number; end: number };

export function applyFormat(format: NoteFormat, text: string, start: number, end: number): Edit {
  switch (format) {
    case 'heading':
      return prefixLines(text, start, end, '# ', /^#{1,6} /);
    case 'list':
      return prefixLines(text, start, end, '- ', /^[-*] /);
    case 'bold':
      // Two stars or more on both sides (bold, or bold italic) are a bold marker.
      return wrap(text, start, end, '**', (stars) => stars >= 2);
    case 'italic':
      // An odd count (italic, or bold italic) holds an italic marker.
      return wrap(text, start, end, '*', (stars) => stars % 2 === 1);
  }
}

function wrap(text: string, start: number, end: number, marker: string, marks: (stars: number) => boolean): Edit {
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);
  const k = marker.length;
  if (marks(before.match(/\*+$/)?.[0].length ?? 0) && marks(after.match(/^\*+/)?.[0].length ?? 0)) {
    return { text: before.slice(0, -k) + selected + after.slice(k), start: start - k, end: end - k };
  }
  return { text: before + marker + selected + marker + after, start: start + k, end: end + k };
}

// Every line the selection touches gets the prefix, or loses it when all of them
// already have one.
function prefixLines(text: string, start: number, end: number, prefix: string, existing: RegExp): Edit {
  // A selection of whole lines ends just past a line break; the next line is not in it.
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', last);
  const to = lineEnd === -1 ? text.length : lineEnd;
  const lines = text.slice(from, to).split('\n');
  const remove = lines.every((line) => existing.test(line));
  const changed = lines.map((line) => (remove ? line.replace(existing, '') : existing.test(line) ? line : prefix + line));
  const block = changed.join('\n');
  // A selection from the start of a line keeps the prefix in it; a caret moves past it.
  const newStart = start === from && start !== end ? from : Math.max(from, start + changed[0].length - lines[0].length);
  return {
    text: text.slice(0, from) + block + text.slice(to),
    start: newStart,
    end: Math.max(newStart, end + block.length - (to - from)),
  };
}
