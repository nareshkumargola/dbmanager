// Helpers shared by the change log readers.

const MAX_JSON = 16 * 1024;
const MAX_STATEMENT = 8000;

// Operation for a SQL statement
const classifySql = (sql) => {
  const upper = String(sql || '').replace(/\/\*[\s\S]*?\*\//g, '').trim().toUpperCase();
  if (/^(CREATE|ALTER|DROP|RENAME)\s+USER\b|^(GRANT|REVOKE|SET\s+PASSWORD|FLUSH)\b/.test(upper)) return 'OTHER';
  if (/^(INSERT|REPLACE|LOAD\s+DATA)\b/.test(upper)) return 'INSERT';
  if (/^UPDATE\b/.test(upper)) return 'UPDATE';
  if (/^DELETE\b/.test(upper)) return 'DELETE';
  if (/^(CALL|EXEC|EXECUTE)\b/.test(upper)) return 'SP';
  if (/^(CREATE|ALTER|DROP|TRUNCATE|RENAME|COMMENT)\b/.test(upper)) return 'DDL';
  return 'OTHER';
};

const unquote = (name) => String(name || '').replace(/[`"[\]]/g, '');

// Database and table a SQL statement works on, as far as the text shows
const sqlTarget = (sql) => {
  const clean = String(sql || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
  const patterns = [
    /^(?:INSERT|REPLACE)\s+(?:LOW_PRIORITY\s+|DELAYED\s+|HIGH_PRIORITY\s+|IGNORE\s+)*(?:INTO\s+)?([`"\w$.]+)/i,
    /^UPDATE\s+(?:LOW_PRIORITY\s+|IGNORE\s+)*([`"\w$.]+)/i,
    /^DELETE\s+(?:LOW_PRIORITY\s+|QUICK\s+|IGNORE\s+)*FROM\s+([`"\w$.]+)/i,
    /^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\s+(?:TEMPORARY\s+)?(?:TABLE|VIEW|INDEX\s+[`"\w$]+\s+ON|PROCEDURE|FUNCTION|TRIGGER|EVENT|SEQUENCE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([`"\w$.]+)/i,
    /^(?:CREATE|ALTER|DROP)\s+(?:DATABASE|SCHEMA)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([`"\w$]+)/i,
    /^(?:CALL|EXEC|EXECUTE)\s+([`"\w$.]+)/i,
  ];
  for (let i = 0; i < patterns.length; i += 1) {
    const match = clean.match(patterns[i]);
    if (!match) continue;
    const name = unquote(match[1]);
    if (i === 4) return { database: name, table: '' };
    const parts = name.split('.');
    return parts.length > 1 ? { database: parts[parts.length - 2], table: parts[parts.length - 1] } : { database: '', table: name };
  }
  return { database: '', table: '' };
};

// Mongo shell command run from the query editor, such as db.orders.insertOne({...})
const MONGO_METHODS = {
  INSERT: ['insert', 'insertOne', 'insertMany'],
  UPDATE: ['update', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace', 'findAndModify'],
  DELETE: ['remove', 'deleteOne', 'deleteMany', 'findOneAndDelete'],
  DDL: ['drop', 'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'renameCollection'],
};
const mongoCommand = (text) => {
  const clean = String(text || '').trim();
  const db = clean.match(/^db\.(dropDatabase|createCollection)\(\s*(?:['"]([^'"]+)['"])?/);
  if (db) return { eventType: 'DDL', table: db[2] || '' };
  const match = clean.match(/^db\.(?:getCollection\(\s*['"]([^'"]+)['"]\s*\)|([\w-]+))\.(\w+)\s*\(/);
  if (!match) return null;
  const method = match[3];
  const eventType = Object.keys(MONGO_METHODS).find((type) => MONGO_METHODS[type].includes(method));
  return eventType ? { eventType, table: match[1] || match[2] } : null;
};

const shorten = (text, max = MAX_STATEMENT) => {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
};

// Turns driver values (ObjectId, Long, Binary, Date) into plain JSON, and keeps big documents small.
// Keys starting with $ are stored with a full-width dollar so MongoDB accepts them.
const toPlain = (value, depth = 0) => {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 12) return '…';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => toPlain(item, depth + 1));
  if (typeof value === 'object') {
    const bsonType = value._bsontype;
    if (bsonType === 'ObjectId' || bsonType === 'ObjectID') return `ObjectId("${value.toHexString()}")`;
    if (bsonType === 'Long' || bsonType === 'Decimal128' || bsonType === 'Double' || bsonType === 'Int32') return value.toString();
    if (bsonType === 'Timestamp') return `Timestamp(${value.high ?? value.t}, ${value.low ?? value.i})`;
    if (bsonType === 'Binary') return `<binary ${value.length?.() ?? value.buffer?.length ?? 0} bytes>`;
    if (bsonType === 'UUID') return `UUID("${value.toHexString?.() || value.toString()}")`;
    if (bsonType) return String(value);
    if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key.startsWith('$') ? `＄${key.slice(1)}` : key] = toPlain(item, depth + 1);
    }
    return out;
  }
  return value;
};

const compact = (value) => {
  if (value === null || value === undefined) return null;
  const plain = toPlain(value);
  const json = JSON.stringify(plain);
  if (json && json.length > MAX_JSON) return { _truncated: true, preview: `${json.slice(0, 4000)}…` };
  return plain;
};

const formatBytes = (bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return null;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
};

const formatDuration = (seconds) => {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return null;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${Math.round(s)} s`;
};

// Bytes per minute between two readings of a growing counter
const ratePerMinute = (previous, current) => {
  if (!previous || !current) return null;
  const seconds = (current.at - previous.at) / 1000;
  const bytes = current.bytes - previous.bytes;
  if (!(seconds >= 5) || !(bytes >= 0)) return null;
  return (bytes / seconds) * 60;
};

const plural = (n, word) => `${Number(n).toLocaleString('en-IN')} ${word}${Number(n) === 1 ? '' : 's'}`;

module.exports = { mongoCommand, classifySql, sqlTarget, shorten, toPlain, compact, formatBytes, formatDuration, ratePerMinute, plural, unquote };
