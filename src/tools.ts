// The connector's read-only tools. Each tool turns Google Health API data
// points into small, readable JSON for Claude: local dates and times, plain
// units (minutes, km, kcal, bpm), no raw ids.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  addDays,
  daysBetween,
  formatCivil,
  formatDate,
  HealthApiError,
  HealthClient,
  num,
  parseDate,
  type DataPoint,
  type RollupPoint,
} from './health-api.js';

export const MAX_RANGE_DAYS = 31;

type ClientFactory = (authExtra: Record<string, unknown> | undefined) => HealthClient;

// ---------- shared helpers ----------

/** Validates an inclusive date range and returns it with the exclusive end. */
export function resolveRange(start: string, end: string | undefined, maxDays = MAX_RANGE_DAYS) {
  parseDate(start);
  const last = end ?? start;
  parseDate(last);
  const span = daysBetween(start, last) + 1;
  if (span < 1) throw new UserInputError('end_date must be on or after start_date');
  if (span > maxDays) throw new UserInputError(`Range is ${span} days; the maximum is ${maxDays}. Split it into smaller ranges.`);
  return { start, last, endExclusive: addDays(last, 1), days: span };
}

class UserInputError extends Error {}

const round = (n: number | undefined, digits = 1) =>
  n === undefined ? undefined : Math.round(n * 10 ** digits) / 10 ** digits;

/** "3600s" or "3600.5s" to minutes. */
function durationMinutes(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.endsWith('s')) return undefined;
  const seconds = Number(value.slice(0, -1));
  return Number.isFinite(seconds) ? round(seconds / 60, 0) : undefined;
}

