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

export const createIndentKeyHandler = (event, textarea, setValue) => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !textarea) return false;
  if (event.key !== 'Enter' && event.key !== 'Tab') return false;
  if (event.key === 'Enter' && event.shiftKey) return false;

  event.preventDefault();
  const { value, selectionStart, selectionEnd } = textarea;
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  let inserted;

  if (event.key === 'Tab') {
    inserted = '  ';
  } else {
    const currentLine = before.slice(before.lastIndexOf('\n') + 1);
    const indent = currentLine.match(/^\s*/)?.[0] || '';
    const trimmed = currentLine.trimEnd();
    const opensBlock = /(?:\(|\[|\{)\s*$/.test(trimmed)
      || /\b(?:BEGIN|THEN|LOOP|CASE)\s*$/i.test(trimmed);
    const closingNext = /^\s*[)\]}]/.test(after);
    const nextIndent = closingNext && opensBlock ? indent : closingNext && indent.length >= 2
      ? indent.slice(0, -2)
      : opensBlock ? `${indent}  ` : indent;
    inserted = `\n${nextIndent}`;
  }

  const nextValue = `${before}${inserted}${after}`;
  setValue(nextValue);
  window.setTimeout(() => {
    textarea.focus();
    const cursor = selectionStart + inserted.length;
    textarea.setSelectionRange(cursor, cursor);
  }, 0);
  return true;
};

const tokenizeSql = (sql) => {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const start = i;
    const char = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(char)) {
      while (i < sql.length && /\s/.test(sql[i])) i += 1;
      tokens.push({ type: 'space', value: sql.slice(start, i) });
      continue;
    }
    if ((char === '-' && next === '-') || char === '#') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      tokens.push({ type: 'comment', value: sql.slice(start, i) });
      continue;
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      tokens.push({ type: 'comment', value: sql.slice(start, i) });
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '\\' && i + 1 < sql.length) {
          i += 2;
        } else if (sql[i] === char && sql[i + 1] === char) {
          i += 2;
        } else if (sql[i] === char) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      tokens.push({ type: 'quoted', value: sql.slice(start, i) });
      continue;
    }
    const word = sql.slice(i).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) {
      i += word.length;
      tokens.push({ type: 'word', value: word });
      continue;
    }
    const operator = sql.slice(i).match(/^(?:<=>|->>|<=|>=|<>|!=|:=|::|\|\||&&|->)/)?.[0];
    if (operator) {
      i += operator.length;
      tokens.push({ type: 'symbol', value: operator });
      continue;
    }
    i += 1;
    tokens.push({ type: 'symbol', value: char });
  }
  return tokens;
};

export const formatSql = (sql) => {
  const tokens = tokenizeSql(String(sql || '').trim());
  const lines = [];
  let line = '';
  let depth = 0;
  let clause = '';
  let nextLineIndent = 0;
  const flush = () => {
    const text = line.trim();
    if (text) lines.push(`${'  '.repeat(nextLineIndent)}${text}`);
    line = '';
    nextLineIndent = 0;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'space') {
      if (line && !line.endsWith(' ')) line += ' ';
      continue;
    }
    if (token.type === 'comment') {
      if (line && !line.endsWith(' ')) line += ' ';
      line += token.value;
      if (token.value.startsWith('--') || token.value.startsWith('#')) flush();
      continue;
    }

    const upper = token.type === 'word' ? token.value.toUpperCase() : '';
    const nextWord = tokens.slice(i + 1).find((candidate) => candidate.type !== 'space');
    const nextUpper = nextWord?.type === 'word' ? nextWord.value.toUpperCase() : '';
    const compound = ['GROUP', 'ORDER'].includes(upper) && nextUpper === 'BY'
      ? `${upper} BY`
      : ['LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS'].includes(upper) && nextUpper === 'JOIN'
        ? `${upper} JOIN`
        : upper === 'DELETE' && nextUpper === 'FROM'
          ? 'DELETE FROM'
          : upper === 'INSERT' && nextUpper === 'INTO'
            ? 'INSERT INTO'
            : upper;

    if (token.type === 'word' && depth === 0) {
      const topLevelBreaks = ['SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT', 'OFFSET', 'UNION', 'RETURNING', 'VALUES', 'SET', 'INSERT INTO', 'UPDATE', 'DELETE FROM', 'CREATE', 'ALTER', 'DROP'];
      const joinBreaks = ['JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'OUTER JOIN', 'FULL JOIN', 'CROSS JOIN', 'ON', 'AND', 'OR'];
      if ((topLevelBreaks.includes(compound) || joinBreaks.includes(compound)) && line.trim()) {
        flush();
        if (joinBreaks.includes(compound)) nextLineIndent = 1;
      }
      if (['SELECT', 'VALUES', 'SET', 'WHERE', 'ON'].includes(compound)) clause = compound;
      if (['GROUP BY', 'ORDER BY', 'LIMIT', 'OFFSET', 'RETURNING', 'FROM'].includes(compound)) clause = '';
    }

    if (token.value === '(') depth += 1;
    if (token.value === ')') depth = Math.max(0, depth - 1);
    if (token.value === ',' && depth === 0 && ['SELECT', 'VALUES', 'SET'].includes(clause)) {
      line = `${line.trimEnd()},`;
      flush();
      nextLineIndent = 1;
      continue;
    }
    if (token.value === ';') {
      line = `${line.trimEnd()};`;
      flush();
      clause = '';
      continue;
    }
    if (line && !line.endsWith(' ') && ![')', ',', '.'].includes(token.value) && !['.', ')'].includes(line.slice(-1))) {
      line += ' ';
    }
    if (token.value === ',' || token.value === '.' || token.value === ')') line = line.trimEnd();
    line += token.value;
  }

  flush();
  return lines.join('\n');
};
