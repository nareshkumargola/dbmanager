import { format as formatSqlText } from 'sql-formatter';

export const formatResultCell = (value) => {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

export const extractSimpleSelectTable = (query) => {
  const match = String(query || '').match(
    /^\s*SELECT\s+\*\s+FROM\s+((?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*))?)(?:\s+(?:AS\s+)?[A-Za-z_][\w$]*)?(?=\s*(?:WHERE|ORDER\s+BY|GROUP\s+BY|HAVING|LIMIT|OFFSET|FOR|;|$))/i
  );
  if (!match) return null;
  const rest = String(query).slice(match.index + match[0].length);
  const withoutTrailingTerminator = rest.replace(/;+\s*$/, '');
  if (/\b(?:JOIN|UNION|INTERSECT|EXCEPT)\b|,|;/.test(withoutTrailingTerminator)) return null;
  return match[1].split('.').map((part) => part.replace(/^["`]|["`]$/g, '')).join('.');
};

export const extractSelectedQuery = (query, selectionStart, selectionEnd) => {
  const source = String(query || '');
  const start = Number.isInteger(selectionStart) ? selectionStart : 0;
  const end = Number.isInteger(selectionEnd) ? selectionEnd : start;
  const selectedText = source.slice(Math.min(start, end), Math.max(start, end));
  if (!selectedText.trim()) return { query: source, isSelection: false };
  return { query: selectedText.trim(), isSelection: true };
};

const stripSqlCommentsAndQuotedLiterals = (sql) => {
  let stripped = '';
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
        stripped += ' ';
      }
      continue;
    }

    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (quote) {
      if (char === quote && next === quote) {
        stripped += '  ';
        index += 1;
        continue;
      }
      if (char === '\\' && quote === '\'' && next) {
        stripped += '  ';
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      stripped += ' ';
      continue;
    }

    if (char === '-' && next === '-') {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      index += 1;
      continue;
    }
    if (char === '$') {
      const delimiter = sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0];
      if (delimiter) {
        const closingIndex = sql.indexOf(delimiter, index + delimiter.length);
        const endIndex = closingIndex === -1 ? sql.length : closingIndex + delimiter.length;
        stripped += ' ';
        index = endIndex - 1;
        continue;
      }
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      stripped += ' ';
      continue;
    }
    stripped += char;
  }
  return stripped;
};

export const isReadOnlyQueryForAnalysis = (query) => {
  const sql = stripSqlCommentsAndQuotedLiterals(String(query || '')).trim();
  const statement = sql.replace(/;+\s*$/, '').trim();
  if (!/^(?:SELECT|WITH)\b/i.test(statement) || statement.includes(';')) return false;
  if (/\b(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|DROP|CREATE|ALTER|TRUNCATE|RENAME|GRANT|REVOKE|CALL|EXEC|EXECUTE|LOCK|COPY|DO|VACUUM|ANALYZE|REFRESH|SET|RESET|INTO)\b/i.test(statement)) {
    return false;
  }
  return !/\bFOR\s+(?:(?:NO\s+KEY\s+)?UPDATE|(?:KEY\s+)?SHARE)\b/i.test(statement);
};

export const createIndentKeyHandler = (event, textarea, setValue) => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !textarea) return false;
  if (event.key !== 'Enter' && event.key !== 'Tab') return false;
  if (event.key === 'Enter' && event.shiftKey) return false;

  event.preventDefault();
  const { value, selectionStart, selectionEnd } = textarea;
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  const applyChange = (nextValue, nextStart, nextEnd = nextStart) => {
    setValue(nextValue);
    window.setTimeout(() => {
      textarea.focus();
      textarea.setSelectionRange(nextStart, nextEnd);
    }, 0);
  };

  if (event.key === 'Tab') {
    if (!event.shiftKey && selectionStart === selectionEnd) {
      const nextValue = `${before}  ${after}`;
      const cursor = selectionStart + 2;
      applyChange(nextValue, cursor);
      return true;
    }

    const firstLineStart = value.lastIndexOf('\n', selectionStart - 1) + 1;
    let lastSelectedIndex = selectionEnd > selectionStart ? selectionEnd - 1 : selectionStart;
    if (value[lastSelectedIndex] === '\n' && lastSelectedIndex > firstLineStart) lastSelectedIndex -= 1;
    const lastLineStart = value.lastIndexOf('\n', lastSelectedIndex) + 1;
    const blockEndIndex = value.indexOf('\n', lastLineStart);
    const blockEnd = blockEndIndex === -1 ? value.length : blockEndIndex;
    const lines = value.slice(firstLineStart, blockEnd).split('\n');
    const changes = [];
    let lineStart = firstLineStart;

    const nextLines = lines.map((line) => {
      let updatedLine;
      let delta;
      if (event.shiftKey) {
        const leadingIndent = line.match(/^(?: {1,2}|\t)/)?.[0] || '';
        updatedLine = line.slice(leadingIndent.length);
        delta = -leadingIndent.length;
      } else {
        updatedLine = `  ${line}`;
        delta = 2;
      }
      changes.push({ lineStart, delta });
      lineStart += line.length + 1;
      return updatedLine;
    });

    const shiftAt = (offset) => changes.reduce(
      (shift, change) => shift + (change.lineStart <= offset ? change.delta : 0),
      0,
    );
    const nextValue = `${value.slice(0, firstLineStart)}${nextLines.join('\n')}${value.slice(blockEnd)}`;
    let nextStart = selectionStart + shiftAt(selectionStart);
    let nextEnd = selectionEnd + shiftAt(selectionEnd);
    if (selectionStart === selectionEnd) {
      nextStart = Math.max(firstLineStart, nextStart);
      nextEnd = nextStart;
    }
    applyChange(nextValue, nextStart, nextEnd);
    return true;
  }

  const currentLine = before.slice(before.lastIndexOf('\n') + 1);
  const indent = currentLine.match(/^[\t ]*/)?.[0] || '';
  const trimmed = currentLine.trimEnd();
  const opensBlock = /(?:\(|\[|\{)\s*$/.test(trimmed)
    || /\b(?:BEGIN|THEN|ELSE|LOOP|CASE|DO)\s*$/i.test(trimmed);
  const closesNext = /^\s*(?:[)\]}]|(?:END|ELSE|WHEN)\b)/i.test(after);
  const closesCurrent = /^(?:[)\]}]|END(?:\s+(?:IF|LOOP|CASE))?\b)/i.test(currentLine.trimStart());
  const reducedIndent = indent.endsWith('\t') ? indent.slice(0, -1) : indent.slice(0, Math.max(0, indent.length - 2));
  const nextIndent = opensBlock ? `${indent}  ` : closesNext || closesCurrent ? reducedIndent : indent;
  const inserted = `\n${nextIndent}`;
  applyChange(`${before}${inserted}${after}`, selectionStart + inserted.length);
  return true;
};

const FORMATTER_LANGUAGES = {
  mysql: 'mysql',
  mariadb: 'mariadb',
  postgresql: 'postgresql',
  postgres: 'postgresql',
  oracle: 'plsql',
  sqlite: 'sqlite',
  mssql: 'transactsql',
  sqlserver: 'transactsql',
};

const getFormatterLanguage = (databaseType) => FORMATTER_LANGUAGES[String(databaseType || '').toLowerCase()] || 'sql';

export const formatSql = (sql, databaseType) => {
  const source = String(sql || '').trim();
  if (!source) return '';
  return formatSqlText(source, {
    language: getFormatterLanguage(databaseType),
    tabWidth: 2,
    keywordCase: 'upper',
    expressionWidth: 80,
  });
};

export const formatPastedSql = (sql, databaseType) => {
  const source = String(sql || '');
  if (!source.trim() || /[\r\n]/.test(source)) return source;
  const formatted = formatSql(source, databaseType);
  return formatted.includes('\n') ? formatted : source;
};

export const findTextMatches = (text, searchText, caseSensitive = false) => {
  const source = String(text || '');
  const search = String(searchText || '');
  if (!search) return [];

  const haystack = caseSensitive ? source : source.toLowerCase();
  const needle = caseSensitive ? search : search.toLowerCase();
  const matches = [];
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    matches.push({ index });
    index += needle.length;
  }
  return matches;
};

export const replaceAllQueryText = (text, searchText, replacementText, caseSensitive = false) => {
  const source = String(text || '');
  const search = String(searchText || '');
  const replacement = String(replacementText || '');
  const matches = findTextMatches(source, search, caseSensitive);
  if (matches.length === 0) return { value: source, count: 0 };

  let value = '';
  let cursor = 0;
  matches.forEach(({ index }) => {
    value += `${source.slice(cursor, index)}${replacement}`;
    cursor = index + search.length;
  });
  return {
    value: `${value}${source.slice(cursor)}`,
    count: matches.length,
  };
};
