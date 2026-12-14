// A fake of the Google endpoints the connector calls, for tests.
// All numbers are synthetic; no real health data.

import type { FetchFn } from '../src/health-api.js';

export interface FakeCall {
  method: string;
  url: URL;
  body?: any;
  auth?: string | null;
}

const date = (s: string) => {
  const [year, month, day] = s.split('-').map(Number);
  return { year, month, day };
};
const civil = (s: string, hours = 0, minutes = 0) => ({ date: date(s), time: { hours, minutes } });

function addDays(s: string, n: number) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** A fake ID token (unsigned; the connector reads it only from Google's token response). */
export function fakeIdToken(email: string, verified = true) {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ email, email_verified: verified })}.sig`;
}

export interface FakeOptions {
  email?: string;
  /** Status to return for a health data type, e.g. { 'daily-oxygen-saturation': 403 } */
  failTypes?: Record<string, number>;
  /** Number of 429s to return before succeeding, per data type. */
  throttleTypes?: Record<string, number>;
  refreshInvalid?: boolean;
}

export function createFakeGoogle(opts: FakeOptions = {}) {
  const calls: FakeCall[] = [];
  const throttleLeft = { ...(opts.throttleTypes ?? {}) };
  let accessCounter = 0;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchFn: FetchFn = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    let body: any;
    if (typeof init?.body === 'string') body = JSON.parse(init.body);
    else if (init?.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
    calls.push({ method, url, body, auth: headers.get('authorization') });

    if (url.href === 'https://oauth2.googleapis.com/token') {
      if (body.grant_type === 'authorization_code') {
        if (!body.code_verifier) return json(400, { error: 'invalid_request' });
        return json(200, {
          access_token: `g-access-${++accessCounter}`,
          expires_in: 3599,
          refresh_token: 'g-refresh-1',
          id_token: fakeIdToken(opts.email ?? 'owner@example.com'),
          scope: 'openid email',
        });
      }
      if (body.grant_type === 'refresh_token') {
        if (opts.refreshInvalid) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: `g-access-${++accessCounter}`, expires_in: 3599 });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (url.href === 'https://oauth2.googleapis.com/revoke') return new Response('', { status: 200 });

    const m = url.pathname.match(/^\/v4\/users\/me\/dataTypes\/([a-z-]+)\/dataPoints(:dailyRollUp)?$/);
    if (url.host !== 'health.googleapis.com' || !m) return json(404, { error: { status: 'NOT_FOUND' } });
    const type = m[1];
    if (!headers.get('authorization')?.startsWith('Bearer g-access-')) {
      return json(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
    }
    if (throttleLeft[type]) {
      throttleLeft[type]--;
      return json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } });
    }
    if (opts.failTypes?.[type]) return json(opts.failTypes[type], { error: { code: opts.failTypes[type], status: 'PERMISSION_DENIED' } });

    if (m[2]) {
      // dailyRollUp: one point per day in the range.
      const toS = (d: any) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
      const start = toS(body.range.start.date);
      const end = toS(body.range.end.date);
      const points = [];
      for (let d = start, i = 0; d < end; d = addDays(d, 1), i++) {
        const p: any = { civilStartTime: civil(d), civilEndTime: civil(addDays(d, 1)) };
        if (type === 'steps') p.steps = { countSum: String(8000 + i) };
        if (type === 'distance') p.distance = { millimetersSum: String(6_000_000 + i) };
        if (type === 'total-calories') p.totalCalories = { kcalSum: 2200.4 };
        if (type === 'active-zone-minutes') p.activeZoneMinutes = { sumInFatBurnHeartZone: '20', sumInCardioHeartZone: '10', sumInPeakHeartZone: '0' };
        if (type === 'active-minutes')
          p.activeMinutes = {
            activeMinutesRollupByActivityLevel: [
              { activityLevel: 'LIGHT', activeMinutesSum: '120' },
              { activityLevel: 'VIGOROUS', activeMinutesSum: '15' },
            ],
          };
        if (type === 'heart-rate') p.heartRate = { beatsPerMinuteMin: 50, beatsPerMinuteAvg: 70.4, beatsPerMinuteMax: 150 };
        points.push(p);
      }
      return json(200, { rollupDataPoints: points });
    }

    // list
    const filter = url.searchParams.get('filter') ?? '';
    const day = filter.match(/"(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-01-01';
    switch (type) {
      case 'sleep':
        return json(200, {
          dataPoints: [
            {
              name: 'users/me/dataTypes/sleep/dataPoints/1',
              sleep: {
                interval: {
                  startTime: '2026-01-01T02:00:00Z',
                  startUtcOffset: '-10800s',
                  endTime: '2026-01-01T10:00:00Z',
                  endUtcOffset: '-10800s',
                  civilStartTime: civil(addDays(day, -1), 23, 0),
                  civilEndTime: civil(day, 7, 0),
                },
                type: 'STAGES',
                stages: [
                  { startTime: '2026-01-01T02:00:00Z', startUtcOffset: '-10800s', endTime: '2026-01-01T03:00:00Z', endUtcOffset: '-10800s', type: 'LIGHT' },
                  { startTime: '2026-01-01T03:00:00Z', startUtcOffset: '-10800s', endTime: '2026-01-01T04:00:00Z', endUtcOffset: '-10800s', type: 'DEEP' },
                ],
                metadata: { mainSleep: true, nap: false },
                summary: {
                  minutesInSleepPeriod: '480',
                  minutesAsleep: '432',
                  minutesAwake: '48',
                  minutesToFallAsleep: '10',
                  minutesAfterWakeUp: '2',
                  stagesSummary: [
                    { type: 'DEEP', minutes: '80', count: '4' },
                    { type: 'LIGHT', minutes: '250', count: '20' },
                    { type: 'REM', minutes: '102', count: '5' },
                    { type: 'AWAKE', minutes: '48', count: '18' },
                  ],
                },
              },
            },
          ],
        });
      case 'daily-resting-heart-rate':
        return json(200, { dataPoints: [{ dailyRestingHeartRate: { date: date(day), beatsPerMinute: '58' } }] });
      case 'daily-heart-rate-variability':
        return json(200, { dataPoints: [{ dailyHeartRateVariability: { date: date(day), averageHeartRateVariabilityMilliseconds: 41.27 } }] });
      case 'daily-oxygen-saturation':
        return json(200, { dataPoints: [{ dailyOxygenSaturation: { date: date(day), averagePercentage: 96.04, lowerBoundPercentage: 94, upperBoundPercentage: 98 } }] });
      case 'daily-respiratory-rate':
        return json(200, { dataPoints: [{ dailyRespiratoryRate: { date: date(day), breathsPerMinute: 14.22 } }] });
      case 'daily-sleep-temperature-derivations':
        return json(200, { dataPoints: [{ dailySleepTemperatureDerivations: { date: date(day), nightlyTemperatureCelsius: 34.1, baselineTemperatureCelsius: 34.0 } }] });
      case 'exercise':
        return json(200, {
          dataPoints: [
            {
              exercise: {
                displayName: 'Run',
                exerciseType: 'RUNNING',
                interval: { civilStartTime: civil(day, 18, 0), civilEndTime: civil(day, 18, 40) },
                activeDuration: '2280s',
                metricsSummary: { caloriesKcal: 400.6, distanceMillimeters: 6_500_000, steps: '6000', averageHeartRateBeatsPerMinute: '150', activeZoneMinutes: '35', elevationGainMillimeters: 42_000 },
              },
            },
          ],
        });
      case 'heart-rate': {
        // Two pages of samples, 10:00 to 10:09, one per minute.
        const page = url.searchParams.get('pageToken') === 'p2' ? 2 : 1;
        const minutes = page === 1 ? [0, 1, 2, 3, 4] : [5, 6, 7, 8, 9];
        return json(200, {
          dataPoints: minutes.map((mi) => ({
            heartRate: { sampleTime: { physicalTime: 'x', utcOffset: '0s', civilTime: civil(day, 10, mi) }, beatsPerMinute: String(60 + mi) },
          })),
          nextPageToken: page === 1 ? 'p2' : undefined,
        });
      }
      default:
        return json(200, {});
    }
  };

  return { fetchFn, calls };
}
