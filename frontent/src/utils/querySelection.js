const statementRanges = (text) => {
  const ranges = [];
  let start = 0;
  let index = 0;
  let quote = '';
  let dollarQuote = '';

  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];

    if (dollarQuote) {
      if (text.startsWith(dollarQuote, index)) {
        index += dollarQuote.length;
        dollarQuote = '';
      } else {
        index += 1;
      }
      continue;
    }

    if (quote) {
      if (char === '\\' && quote !== '`') {
        index += 2;
      } else if (char === quote && next === quote) {
        index += 2;
      } else if (char === quote) {
        quote = '';
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }

    if ((char === '-' && next === '-') || char === '#' || (char === '/' && next === '/')) {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '$') {
      const delimiter = text.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
      if (delimiter) {
        dollarQuote = delimiter;
        index += delimiter.length;
        continue;
      }
    }
    if (char === ';') {
      ranges.push({ start, end: index + 1 });
      start = index + 1;
    }
    index += 1;
  }

  ranges.push({ start, end: text.length });
  return ranges.filter(({ start: rangeStart, end }) => text.slice(rangeStart, end).trim());
};

export const getRunnableQuery = (text, selectionStart, selectionEnd) => {
  const source = String(text || '');
  const start = Math.max(0, Math.min(source.length, Number(selectionStart) || 0));
  const end = Math.max(0, Math.min(source.length, Number(selectionEnd) || 0));

  if (start !== end) {
    const selected = source.slice(Math.min(start, end), Math.max(start, end)).trim();
    if (selected) return selected;
  }

  const ranges = statementRanges(source);
  if (!ranges.length) return source.trim();

  const range = ranges.find(({ start: rangeStart, end: rangeEnd }) => start >= rangeStart && start <= rangeEnd)
    || ranges.find(({ start: rangeStart }) => rangeStart > start)
    || ranges[ranges.length - 1];
  return source.slice(range.start, range.end).trim();
};
