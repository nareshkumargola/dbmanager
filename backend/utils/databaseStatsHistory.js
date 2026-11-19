const DatabaseStatSnapshot = require('../models/databaseStatSnapshotModel');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// A page visit adds a point at most this often; the background adds one an hour
const VISIT_GAP_MS = 15 * MINUTE;
const BACKGROUND_GAP_MS = HOUR;

const toNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const valuesOf = (stats) => ({
  sizeMB: toNumber(stats.sizeMB),
  totalTables: toNumber(stats.totalTables),
  activeConnections: toNumber(stats.activeConnections),
  triggers: toNumber(stats.triggers),
});

/**
 * Saves the current card numbers, unless a point for this database was saved within `minGapMs`.
 * Returns true when a point was written.
 */
const recordStatsSnapshot = async ({ connectionId, database, stats, minGapMs = VISIT_GAP_MS, now = new Date() }) => {
  const key = { connection: connectionId, database: database || '' };
  const latest = await DatabaseStatSnapshot.findOne(key).sort({ createdAt: -1 }).select('createdAt').lean();
  if (latest && now - latest.createdAt < minGapMs) return false;
  await DatabaseStatSnapshot.create({ ...key, ...valuesOf(stats), createdAt: now });
  return true;
};

// One baseline for a metric: the value then, when "then" was, and how many hours ago
const baselineAt = (now) => (snapshot, field) => (snapshot && snapshot[field] !== null && snapshot[field] !== undefined
  ? { value: snapshot[field], at: snapshot.createdAt, ageHours: Math.round(((now - snapshot.createdAt) / HOUR) * 10) / 10 }
  : null);

/**
 * What the cards compare against:
 * - size, tables and triggers: the point closest to a week ago (or, with less history, the oldest
 *   point at least a day old);
 * - active connections: the point closest to an hour ago (between 30 minutes and 3 hours old).
 * Each is { value, at } or null when there is no history yet. `since` is when tracking began.
 */
const getStatsTrends = async ({ connectionId, database, now = new Date() }) => {
  const key = { connection: connectionId, database: database || '' };
  const newestBefore = (time) => DatabaseStatSnapshot.findOne({ ...key, createdAt: { $lte: time } }).sort({ createdAt: -1 }).lean();

  const [weekAgo, oldest, hourAgo] = await Promise.all([
    newestBefore(new Date(now - 7 * DAY)),
    DatabaseStatSnapshot.findOne(key).sort({ createdAt: 1 }).lean(),
    newestBefore(new Date(now - 30 * MINUTE)),
  ]);

  let week = weekAgo;
  if (!week && oldest && now - oldest.createdAt >= DAY) week = oldest;
  const hour = hourAgo && now - hourAgo.createdAt <= 3 * HOUR ? hourAgo : null;
  const baseline = baselineAt(now);

  return {
    since: oldest ? oldest.createdAt : null,
    sizeMB: baseline(week, 'sizeMB'),
    totalTables: baseline(week, 'totalTables'),
    triggers: baseline(week, 'triggers'),
    activeConnections: baseline(hour, 'activeConnections'),
  };
};

module.exports = { recordStatsSnapshot, getStatsTrends, VISIT_GAP_MS, BACKGROUND_GAP_MS };
