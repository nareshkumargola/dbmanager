// Oracle object lookups for the database dashboard.
// - Paging uses ROWNUM, which works on Oracle 11g as well (OFFSET ... FETCH needs 12c).
// - Tables in the recycle bin (BIN$...) are left out.
// - Each count is read on its own, so one refused query does not fail the page.

const field = (row, name) => row?.[name] ?? row?.[name.toLowerCase()];

/** Wraps an ordered query so only rows offset+1 .. offset+limit come back (works on 11g). */
const paged = (innerSql, offset, limit) => {
  const from = Math.max(0, Math.floor(Number(offset) || 0));
  const size = Math.max(1, Math.floor(Number(limit) || 50));
  return `SELECT * FROM (SELECT q.*, ROWNUM AS rn__ FROM (${innerSql}) q WHERE ROWNUM <= ${from + size}) WHERE rn__ > ${from}`;
};

const tryCount = async (conn, sql) => {
  try {
    const result = await conn.execute(sql);
    return Number(field(result.rows[0], 'N')) || 0;
  } catch (err) {
    console.warn('Oracle count skipped:', err.message);
    return 0;
  }
};

const objectCounts = async (conn) => {
  const counts = { totalTables: 0, views: 0, procedures: 0, functions: 0, triggers: 0, indexes: 0, constraints: 0 };
  try {
    const result = await conn.execute(`
      SELECT object_type, COUNT(*) AS n FROM user_objects
      WHERE object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'INDEX')
        AND object_name NOT LIKE 'BIN$%'
      GROUP BY object_type`);
    result.rows.forEach((row) => {
      const type = field(row, 'OBJECT_TYPE');
      const n = Number(field(row, 'N')) || 0;
      if (type === 'TABLE') counts.totalTables = n;
      if (type === 'VIEW' || type === 'MATERIALIZED VIEW') counts.views += n;
      if (type === 'PROCEDURE') counts.procedures = n;
      if (type === 'FUNCTION') counts.functions = n;
      if (type === 'TRIGGER') counts.triggers = n;
      if (type === 'INDEX') counts.indexes = n;
    });
  } catch (err) {
    console.warn('Oracle object counts skipped:', err.message);
  }
  counts.constraints = await tryCount(conn, "SELECT COUNT(*) AS n FROM user_constraints WHERE table_name NOT LIKE 'BIN$%'");
  return counts;
};

const TABLE_SIZES = `
  WITH table_segments AS (
    SELECT table_name, table_name AS segment_name FROM user_tables
    UNION ALL
    SELECT table_name, partition_name AS segment_name FROM user_tab_partitions
    UNION ALL
    SELECT table_name, subpartition_name AS segment_name FROM user_tab_subpartitions
    UNION ALL
    SELECT table_name, segment_name FROM user_lobs WHERE segment_name IS NOT NULL
  ),
  table_sizes AS (
    SELECT ts.table_name, SUM(us.bytes) AS size_bytes
    FROM table_segments ts
    JOIN user_segments us ON us.segment_name = ts.segment_name
    GROUP BY ts.table_name
  )`;

/** The login's tables with estimated rows (from statistics) and size. order: 'name' or 'size'. */
const listTables = async (conn, { limit, offset, order = 'name', withSizes = true }) => {
  // The WITH clause stays at the top: older versions do not take it inside the paging subquery
  const sql = withSizes
    ? `${TABLE_SIZES}
       ${paged(`SELECT t.table_name, t.num_rows, NVL(s.size_bytes, 0) AS size_bytes
         FROM user_tables t LEFT JOIN table_sizes s ON s.table_name = t.table_name
         WHERE t.table_name NOT LIKE 'BIN$%'
         ORDER BY ${order === 'size' ? 'NVL(s.size_bytes, 0) DESC, t.table_name' : 't.table_name'}`, offset, limit)}`
    : paged("SELECT t.table_name, t.num_rows FROM user_tables t WHERE t.table_name NOT LIKE 'BIN$%' ORDER BY t.table_name", offset, limit);
  const result = await conn.execute(sql);
  return result.rows.map((row) => ({
    tableName: field(row, 'TABLE_NAME'),
    numRows: field(row, 'NUM_ROWS') ?? null,
    sizeBytes: withSizes ? Number(field(row, 'SIZE_BYTES') ?? 0) : null,
  }));
};

module.exports = { paged, objectCounts, listTables, field };
