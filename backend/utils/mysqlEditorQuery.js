const MAX_RESULT_ROWS = 1000;
const FETCH_RESULT_ROWS = MAX_RESULT_ROWS + 1;

const addDefaultRowLimit = (query) => {
  let depth = 0;
  let index = 0;
  let lastCodeIndex = -1;
  const topLevelWords = [];
  const semicolons = [];

  while (index < query.length) {
    const char = query[index];
    const next = query[index + 1];

    if (char === '-' && next === '-' && /\s/.test(query[index + 2] || ' ')) {
      index += 2;
      while (index < query.length && query[index] !== '\n') index += 1;
      continue;
    }
    if (char === '#') {
      while (index < query.length && query[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = query.indexOf('*/', index + 2);
      index = end === -1 ? query.length : end + 2;
      continue;
    }

    if (char === '\'' || char === '"' || char === '`') {
      const quote = char;
      lastCodeIndex = index;
      index += 1;
      while (index < query.length) {
        lastCodeIndex = index;
        if (query[index] === '\\' && index + 1 < query.length) {
          lastCodeIndex = index + 1;
          index += 2;
          continue;
        }
        if (query[index] === quote) {
          if (query[index + 1] === quote) {
            lastCodeIndex = index + 1;
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }

    if (char === '(') {
      depth += 1;
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (char === ';' && depth === 0) {
      semicolons.push(index);
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    const word = query.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) {
      if (depth === 0) topLevelWords.push({ value: word.toUpperCase(), index });
      lastCodeIndex = index + word.length - 1;
      index += word.length;
      continue;
    }

    lastCodeIndex = index;
    index += 1;
  }

  const firstWord = topLevelWords[0]?.value;
  const isSelect = firstWord === 'SELECT'
    || (firstWord === 'WITH' && topLevelWords.some(({ value }) => value === 'SELECT'));
  const hasMultipleStatements = semicolons.length > 0
    && topLevelWords.some(({ index: wordIndex }) => wordIndex > semicolons[0]);
  const hasExistingLimit = topLevelWords.some(({ value }) => ['LIMIT', 'OFFSET', 'FETCH'].includes(value));
  const hasUnsupportedClause = topLevelWords.some(({ value }) => ['INTO', 'FOR', 'LOCK'].includes(value));

  if (!isSelect || hasMultipleStatements || hasExistingLimit || hasUnsupportedClause || lastCodeIndex < 0) {
    return { query, limited: false };
  }

  const insertAt = semicolons[0] ?? lastCodeIndex + 1;
  return {
    query: `${query.slice(0, insertAt).trimEnd()} LIMIT ${FETCH_RESULT_ROWS}${query.slice(insertAt)}`,
    limited: true,
  };
};

const limitEditorResults = (results, limited) => {
  if (!limited || !Array.isArray(results)) {
    return { results, truncated: false };
  }
  const truncated = results.length > MAX_RESULT_ROWS;
  return {
    results: truncated ? results.slice(0, MAX_RESULT_ROWS) : results,
    truncated,
  };
};

module.exports = { addDefaultRowLimit, limitEditorResults, MAX_RESULT_ROWS };
