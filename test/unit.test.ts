import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sealer } from '../src/seal.js';
import { HealthClient, HealthApiError, addDays, daysBetween, parseDate } from '../src/health-api.js';
import { fetchActivity, fetchExercises, fetchHeartRateIntraday, fetchSleep, fetchVitals, resolveRange } from '../src/tools.js';
import { createFakeGoogle } from './fake-google.js';

const SECRET = 'test-secret-that-is-at-least-32-chars-long';

test('sealer: round trip, purpose binding, tampering, expiry', () => {
  const s = new Sealer(SECRET);
  const v = s.seal('access', { a: 1, exp: 2_000_000_000 });
  assert.deepEqual(s.open('access', v, 1_000_000_000), { a: 1, exp: 2_000_000_000 });
  assert.equal(s.open('refresh', v), null, 'other purpose is refused');
  const tampered = v.slice(0, -2) + (v.endsWith('A') ? 'BB' : 'AA');
  assert.equal(s.open('access', tampered), null);
  assert.equal(s.open('access', v, 2_000_000_001), null, 'expired is refused');
  assert.equal(new Sealer(SECRET + 'x').open('access', v, 1), null, 'other key is refused');
  assert.throws(() => new Sealer('short'));
});

test('dates and ranges', () => {
  assert.deepEqual(parseDate('2026-03-09'), { year: 2026, month: 3, day: 9 });
  assert.throws(() => parseDate('2026-02-30'));
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(daysBetween('2026-02-27', '2026-03-01'), 2);
  assert.equal(resolveRange('2026-01-01', undefined).endExclusive, '2026-01-02');
  assert.equal(resolveRange('2026-01-01', '2026-01-31').days, 31);
  assert.throws(() => resolveRange('2026-01-01', '2026-02-01'), /maximum is 31/);
  assert.throws(() => resolveRange('2026-01-05', '2026-01-01'), /on or after/);
});

const client = (fetchFn: any) => new HealthClient({ accessToken: 'g-access-1', fetchFn, retryDelaysMs: [1, 1, 1] });

test('get_sleep shaping and filter', async () => {
  const g = createFakeGoogle();
  const out = await fetchSleep(client(g.fetchFn), '2026-01-01', '2026-01-02', true);
  const s = out.sessions[0] as any;
  assert.equal(s.wake_date, '2026-01-01');
  assert.equal(s.start, '2025-12-31T23:00');
  assert.equal(s.end, '2026-01-01T07:00');
  assert.equal(s.minutes_asleep, 432);
  assert.equal(s.efficiency_pct, 90);
  assert.deepEqual(s.stage_minutes, { deep: 80, light: 250, rem: 102, awake: 48 });
  assert.deepEqual(s.timeline[1], { stage: 'deep', from: '00:00', to: '01:00' });
  const call = g.calls[0];
  assert.equal(call.url.searchParams.get('filter'), 'sleep.interval.civil_end_time >= "2026-01-01" AND sleep.interval.civil_end_time < "2026-01-02"');
  assert.equal(call.url.searchParams.get('pageSize'), '25');
  assert.equal(call.auth, 'Bearer g-access-1');
});

test('get_daily_activity merges metrics and splits 14-day rollups', async () => {
  const g = createFakeGoogle();
  const out = await fetchActivity(client(g.fetchFn), '2026-01-01', '2026-01-21'); // 20 days
  assert.equal(out.days.length, 20);
  assert.deepEqual(out.days[0], {
    date: '2026-01-01',
    steps: 8000,
    distance_km: 6,
    calories_kcal: 2200,
    active_zone_minutes: { fat_burn: 20, cardio: 10, peak: 0 },
    active_minutes: { light: 120, vigorous: 15 },
  });
  assert.equal(out.errors, undefined);
  const calorieCalls = g.calls.filter((c) => c.url.pathname.includes('total-calories'));
  assert.equal(calorieCalls.length, 2, 'total-calories is split into 14 + 6 days');
  assert.deepEqual(calorieCalls[0].body.range.end.date, { year: 2026, month: 1, day: 15 });
  assert.equal(g.calls.filter((c) => c.url.pathname.includes('/steps/')).length, 1, 'steps fits one 90-day call');
});

test('get_daily_vitals merges daily types; one failing metric is reported, not fatal', async () => {
  const g = createFakeGoogle({ failTypes: { 'daily-oxygen-saturation': 403 } });
  const out = await fetchVitals(client(g.fetchFn), '2026-01-05', '2026-01-06');
  assert.deepEqual(out.days[0], {
    date: '2026-01-05',
    resting_heart_rate_bpm: 58,
    hrv_rmssd_ms: 41.3,
    breathing_rate_per_min: 14.2,
    skin_temp_vs_baseline_c: 0.1,
    heart_rate_min_bpm: 50,
    heart_rate_avg_bpm: 70,
    heart_rate_max_bpm: 150,
  });
  assert.match(out.errors!.oxygen_saturation, /Permission denied/);
  const hrvCall = g.calls.find((c) => c.url.pathname.includes('daily-heart-rate-variability'))!;
  assert.equal(
    hrvCall.url.searchParams.get('filter'),
    'daily_heart_rate_variability.date >= "2026-01-05" AND daily_heart_rate_variability.date < "2026-01-06"',
  );
});

test('get_heart_rate_intraday follows pages and buckets samples', async () => {
  const g = createFakeGoogle();
  const out = await fetchHeartRateIntraday(client(g.fetchFn), '2026-01-05', '10:00', '11:00', 5);
  assert.deepEqual(out.series, [
    { time: '10:00', avg_bpm: 62, min_bpm: 60, max_bpm: 64, samples: 5 },
    { time: '10:05', avg_bpm: 67, min_bpm: 65, max_bpm: 69, samples: 5 },
  ]);
  assert.equal(g.calls.length, 2);
  assert.equal(
    g.calls[0].url.searchParams.get('filter'),
    'heart_rate.sample_time.civil_time >= "2026-01-05T10:00:00" AND heart_rate.sample_time.civil_time < "2026-01-05T11:00:00"',
  );
  await assert.rejects(() => fetchHeartRateIntraday(client(g.fetchFn), '2026-01-05', '11:00', '10:00', 5), /after from_time/);
});

test('get_exercises shaping', async () => {
  const g = createFakeGoogle();
  const out = await fetchExercises(client(g.fetchFn), '2026-01-05', '2026-01-06');
  assert.deepEqual(out.sessions[0], {
    name: 'Run',
    type: 'RUNNING',
    start: '2026-01-05T18:00',
    end: '2026-01-05T18:40',
    active_minutes: 38,
    calories_kcal: 401,
    distance_km: 6.5,
    steps: 6000,
    average_heart_rate_bpm: 150,
    active_zone_minutes: 35,
    elevation_gain_m: 42,
  });
});

test('client retries 429 then succeeds; maps errors', async () => {
  const g = createFakeGoogle({ throttleTypes: { steps: 2 } });
  const pts = await client(g.fetchFn).dailyRollUp('steps', '2026-01-01', '2026-01-02');
  assert.equal(pts.length, 1);
  assert.equal(g.calls.length, 3);

  const g2 = createFakeGoogle({ throttleTypes: { steps: 10 } });
  await assert.rejects(() => client(g2.fetchFn).dailyRollUp('steps', '2026-01-01', '2026-01-02'), (e: any) => e instanceof HealthApiError && e.status === 429);

  const bad = new HealthClient({ accessToken: 'nope', fetchFn: createFakeGoogle().fetchFn, retryDelaysMs: [] });
  await assert.rejects(() => bad.list('sleep', 'x'), /reconnect/i);
});
