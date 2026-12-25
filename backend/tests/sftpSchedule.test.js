const test = require('node:test');
const assert = require('node:assert/strict');
const sftpRoutes = require('../routes/sftpRoutes');
const { adminOnly } = require('../middlewares/authMiddleware');
const { nextScheduleRun, validateScheduleInput } = require('../utils/sftpSchedule');

const daily = {
  name: 'Nightly',
  databaseName: 'production',
  frequency: 'daily',
  time: '02:30',
  timeZone: 'America/New_York',
};

test('validates daily, weekly, and monthly scheduled backup fields', () => {
  assert.deepEqual(validateScheduleInput(daily), {
    ...daily,
    dayOfWeek: null,
    dayOfMonth: null,
    notifyOnCompletion: true,
  });
  assert.equal(validateScheduleInput({ ...daily, frequency: 'weekly', dayOfWeek: '1' }).dayOfWeek, 1);
  assert.equal(validateScheduleInput({ ...daily, frequency: 'monthly', dayOfMonth: '28' }).dayOfMonth, 28);
  assert.throws(() => validateScheduleInput({ ...daily, time: '25:00' }));
  assert.throws(() => validateScheduleInput({ ...daily, timeZone: 'Not/A_Timezone' }));
  assert.throws(() => validateScheduleInput({ ...daily, frequency: 'weekly', dayOfWeek: 7 }));
  assert.throws(() => validateScheduleInput({ ...daily, frequency: 'monthly', dayOfMonth: 29 }));
});

test('calculates next daily runs in the selected timezone and advances after the current run', () => {
  const first = nextScheduleRun(daily, new Date('2026-12-21T06:00:00.000Z'));
  assert.equal(first.toISOString(), '2026-12-21T07:30:00.000Z');

  const following = nextScheduleRun(daily, first);
  assert.equal(following.toISOString(), '2026-12-22T07:30:00.000Z');
});

test('weekly and monthly schedules honor their selected local calendar date', () => {
  const weekly = nextScheduleRun(
    { ...daily, frequency: 'weekly', dayOfWeek: 1 },
    new Date('2026-12-21T08:00:00.000Z'),
  );
  assert.equal(weekly.toISOString(), '2026-12-28T07:30:00.000Z');

  const monthly = nextScheduleRun(
    { ...daily, frequency: 'monthly', dayOfMonth: 5, timeZone: 'UTC' },
    new Date('2026-12-21T00:00:00.000Z'),
  );
  assert.equal(monthly.toISOString(), '2027-01-05T02:30:00.000Z');
});

test('daily run skips a nonexistent local time during a daylight-saving transition', () => {
  const next = nextScheduleRun(
    { ...daily, time: '02:30' },
    new Date('2026-03-08T05:00:00.000Z'),
  );
  assert.equal(next.toISOString(), '2026-03-09T06:30:00.000Z');
});

test('scheduled backup API endpoints require administrator access', () => {
  const handlersFor = (method, routePath) => {
    const layer = sftpRoutes.stack.find(item => item.route?.path === routePath && item.route.methods[method]);
    return layer?.route.stack.map(item => item.handle) || [];
  };

  for (const [method, routePath] of [
    ['get', '/schedules'],
    ['post', '/schedules'],
    ['put', '/schedules/:id'],
    ['patch', '/schedules/:id/status'],
    ['delete', '/schedules/:id'],
    ['post', '/schedules/:id/run'],
    ['get', '/schedules/:id/runs'],
  ]) {
    assert.ok(handlersFor(method, routePath).includes(adminOnly), `${method.toUpperCase()} ${routePath} requires admin`);
  }
});
