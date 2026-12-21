const TABLE_PAGE_SIZES = Object.freeze([250, 500, 1000]);

const invalidPagination = (message) => Object.assign(new Error(message), { statusCode: 400 });

const parseTablePagination = (query = {}) => {
  const limit = query.limit === undefined ? 250 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);

  if (!TABLE_PAGE_SIZES.includes(limit)) {
    throw invalidPagination(`Limit must be one of: ${TABLE_PAGE_SIZES.join(', ')}.`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw invalidPagination('Offset must be a non-negative safe integer.');
  }

  return { limit, offset };
};

const buildTablePage = (rows, limit, offset) => {
  const pageRows = rows.slice(0, limit);
  return {
    rows: pageRows,
    pagination: {
      limit,
      offset,
      hasMore: rows.length > limit,
      nextOffset: offset + pageRows.length,
    },
  };
};

const quoteSqlIdentifier = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;

const quoteQualifiedSqlIdentifier = (identifier) => {
  const parts = String(identifier).split('.');
  if (parts.some((part) => !part)) {
    throw invalidPagination('Table name is invalid.');
  }
  return parts.map(quoteSqlIdentifier).join('.');
};

const quoteMySqlIdentifier = (identifier) => `\`${String(identifier).replace(/`/g, '``')}\``;

module.exports = {
  TABLE_PAGE_SIZES,
  parseTablePagination,
  buildTablePage,
  quoteSqlIdentifier,
  quoteQualifiedSqlIdentifier,
  quoteMySqlIdentifier,
};
