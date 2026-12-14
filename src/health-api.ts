// Thin read-only client for the Google Health API v4 (the successor of the
// Fitbit Web API, which Google turned off on November 2, 2026).
// Reference: https://developers.google.com/health/reference/rest

export const HEALTH_API_BASE = 'https://health.googleapis.com/v4';

export type FetchFn = typeof fetch;

/** Calendar date as the API expects it (google.type.Date). */
export interface ApiDate {
  year: number;
  month: number;
  day: number;
}

export interface CivilDateTime {
  date?: Partial<ApiDate>;
  time?: { hours?: number; minutes?: number; seconds?: number; nanos?: number };
}

// The API returns int64 values as strings. Data points are loosely typed here
// on purpose: tools read only the fields they need and tolerate missing ones.
export type DataPoint = Record<string, any>;
export type RollupPoint = Record<string, any> & { civilStartTime?: CivilDateTime; civilEndTime?: CivilDateTime };

export class HealthApiError extends Error {
  constructor(
    readonly status: number,
    readonly apiStatus: string | undefined,
    readonly reason: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'HealthApiError';
  }
}

// ---------- date helpers ----------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseDate(value: string): ApiDate {
  if (!DATE_RE.test(value)) throw new Error(`Invalid date "${value}", expected YYYY-MM-DD`);
  const [year, month, day] = value.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`Invalid date "${value}"`);
  }
  return { year, month, day };
}

export function formatDate(d: Partial<ApiDate> | undefined): string | undefined {
  if (!d || !d.year || !d.month || !d.day) return undefined;
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

export function addDays(date: string, days: number): string {
  const { year, month, day } = parseDate(date);
  const t = new Date(Date.UTC(year, month - 1, day + days));
  return t.toISOString().slice(0, 10);
}

/** Number of days from start to end, both YYYY-MM-DD (end - start). */
export function daysBetween(start: string, end: string): number {
  const a = parseDate(start);
  const b = parseDate(end);
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
}

/** Local wall-clock time of a CivilDateTime, as "YYYY-MM-DDTHH:mm". */
export function formatCivil(c: CivilDateTime | undefined): string | undefined {
  const date = formatDate(c?.date);
  if (!date) return undefined;
  const h = String(c?.time?.hours ?? 0).padStart(2, '0');
  const m = String(c?.time?.minutes ?? 0).padStart(2, '0');
  return `${date}T${h}:${m}`;
}

/** int64-as-string (or number) to number; undefined stays undefined. */
export function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// ---------- client ----------

export interface HealthClientOptions {
  accessToken: string;
  fetchFn?: FetchFn;
  baseUrl?: string;
  /** Delays before each retry of a 429/503/504, in ms. */
  retryDelaysMs?: number[];
}

const DAILY_ROLLUP_14_DAY_TYPES = new Set(['heart-rate', 'active-minutes', 'total-calories', 'calories-in-heart-rate-zone']);

export class HealthClient {
  private readonly fetchFn: FetchFn;
  private readonly baseUrl: string;
  private readonly retryDelaysMs: number[];

  constructor(private readonly opts: HealthClientOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.baseUrl = opts.baseUrl ?? HEALTH_API_BASE;
    this.retryDelaysMs = opts.retryDelaysMs ?? [500, 1500, 4000];
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    const url = `${this.baseUrl}/${path}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchFn(url, {
        method,
        headers: {
          authorization: `Bearer ${this.opts.accessToken}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.json();

      const retryable = res.status === 429 || res.status === 503 || res.status === 504;
      if (retryable && attempt < this.retryDelaysMs.length) {
        const base = this.retryDelaysMs[attempt];
        await new Promise((r) => setTimeout(r, base + Math.floor(Math.random() * base * 0.3)));
        continue;
      }
      throw await toHealthApiError(res);
    }
  }

  /** users.dataTypes.dataPoints.list, following nextPageToken up to maxPages pages. */
  async list(dataType: string, filter: string, opts: { pageSize?: number; maxPages?: number } = {}): Promise<{ points: DataPoint[]; truncated: boolean }> {
    const points: DataPoint[] = [];
    let pageToken: string | undefined;
    const maxPages = opts.maxPages ?? 10;
    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({ filter });
      if (opts.pageSize) params.set('pageSize', String(opts.pageSize));
      if (pageToken) params.set('pageToken', pageToken);
      const data = await this.request('GET', `users/me/dataTypes/${dataType}/dataPoints?${params}`);
      points.push(...((data?.dataPoints as DataPoint[]) ?? []));
      pageToken = data?.nextPageToken || undefined;
      if (!pageToken) return { points, truncated: false };
    }
    return { points, truncated: true };
  }

  /**
   * users.dataTypes.dataPoints.dailyRollUp over [startDate, endDateExclusive),
   * one value per day. Splits the range to respect the API's per-call limit
   * (14 days for heart-rate, active-minutes, total-calories, calories-in-heart-rate-zone; 90 otherwise).
   */
  async dailyRollUp(dataType: string, startDate: string, endDateExclusive: string): Promise<RollupPoint[]> {
    const chunk = DAILY_ROLLUP_14_DAY_TYPES.has(dataType) ? 14 : 90;
    const out: RollupPoint[] = [];
    let cursor = startDate;
    while (daysBetween(cursor, endDateExclusive) > 0) {
      const chunkEnd = daysBetween(cursor, endDateExclusive) > chunk ? addDays(cursor, chunk) : endDateExclusive;
      let pageToken: string | undefined;
      do {
        const body: Record<string, unknown> = {
          range: { start: { date: parseDate(cursor) }, end: { date: parseDate(chunkEnd) } },
          windowSizeDays: 1,
        };
        if (pageToken) body.pageToken = pageToken;
        const data = await this.request('POST', `users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`, body);
        out.push(...((data?.rollupDataPoints as RollupPoint[]) ?? []));
        pageToken = data?.nextPageToken || undefined;
      } while (pageToken);
      cursor = chunkEnd;
    }
    return out;
  }
}

async function toHealthApiError(res: Response): Promise<HealthApiError> {
  let apiStatus: string | undefined;
  let reason: string | undefined;
  let apiMessage: string | undefined;
  try {
    const body = (await res.json()) as any;
    apiStatus = body?.error?.status;
    apiMessage = body?.error?.message;
    const details: any[] = body?.error?.details ?? [];
    reason = details.find((d) => d?.reason)?.reason;
  } catch {
    // body was not JSON
  }
  let message: string;
  if (reason === 'ACCOUNT_NOT_LINKED') {
    message = 'Google Health says this Google account has no Fitbit data linked to it (ACCOUNT_NOT_LINKED). Make sure the Fitbit app uses the same Google account you signed in with.';
  } else if (res.status === 401) {
    message = 'Google rejected the access token. Disconnect and reconnect the connector in Claude.';
  } else if (res.status === 403) {
    message = 'Permission denied by Google Health. When you connect, allow every Google Health permission the consent screen lists (sleep, activity and fitness, health metrics).';
  } else if (res.status === 429) {
    message = 'Google Health rate limit reached. Try again in a minute.';
  } else {
    message = `Google Health API error ${res.status}${apiStatus ? ` ${apiStatus}` : ''}${apiMessage ? `: ${apiMessage}` : ''}`;
  }
  return new HealthApiError(res.status, apiStatus, reason, message);
}
