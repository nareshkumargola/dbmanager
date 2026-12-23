import { format } from 'sql-formatter';

const FORMATTER_LANGUAGES = {
  mysql: 'mysql',
  postgresql: 'postgresql',
  oracle: 'plsql',
};

export const formatSqlQuery = (query, engine) => {
  const language = FORMATTER_LANGUAGES[engine];
  if (!language) throw new Error('SQL formatting is not available for this database type.');
  const firstStatement = query.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
  if (/^(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|PACKAGE)\b|DO\s+\$)/i.test(firstStatement)) {
    throw new Error('Beautify does not support stored procedure or function bodies yet. The query was left unchanged.');
  }
  return format(query, {
    language,
    tabWidth: 2,
    keywordCase: 'upper',
    dataTypeCase: 'upper',
    functionCase: 'upper',
    linesBetweenQueries: 1,
  });
};

export const findText = (text, search, fromIndex = 0, direction = 'next', caseSensitive = false) => {
  if (!search) return -1;
  const source = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? search : search.toLowerCase();
  const start = Math.max(0, Math.min(source.length, fromIndex));
  const found = direction === 'previous'
    ? source.lastIndexOf(needle, start)
    : source.indexOf(needle, start);
  if (found !== -1) return found;
  return direction === 'previous'
    ? source.lastIndexOf(needle)
    : source.indexOf(needle);
};

export const replaceAllLiteral = (text, search, replacement, caseSensitive = false) => {
  if (!search) return { text, count: 0 };
  const source = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? search : search.toLowerCase();
  let cursor = 0;
  let count = 0;
  let result = '';

  while (cursor < text.length) {
    const index = source.indexOf(needle, cursor);
    if (index === -1) break;
    result += text.slice(cursor, index) + replacement;
    cursor = index + search.length;
    count += 1;
  }

  return { text: count ? result + text.slice(cursor) : text, count };
};