/** Physical RFC 3339 time + UTC offset duration ("-10800s") to local "HH:mm". */
function localClock(time: unknown, utcOffset: unknown): string | undefined {
  if (typeof time !== 'string') return undefined;
  const t = Date.parse(time);
  if (Number.isNaN(t)) return undefined;
  const offsetSeconds = typeof utcOffset === 'string' && utcOffset.endsWith('s') ? Number(utcOffset.slice(0, -1)) : 0;
  return new Date(t + (Number.isFinite(offsetSeconds) ? offsetSeconds : 0) * 1000).toISOString().slice(11, 16);
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function rollupDate(p: RollupPoint): string | undefined {
  return formatDate(p.civilStartTime?.date);
}

// ---------- data shaping (exported for tests) ----------

export function shapeSleep(point: DataPoint, includeStages: boolean) {
  const s = point.sleep ?? {};
  const summary = s.summary ?? {};
  const asleep = num(summary.minutesAsleep);
  const period = num(summary.minutesInSleepPeriod);
  const stages: Record<string, number> = {};
  for (const st of summary.stagesSummary ?? []) {
    const minutes = num(st.minutes);
    if (st.type && minutes !== undefined) stages[String(st.type).toLowerCase()] = minutes;
  }
  return stripUndefined({
    wake_date: formatDate(s.interval?.civilEndTime?.date),
    start: formatCivil(s.interval?.civilStartTime),
    end: formatCivil(s.interval?.civilEndTime),
    main_sleep: s.metadata?.mainSleep,
    nap: s.metadata?.nap,
    stage_tracking: s.type === 'STAGES' ? 'stages' : s.type === 'CLASSIC' ? 'classic' : undefined,
    minutes_asleep: asleep,
    minutes_awake: num(summary.minutesAwake),
    minutes_in_sleep_period: period,
    minutes_to_fall_asleep: num(summary.minutesToFallAsleep),
    minutes_after_wake_up: num(summary.minutesAfterWakeUp),
    // Computed here, not returned by the API: minutes asleep / minutes in the sleep period.
    efficiency_pct: asleep !== undefined && period ? Math.round((asleep / period) * 100) : undefined,
    stage_minutes: Object.keys(stages).length ? stages : undefined,
    timeline: includeStages
      ? (s.stages ?? []).map((st: any) => ({
          stage: String(st.type ?? '').toLowerCase(),
          from: localClock(st.startTime, st.startUtcOffset),
          to: localClock(st.endTime, st.endUtcOffset),
        }))
      : undefined,
  });
}

export function shapeExercise(point: DataPoint) {
  const e = point.exercise ?? {};
  const m = e.metricsSummary ?? {};
  const zones = m.heartRateZoneDurations;
  return stripUndefined({
    name: e.displayName,
    type: e.exerciseType,
    start: formatCivil(e.interval?.civilStartTime),
    end: formatCivil(e.interval?.civilEndTime),
    active_minutes: durationMinutes(e.activeDuration),
    calories_kcal: round(num(m.caloriesKcal), 0),
    distance_km: m.distanceMillimeters !== undefined ? round(num(m.distanceMillimeters)! / 1e6, 2) : undefined,
    steps: num(m.steps),
    average_heart_rate_bpm: num(m.averageHeartRateBeatsPerMinute),
    active_zone_minutes: num(m.activeZoneMinutes),
    elevation_gain_m: m.elevationGainMillimeters !== undefined ? round(num(m.elevationGainMillimeters)! / 1000, 0) : undefined,
    heart_rate_zone_durations: zones && typeof zones === 'object' ? zones : undefined,
  });
}

type DailyRow = Record<string, unknown> & { date: string };

function upsert(rows: Map<string, DailyRow>, date: string | undefined, values: Record<string, unknown>) {
  if (!date) return;
  const row = rows.get(date) ?? { date };
  Object.assign(row, stripUndefined(values));
  rows.set(date, row);
}

function sortedRows(rows: Map<string, DailyRow>): DailyRow[] {
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Runs metric fetches side by side; one failing metric doesn't hide the others. */
async function settle(tasks: Record<string, () => Promise<void>>): Promise<Record<string, string>> {
  const names = Object.keys(tasks);
  const results = await Promise.allSettled(names.map((n) => tasks[n]()));
  const errors: Record<string, string> = {};
  results.forEach((r, i) => {
    if (r.status === 'rejected') errors[names[i]] = r.reason instanceof Error ? r.reason.message : String(r.reason);
  });
  return errors;
}

// ---------- data fetchers (exported for tests) ----------

export async function fetchSleep(client: HealthClient, start: string, endExclusive: string, includeStages: boolean) {
  const filter = `sleep.interval.civil_end_time >= "${start}" AND sleep.interval.civil_end_time < "${endExclusive}"`;
  const { points, truncated } = await client.list('sleep', filter, { pageSize: 25, maxPages: 10 });
  const sessions = points.map((p) => shapeSleep(p, includeStages)).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return stripUndefined({ sessions, truncated: truncated || undefined });
}

export async function fetchActivity(client: HealthClient, start: string, endExclusive: string) {
  const rows = new Map<string, DailyRow>();
  const errors = await settle({
    steps: async () => {
      for (const p of await client.dailyRollUp('steps', start, endExclusive)) upsert(rows, rollupDate(p), { steps: num(p.steps?.countSum) });
    },
    distance: async () => {
      for (const p of await client.dailyRollUp('distance', start, endExclusive)) {
        const mm = num(p.distance?.millimetersSum);
        upsert(rows, rollupDate(p), { distance_km: mm === undefined ? undefined : round(mm / 1e6, 2) });
      }
    },
    total_calories: async () => {
      for (const p of await client.dailyRollUp('total-calories', start, endExclusive)) {
        upsert(rows, rollupDate(p), { calories_kcal: round(num(p.totalCalories?.kcalSum), 0) });
      }
    },
    active_zone_minutes: async () => {
      for (const p of await client.dailyRollUp('active-zone-minutes', start, endExclusive)) {
        const a = p.activeZoneMinutes ?? {};
        upsert(rows, rollupDate(p), {
          active_zone_minutes: stripUndefined({
            fat_burn: num(a.sumInFatBurnHeartZone),
            cardio: num(a.sumInCardioHeartZone),
            peak: num(a.sumInPeakHeartZone),
          }),
        });
      }
    },
    active_minutes: async () => {
      for (const p of await client.dailyRollUp('active-minutes', start, endExclusive)) {
        const byLevel: Record<string, number> = {};
        for (const l of p.activeMinutes?.activeMinutesRollupByActivityLevel ?? []) {
          const v = num(l.activeMinutesSum);
          if (l.activityLevel && v !== undefined) byLevel[String(l.activityLevel).toLowerCase()] = v;
        }
        upsert(rows, rollupDate(p), { active_minutes: Object.keys(byLevel).length ? byLevel : undefined });
      }
    },
  });
  return stripUndefined({ days: sortedRows(rows), errors: Object.keys(errors).length ? errors : undefined });
}

export async function fetchVitals(client: HealthClient, start: string, endExclusive: string) {
  const rows = new Map<string, DailyRow>();
  const dateFilter = (field: string) => `${field}.date >= "${start}" AND ${field}.date < "${endExclusive}"`;
  const errors = await settle({
    resting_heart_rate: async () => {
      const { points } = await client.list('daily-resting-heart-rate', dateFilter('daily_resting_heart_rate'));
      for (const p of points) {
        const d = p.dailyRestingHeartRate ?? {};
        upsert(rows, formatDate(d.date), { resting_heart_rate_bpm: num(d.beatsPerMinute) });
      }
    },
    heart_rate_variability: async () => {
      const { points } = await client.list('daily-heart-rate-variability', dateFilter('daily_heart_rate_variability'));
      for (const p of points) {
        const d = p.dailyHeartRateVariability ?? {};
        upsert(rows, formatDate(d.date), {
          hrv_rmssd_ms: round(num(d.averageHeartRateVariabilityMilliseconds)),
          hrv_deep_sleep_rmssd_ms: round(num(d.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds)),
          non_rem_heart_rate_bpm: num(d.nonRemHeartRateBeatsPerMinute),
        });
      }
    },
    oxygen_saturation: async () => {
      const { points } = await client.list('daily-oxygen-saturation', dateFilter('daily_oxygen_saturation'));
      for (const p of points) {
        const d = p.dailyOxygenSaturation ?? {};
        upsert(rows, formatDate(d.date), {
          spo2_avg_pct: round(num(d.averagePercentage)),
          spo2_low_pct: round(num(d.lowerBoundPercentage)),
          spo2_high_pct: round(num(d.upperBoundPercentage)),
        });
      }
    },
    respiratory_rate: async () => {
      const { points } = await client.list('daily-respiratory-rate', dateFilter('daily_respiratory_rate'));
      for (const p of points) {
        const d = p.dailyRespiratoryRate ?? {};
        upsert(rows, formatDate(d.date), { breathing_rate_per_min: round(num(d.breathsPerMinute)) });
      }
    },
    skin_temperature: async () => {
      const { points } = await client.list('daily-sleep-temperature-derivations', dateFilter('daily_sleep_temperature_derivations'));
      for (const p of points) {
        const d = p.dailySleepTemperatureDerivations ?? {};
        const nightly = num(d.nightlyTemperatureCelsius);
        const baseline = num(d.baselineTemperatureCelsius);
        upsert(rows, formatDate(d.date), {
          // Computed here: nightly minus personal baseline.
          skin_temp_vs_baseline_c: nightly !== undefined && baseline !== undefined ? round(nightly - baseline, 2) : undefined,
        });
      }
    },
    heart_rate_range: async () => {
      for (const p of await client.dailyRollUp('heart-rate', start, endExclusive)) {
        const h = p.heartRate ?? {};
        upsert(rows, rollupDate(p), {
          heart_rate_min_bpm: round(num(h.beatsPerMinuteMin), 0),
          heart_rate_avg_bpm: round(num(h.beatsPerMinuteAvg), 0),
          heart_rate_max_bpm: round(num(h.beatsPerMinuteMax), 0),
        });
      }
    },
  });
  return stripUndefined({ days: sortedRows(rows), errors: Object.keys(errors).length ? errors : undefined });
}

export async function fetchExercises(client: HealthClient, start: string, endExclusive: string) {
  const filter = `exercise.interval.civil_start_time >= "${start}" AND exercise.interval.civil_start_time < "${endExclusive}"`;
  const { points, truncated } = await client.list('exercise', filter, { pageSize: 25, maxPages: 10 });
  const sessions = points.map(shapeExercise).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return stripUndefined({ sessions, truncated: truncated || undefined });
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function fetchHeartRateIntraday(client: HealthClient, date: string, from: string, to: string | undefined, intervalMinutes: number) {
  parseDate(date);
  if (!TIME_RE.test(from)) throw new UserInputError('from_time must be HH:mm');
  if (to !== undefined && !TIME_RE.test(to)) throw new UserInputError('to_time must be HH:mm');
  const lower = `${date}T${from}:00`;
  const upper = to ? `${date}T${to}:00` : `${addDays(date, 1)}T00:00:00`;
  if (upper <= lower) throw new UserInputError('to_time must be after from_time');
  const filter = `heart_rate.sample_time.civil_time >= "${lower}" AND heart_rate.sample_time.civil_time < "${upper}"`;
  const { points, truncated } = await client.list('heart-rate', filter, { pageSize: 10000, maxPages: 5 });

  const buckets = new Map<number, { sum: number; n: number; min: number; max: number }>();
  for (const p of points) {
    const t = p.heartRate?.sampleTime?.civilTime?.time ?? {};
    const bpm = num(p.heartRate?.beatsPerMinute);
    if (bpm === undefined) continue;
    const minuteOfDay = (t.hours ?? 0) * 60 + (t.minutes ?? 0);
    const key = Math.floor(minuteOfDay / intervalMinutes) * intervalMinutes;
    const b = buckets.get(key) ?? { sum: 0, n: 0, min: Infinity, max: -Infinity };
    b.sum += bpm;
    b.n += 1;
    b.min = Math.min(b.min, bpm);
    b.max = Math.max(b.max, bpm);
    buckets.set(key, b);
  }
  const series = [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([minute, b]) => ({
      time: `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
      avg_bpm: Math.round(b.sum / b.n),
      min_bpm: b.min,
      max_bpm: b.max,
      samples: b.n,
    }));
  return stripUndefined({ date, interval_minutes: intervalMinutes, series, truncated: truncated || undefined });
}

// ---------- registration ----------

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const rangeShape = {
  start_date: dateSchema.describe('First day, YYYY-MM-DD, in your local calendar.'),
  end_date: dateSchema.optional().describe(`Last day, inclusive, YYYY-MM-DD. Defaults to start_date. At most ${MAX_RANGE_DAYS} days in total.`),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

function fail(error: unknown) {
  const message =
    error instanceof HealthApiError || error instanceof UserInputError || error instanceof Error ? error.message : 'Unexpected error';
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function registerTools(server: McpServer, clientFor: ClientFactory) {
  const run = async (extra: { authInfo?: { extra?: Record<string, unknown> } }, fn: (c: HealthClient) => Promise<unknown>) => {
    try {
      return ok(await fn(clientFor(extra.authInfo?.extra)));
    } catch (error) {
      return fail(error);
    }
  };

  server.registerTool(
    'get_sleep',
    {
      title: 'Sleep sessions',
      description:
        'Sleep sessions (main sleep and naps) that ended on the given days, keyed by wake_date. Returns start and end in local time, minutes asleep and awake, time to fall asleep, minutes per stage (deep, light, rem, awake), and efficiency_pct (computed: asleep / sleep period). Set include_stages for the stage-by-stage timeline.',
      inputSchema: { ...rangeShape, include_stages: z.boolean().optional().describe('Include the stage timeline. Longer output.') },
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date, include_stages }, extra) =>
      run(extra, (c) => {
        const r = resolveRange(start_date, end_date);
        return fetchSleep(c, r.start, r.endExclusive, include_stages ?? false);
      }),
  );

  server.registerTool(
    'get_daily_activity',
    {
      title: 'Daily activity',
      description:
        'Per-day activity totals: steps, distance_km, calories_kcal (total burned), active_zone_minutes by heart-rate zone (fat_burn, cardio, peak), and active_minutes by level (light, moderate, vigorous).',
      inputSchema: rangeShape,
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date }, extra) =>
      run(extra, (c) => {
        const r = resolveRange(start_date, end_date);
        return fetchActivity(c, r.start, r.endExclusive);
      }),
  );

  server.registerTool(
    'get_daily_vitals',
    {
      title: 'Daily heart and recovery metrics',
      description:
        'Per-day heart and recovery metrics: resting heart rate, heart rate min/avg/max, heart rate variability (RMSSD, ms), SpO2 average and range (%), breathing rate during sleep, and skin temperature vs personal baseline (°C, computed). Missing fields mean the device recorded nothing that day.',
      inputSchema: rangeShape,
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date }, extra) =>
      run(extra, (c) => {
        const r = resolveRange(start_date, end_date);
        return fetchVitals(c, r.start, r.endExclusive);
      }),
  );

  server.registerTool(
    'get_heart_rate_intraday',
    {
      title: 'Heart rate during one day',
      description:
        'Heart rate through one day, grouped into buckets of interval_minutes (avg, min, max bpm and sample count per bucket, local time). Use from_time/to_time to zoom in, for example around a workout or a night.',
      inputSchema: {
        date: dateSchema.describe('Day, YYYY-MM-DD.'),
        from_time: z.string().optional().describe('Local start time HH:mm. Defaults to 00:00.'),
        to_time: z.string().optional().describe('Local end time HH:mm, exclusive. Defaults to the end of the day.'),
        interval_minutes: z.number().int().min(1).max(60).optional().describe('Bucket size in minutes, 1 to 60. Defaults to 5.'),
      },
      annotations: READ_ONLY,
    },
    async ({ date, from_time, to_time, interval_minutes }, extra) =>
      run(extra, (c) => fetchHeartRateIntraday(c, date, from_time ?? '00:00', to_time, interval_minutes ?? 5)),
  );

  server.registerTool(
    'get_exercises',
    {
      title: 'Workouts',
      description:
        'Workouts and auto-detected exercise sessions that started on the given days: name, type, local start and end, active minutes, calories, distance, steps, average heart rate, active zone minutes and elevation gain.',
      inputSchema: rangeShape,
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date }, extra) =>
      run(extra, (c) => {
        const r = resolveRange(start_date, end_date);
        return fetchExercises(c, r.start, r.endExclusive);
      }),
  );

  server.registerTool(
    'get_day_summary',
    {
      title: 'One-day summary',
      description:
        'Everything for one day in a single call: the sleep that ended that morning, activity totals, heart and recovery metrics, and workouts. A good first call for a daily check-in.',
      inputSchema: { date: dateSchema.describe('Day, YYYY-MM-DD.') },
      annotations: READ_ONLY,
    },
    async ({ date }, extra) =>
      run(extra, async (c) => {
        parseDate(date);
        const next = addDays(date, 1);
        const out: Record<string, unknown> = { date };
        const errors = await settle({
          sleep: async () => {
            out.sleep = (await fetchSleep(c, date, next, false)).sessions;
          },
          activity: async () => {
            const a = await fetchActivity(c, date, next);
            out.activity = a.days[0] ?? null;
            if (a.errors) out.activity_errors = a.errors;
          },
          vitals: async () => {
            const v = await fetchVitals(c, date, next);
            out.vitals = v.days[0] ?? null;
            if (v.errors) out.vitals_errors = v.errors;
          },
          exercises: async () => {
            out.exercises = (await fetchExercises(c, date, next)).sessions;
          },
        });
        if (Object.keys(errors).length) out.errors = errors;
        return out;
      }),
  );
}
