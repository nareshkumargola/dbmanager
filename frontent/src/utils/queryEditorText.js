export const indentQuerySelection = (text, selectionStart, selectionEnd, indent = '  ', outdent = false) => {
  const source = String(text || '');
  const start = Math.max(0, Math.min(source.length, selectionStart));
  const end = Math.max(start, Math.min(source.length, selectionEnd));

  if (start === end && !outdent) {
    const updated = source.slice(0, start) + indent + source.slice(end);
    return { text: updated, selectionStart: start + indent.length, selectionEnd: start + indent.length };
  }

  if (start === end) {
    const lineStart = source.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    const leadingWhitespace = source.slice(lineStart).match(/^[ \t]*/)?.[0] || '';
    const removeLength = leadingWhitespace.startsWith('\t') ? 1 : Math.min(indent.length, leadingWhitespace.length);
    if (!removeLength) return { text: source, selectionStart: start, selectionEnd: end };
    const updated = source.slice(0, lineStart) + source.slice(lineStart + removeLength);
    const cursor = Math.max(lineStart, start - removeLength);
    return { text: updated, selectionStart: cursor, selectionEnd: cursor };
  }

  const firstLineStart = source.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const endBeforeNextLine = end > start && source[end - 1] === '\n' ? end - 1 : end;
  const lastLineStart = source.lastIndexOf('\n', Math.max(firstLineStart, endBeforeNextLine - 1)) + 1;
  const lineEnd = source.indexOf('\n', lastLineStart);
  const blockEnd = lineEnd === -1 ? source.length : lineEnd;
  const lines = source.slice(firstLineStart, blockEnd).split('\n');
  const deltas = [];
  const lineStarts = [];
  let currentLineStart = firstLineStart;
  const updatedLines = lines.map((line) => {
    lineStarts.push(currentLineStart);
    currentLineStart += line.length + 1;
    if (!outdent) {
      deltas.push(indent.length);
      return indent + line;
    }

    const leadingWhitespace = line.match(/^[ \t]*/)?.[0] || '';
    const removeLength = leadingWhitespace.startsWith('\t') ? 1 : Math.min(indent.length, leadingWhitespace.length);
    deltas.push(-removeLength);
    return line.slice(removeLength);
  });
  const updated = source.slice(0, firstLineStart) + updatedLines.join('\n') + source.slice(blockEnd);
  const startDelta = deltas[0] || 0;
  const endDelta = deltas.reduce((total, delta, index) => (
    lineStarts[index] < end ? total + delta : total
  ), 0);

  return {
    text: updated,
    selectionStart: Math.max(firstLineStart, start + startDelta),
    selectionEnd: Math.max(firstLineStart, end + endDelta),
  };
};

export const insertNewlineWithIndent = (text, cursor, indent = '  ') => {
  const source = String(text || '');
  const position = Math.max(0, Math.min(source.length, cursor));
  const lineStart = source.lastIndexOf('\n', Math.max(0, position - 1)) + 1;
  const lineBeforeCursor = source.slice(lineStart, position);
  let indentation = lineBeforeCursor.match(/^[ \t]*/)?.[0] || '';
  const codeBeforeCursor = lineBeforeCursor.slice(indentation.length).trimEnd();
  if (/\b(?:BEGIN|THEN|ELSE|LOOP|CASE|WHEN)\s*$/i.test(codeBeforeCursor) || /[([{]\s*$/.test(codeBeforeCursor)) {
    indentation += indent;
  }
  const updated = source.slice(0, position) + '\n' + indentation + source.slice(position);
  const nextCursor = position + 1 + indentation.length;
  return { text: updated, selectionStart: nextCursor, selectionEnd: nextCursor };
};

export const insertPastedText = (text, selectionStart, selectionEnd, pastedText) => {
  const source = String(text || '');
  const start = Math.max(0, Math.min(source.length, selectionStart));
  const end = Math.max(start, Math.min(source.length, selectionEnd));
  const insertion = String(pastedText || '').replace(/\r\n?/g, '\n');
  const updated = source.slice(0, start) + insertion + source.slice(end);
  const cursor = start + insertion.length;
  return { text: updated, selectionStart: cursor, selectionEnd: cursor };
};
