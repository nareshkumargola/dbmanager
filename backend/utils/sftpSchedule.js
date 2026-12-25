const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const getZonedParts = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
};

const validateTimeZone = (timeZone) => {
  const normalized = String(timeZone || '').trim();
  if (!normalized || normalized.length > 80) throw new Error('Choose a valid IANA timezone.');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: normalized });
  } catch {
    throw new Error('Choose a valid IANA timezone.');
  }
  return normalized;
};

const validateScheduleInput = (input) => {
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('Schedule name must be between 1 and 80 characters.');
  if (!['daily', 'weekly', 'monthly'].includes(input.frequency)) {
    throw new Error('Choose a daily, weekly, or monthly schedule.');
  }
  if (!TIME_PATTERN.test(String(input.time || ''))) throw new Error('Choose a valid 24-hour run time.');
  const timeZone = validateTimeZone(input.timeZone);
  let dayOfWeek = null;
  let dayOfMonth = null;
  if (input.frequency === 'weekly') {
    dayOfWeek = Number(input.dayOfWeek);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      throw new Error('Choose a valid day of the week.');
    }
  }
  if (input.frequency === 'monthly') {
    dayOfMonth = Number(input.dayOfMonth);
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 28) {
      throw new Error('Choose a day from 1 to 28 for monthly schedules.');
    }
  }
  const databaseName = String(input.databaseName || '').trim();
  if (!databaseName || databaseName.length > 128 || /[\0-\x1f\x7f]/.test(databaseName)) {
    throw new Error('Choose a valid database name.');
  }
  return {
    name,
    databaseName,
    frequency: input.frequency,
    dayOfWeek,
    dayOfMonth,
    time: input.time,
    timeZone,
    notifyOnCompletion: input.notifyOnCompletion !== false,
  };
};

const localDateMatches = (dateParts, schedule, weekday) => {
  if (schedule.frequency === 'weekly') return weekday === schedule.dayOfWeek;
  if (schedule.frequency === 'monthly') return dateParts.day === schedule.dayOfMonth;
  return true;
};

const localTimeToUtc = (year, month, day, hour, minute, timeZone) => {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = targetAsUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const local = getZonedParts(new Date(candidate), timeZone);
    const observedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    const correction = targetAsUtc - observedAsUtc;
    if (correction === 0) break;
    candidate += correction;
  }
  const result = new Date(candidate);
  const verified = getZonedParts(result, timeZone);
  if (
    verified.year !== year
    || verified.month !== month
    || verified.day !== day
    || verified.hour !== hour
    || verified.minute !== minute
  ) return null;
  return result;
};

const nextScheduleRun = (schedule, after = new Date()) => {
  const timeZone = validateTimeZone(schedule.timeZone);
  const [hour, minute] = schedule.time.split(':').map(Number);
  const today = getZonedParts(after, timeZone);
  const startDay = Date.UTC(today.year, today.month - 1, today.day);
  for (let offset = 0; offset <= 370; offset += 1) {
    const day = new Date(startDay + offset * 24 * 60 * 60 * 1000);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const dayOfMonth = day.getUTCDate();
    const dateParts = { year, month, day: dayOfMonth };
    if (!localDateMatches(dateParts, schedule, day.getUTCDay())) continue;
    const candidate = localTimeToUtc(year, month, dayOfMonth, hour, minute, timeZone);
    if (candidate && candidate > after) return candidate;
  }
  throw new Error('Could not calculate the next scheduled backup time.');
};

module.exports = { nextScheduleRun, validateScheduleInput, validateTimeZone };
