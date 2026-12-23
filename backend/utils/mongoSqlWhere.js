const tokenize = (input) => {
  const tokens = [];
  let index = 0;
  while (index < input.length) {
    const char = input[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '\'' || char === '"' || char === '`') {
      const quote = char;
      let value = '';
      index += 1;
      let closed = false;
      while (index < input.length) {
        if (input[index] === '\\' && index + 1 < input.length) {
          value += input[index + 1];
          index += 2;
        } else if (input[index] === quote && input[index + 1] === quote) {
          value += quote;
          index += 2;
        } else if (input[index] === quote) {
          index += 1;
          closed = true;
          break;
        } else {
          value += input[index];
          index += 1;
        }
      }
      if (!closed) throw new Error('Unclosed quote in WHERE condition.');
      tokens.push({ type: quote === '`' ? 'identifier' : quote === '"' ? 'quoted' : 'literal', value });
      continue;
    }

    const operator = input.slice(index).match(/^(?:>=|<=|<>|!=|=|>|<)/)?.[0];
    if (operator) {
      tokens.push({ type: 'operator', value: operator });
      index += operator.length;
      continue;
    }
    if ('(),'.includes(char)) {
      tokens.push({ type: char, value: char });
      index += 1;
      continue;
    }

    const number = input.slice(index).match(/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i)?.[0];
    if (number) {
      tokens.push({ type: 'number', value: Number(number) });
      index += number.length;
      continue;
    }

    const word = input.slice(index).match(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/)?.[0];
    if (!word) throw new Error(`Unsupported token "${char}" in WHERE condition.`);
    tokens.push({ type: 'word', value: word });
    index += word.length;
  }
  return tokens;
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const combine = (operator, filters) => {
  if (filters.length === 1) return filters[0];
  return { [operator]: filters };
};

const parseFilter = (tokens) => {
  let position = 0;
  const peek = () => tokens[position];
  const consumeWord = (expected) => {
    if (peek()?.type === 'word' && peek().value.toUpperCase() === expected) {
      position += 1;
      return true;
    }
    return false;
  };
  const parseValue = () => {
    const token = peek();
    if (!token || ['(', ')', ',', 'operator'].includes(token.type)) {
      throw new Error('Expected a value in WHERE condition.');
    }
    position += 1;
    if (['literal', 'quoted', 'number'].includes(token.type)) return token.value;
    if (token.type === 'word') {
      const upper = token.value.toUpperCase();
      if (upper === 'TRUE') return true;
      if (upper === 'FALSE') return false;
      if (upper === 'NULL') return null;
      if (['AND', 'OR', 'LIKE', 'IN', 'IS', 'NOT'].includes(upper)) {
        throw new Error(`Expected a value before ${upper}.`);
      }
      return token.value;
    }
    throw new Error('Expected a value in WHERE condition.');
  };
  const parseField = () => {
    const token = peek();
    if (!token || !['word', 'identifier', 'quoted'].includes(token.type)
      || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(token.value)) {
      throw new Error('Expected a valid field name in WHERE condition.');
    }
    position += 1;
    return token.value;
  };

  const parsePredicate = () => {
    if (peek()?.type === '(') {
      position += 1;
      const nested = parseOr();
      if (peek()?.type !== ')') throw new Error('Missing closing parenthesis in WHERE condition.');
      position += 1;
      return nested;
    }

    const field = parseField();
    let negated = consumeWord('NOT');
    if (consumeWord('IS')) {
      const isNot = consumeWord('NOT');
      if (!consumeWord('NULL')) throw new Error('Only IS NULL and IS NOT NULL are supported.');
      return { [field]: isNot ? { $ne: null } : null };
    }
    if (consumeWord('IN')) {
      if (peek()?.type !== '(') throw new Error('IN requires a parenthesized value list.');
      position += 1;
      const values = [parseValue()];
      while (peek()?.type === ',') {
        position += 1;
        values.push(parseValue());
      }
      if (peek()?.type !== ')') throw new Error('Missing closing parenthesis in IN condition.');
      position += 1;
      return { [field]: { [negated ? '$nin' : '$in']: values } };
    }

    if (consumeWord('LIKE')) {
      const value = parseValue();
      if (typeof value !== 'string') throw new Error('LIKE requires a string value.');
      const pattern = `^${escapeRegex(value).replace(/%/g, '.*').replace(/_/g, '.')}$`;
      return {
        [field]: negated
          ? { $not: { $regex: pattern, $options: 'i' } }
          : { $regex: pattern, $options: 'i' },
      };
    }
    if (negated) throw new Error('NOT must be followed by IN or LIKE.');

    const operator = peek();
    if (operator?.type !== 'operator') throw new Error('Expected a comparison operator in WHERE condition.');
    position += 1;
    const value = parseValue();
    const mongoOperator = {
      '=': null,
      '!=': '$ne',
      '<>': '$ne',
      '>': '$gt',
      '>=': '$gte',
      '<': '$lt',
      '<=': '$lte',
    }[operator.value];
    if (mongoOperator === null) return { [field]: value };
    return { [field]: { [mongoOperator]: value } };
  };

  const parseAnd = () => {
    const filters = [parsePredicate()];
    while (consumeWord('AND')) filters.push(parsePredicate());
    return combine('$and', filters);
  };
  const parseOr = () => {
    const filters = [parseAnd()];
    while (consumeWord('OR')) filters.push(parseAnd());
    return combine('$or', filters);
  };

  const filter = parseOr();
  if (position !== tokens.length) throw new Error('Unsupported or incomplete WHERE condition.');
  return filter;
};

const parseMongoSqlWhere = (whereClause) => {
  const source = String(whereClause || '').trim().replace(/;+\s*$/, '');
  if (!source) throw new Error('WHERE condition cannot be empty.');
  if (source.startsWith('{')) {
    const filter = JSON.parse(source);
    if (!filter || Array.isArray(filter) || typeof filter !== 'object') {
      throw new Error('JSON WHERE condition must be an object.');
    }
    return filter;
  }
  return parseFilter(tokenize(source));
};

module.exports = { parseMongoSqlWhere };
