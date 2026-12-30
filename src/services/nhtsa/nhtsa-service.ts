/**
 * @fileoverview NHTSA API client service. Wraps four public JSON APIs (Recalls, Complaints,
 * Safety Ratings, VPIC) with retry logic and field normalization, plus the ODI investigations
 * and recall bulk files, read through the flat-file loader and cached for 24 hours.
 * @module services/nhtsa/nhtsa-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, timeout, validationError } from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';

import { ComplaintCache } from './complaint-cache.js';
import { createCrashReportCache } from './crash-reports.js';
import {
  type BoundedLoad,
  FLAT_FILE_CACHE_TTL_MS,
  FlatFileCache,
  type FlatFileRow,
  type ReadFlatFile,
} from './flat-file.js';
import { openInvestigations } from './investigation-status.js';
import { groupProductYears } from './product-years.js';
import { loadRecallCompletion } from './recall-completion.js';
import {
  loadRecallIndex,
  type RecallFilesModifiedAt,
  type RecallSearch,
  type RecallSearchPage,
} from './recall-index.js';
import { recallText } from './recall-text.js';
import { requestText } from './search-text.js';
import type {
  AffectedVehicle,
  Complaint,
  DecodedVin,
  Investigation,
  NhtsaResponse,
  RawProductModel,
  RawRecallByVehicle,
  RawRecallCampaignDirect,
  RawSafetyRating,
  RawSafetyRatingModel,
  RawSafetyRatingVariant,
  RawVpicDecodedVin,
  Recall,
  RecallCampaign,
  SafetyRating,
  SafetyRatingVariant,
  VpicMake,
  VpicManufacturer,
  VpicModel,
  VpicResponse,
  VpicVehicleType,
} from './types.js';

const NHTSA_API = 'https://api.nhtsa.gov';
const VPIC_API = 'https://vpic.nhtsa.dot.gov/api';
const ODI_FLAT_INV_URL = 'https://static.nhtsa.gov/odi/ffdd/inv/FLAT_INV.zip';
const FLAT_RCL_POST_2010_URL = 'https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_POST_2010.zip';
const FLAT_RCL_PRE_2010_URL = 'https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_PRE_2010.zip';

const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;
/**
 * Bounds one API request, and how long a caller that degrades instead of failing waits on a
 * flat-file load: under an MCP client's default 60 s request timeout, unlike the load's own
 * deadline.
 */
const REQUEST_TIMEOUT_MS = 30_000;
// Allow retries past one attempt while leaving time for clients with a 60 s deadline.
const COMPLAINT_DOWNLOAD_TIMEOUT_MS = 45_000;
/**
 * A shared load can outlive its callers but not this deadline, which spans the wait for the
 * flat-file load slot, the download, and the parse together. The two recall files share one.
 */
const FLAT_FILE_LOAD_TIMEOUT_MS = 120_000;
/** Investigations loaded without NHTSA's open list have unknown statuses, so they expire early. */
const OPEN_LIST_RECHECK_MS = 10 * 60 * 1000;

/** VPIC serves GetManufacturerDetails 100 records per page. */
const VPIC_MANUFACTURER_PAGE_SIZE = 100;
/** Pages the manufacturer walk will request before stopping. */
const MANUFACTURER_PAGE_LIMIT = 5;
/**
 * Ceiling on manufacturer records a single lookup retrieves. VPIC's `Count` is the size of
 * the page it just returned, not a match total, so the only way to learn a true total is to
 * page until a short page arrives — and a one-letter query already fills page 1, so an
 * unbounded walk can mean dozens of sequential upstream requests. Callers disclose the cap.
 */
export const MANUFACTURER_RESULT_CAP = VPIC_MANUFACTURER_PAGE_SIZE * MANUFACTURER_PAGE_LIMIT;

/**
 * Rows requested from the products route. Without `max` it returns a short default page, and
 * its `offset` paging skips and repeats rows, so one request asks for far more rows than a
 * make and model year holds.
 */
const PRODUCT_MODELS_MAX = 5000;

const complaintRow = z.object({
  components: z.string().nullish(),
  crash: z.boolean().nullish(),
  dateComplaintFiled: z.string().nullish(),
  dateOfIncident: z.string().nullish(),
  fire: z.boolean().nullish(),
  manufacturer: z.string().nullish(),
  numberOfDeaths: z.number().nullish(),
  numberOfInjuries: z.number().nullish(),
  odiNumber: z.number().nullish(),
  summary: z.string().nullish(),
  vin: z.string().nullish(),
});

/** A failed or partial response must never be retained as a complete list. */
const complaintResponse = z
  .object({
    count: z.number().optional(),
    Count: z.number().optional(),
    results: z.array(complaintRow),
  })
  .refine(
    ({ count, Count, results }) =>
      (count === undefined || count === results.length) &&
      (Count === undefined || Count === results.length),
  );

/** Normalize sparse upstream strings by trimming and omitting blank values. */
function normalizeOptionalString(value?: string | null): string | undefined {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The distinct non-blank names in `values`, trimmed, in first-seen order. */
function distinctNames(values: Array<string | undefined>): string[] {
  return [...new Set(values.flatMap((value) => normalizeOptionalString(value) ?? []))];
}

const INCOMPLETE_RESPONSE_MESSAGE = 'NHTSA returned an incomplete response. Retry the request.';

/** An unreadable or contradictory envelope cannot establish an empty or not-found result. */
function makeRows<T extends object>(data: NhtsaResponse<T> & { count?: number }): T[] {
  const rows = data?.results ?? data?.Results;
  if (
    !Array.isArray(rows) ||
    (!rows.length && (data.Count || data.count)) ||
    rows.some((row) => typeof row !== 'object' || row === null || Array.isArray(row))
  )
    throw serviceUnavailable(INCOMPLETE_RESPONSE_MESSAGE);
  return rows;
}

/** Preserve numeric values only when the upstream actually provided them. */
function normalizeOptionalNumber(value?: number | null): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Normalize a complaint date to ISO YYYY-MM-DD. The complaints endpoint emits MM/DD/YYYY —
 * the inverse of the DD/MM/YYYY the recall endpoints use, so the two paths cannot share a
 * parser (see `normalizeDate`). Returns the trimmed original when the value is not a
 * recognizable date, and omits blanks.
 */
function normalizeComplaintDate(value?: string | null): string | undefined {
  const raw = normalizeOptionalString(value);
  if (!raw) return;
  const mmddyyyy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mmddyyyy) {
    const [, mm = '', dd = '', yyyy] = mmddyyyy;
    return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso?.[1] ?? raw;
}

/** Both renderings of Unix timestamp 0. The endpoint emits the 1969 form; the 1970 form is the same instant. */
const EPOCH_PLACEHOLDER_DATES = new Set(['1969-12-31', '1970-01-01']);
/**
 * The endpoint's other stand-in for a missing incident date. It is spread across at least eight
 * distinct days in 1901 rather than one fixed value, so this matches the year — no vehicle
 * complaint describes a real 1901 incident.
 */
const PLACEHOLDER_YEAR_PREFIX = '1901-';

/** NHTSA uses 9999 for an inapplicable year, including parts listed alongside dated vehicles. */
const MODEL_YEAR_NOT_APPLICABLE = 9999;

/** ISO YYYY-MM-DD, the only shape the ordering comparisons below are valid on. */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A model year opens in the calendar year before it — a 2016 model can be on the road in 2015 —
 * so `modelYear - 1` is the earliest year a vehicle of that model year can be involved in
 * anything. Not a tuned floor: it moves with each record.
 */
const MODEL_YEAR_LEAD_YEARS = 1;

/**
 * Resolve `dateOfIncident` against the bounds the complaint record supplies for itself.
 *
 * Placeholders are handled first and stay silent. `12/31/1969`, `01/01/1970`, and any 1901 date
 * are what the endpoint writes where the complainant gave no incident date, so there is nothing
 * to report. Matching those values rather than a date floor is what keeps genuine 1970s and
 * 1980s incidents — a complaint about a 1986 vehicle can carry a 1989 incident date.
 * `dateComplaintFiled` is generated by NHTSA on receipt, never a placeholder, so it skips this.
 *
 * What remains are upstream transcription errors — years like 1016 for 2016, or 2203 for 2023.
 * They are caught with the record's own fields rather than a calendar cutoff, because every
 * fixed cutoff either sits above real dates it then destroys or below typos it then misses:
 *
 *   - an incident cannot happen after the complaint reporting it was filed;
 *   - an incident cannot happen before the vehicle existed.
 *
 * A rejected value is reported rather than dropped, because dropping it would be
 * indistinguishable from a placeholder and the two say different things: a placeholder means
 * NHTSA holds no incident date, a rejected value means NHTSA holds one its own record
 * contradicts. Values that cannot be parsed as dates at all pass through untouched — the
 * comparisons are meaningless on them, and inventing a verdict is worse than forwarding the
 * string NHTSA sent.
 */
function resolveIncidentDate(
  value: string | null | undefined,
  dateComplaintFiled: string | undefined,
  modelYear: number | undefined,
): Pick<Complaint, 'dateOfIncident' | 'unreliableIncidentDate'> {
  const date = normalizeComplaintDate(value);
  if (!date) return {};
  if (EPOCH_PLACEHOLDER_DATES.has(date) || date.startsWith(PLACEHOLDER_YEAR_PREFIX)) return {};
  if (!ISO_DATE_PATTERN.test(date)) return { dateOfIncident: date };

  if (
    dateComplaintFiled !== undefined &&
    ISO_DATE_PATTERN.test(dateComplaintFiled) &&
    date > dateComplaintFiled
  ) {
    return { unreliableIncidentDate: { reported: date, reason: 'postdates_filing' } };
  }

  if (
    modelYear !== undefined &&
    modelYear !== MODEL_YEAR_NOT_APPLICABLE &&
    Number(date.slice(0, 4)) < modelYear - MODEL_YEAR_LEAD_YEARS
  ) {
    return { unreliableIncidentDate: { reported: date, reason: 'predates_model_year' } };
  }

  return { dateOfIncident: date };
}

type DefinedOptionalFields<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

function omitUndefined<T extends Record<string, unknown>>(value: T): DefinedOptionalFields<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as DefinedOptionalFields<T>;
}

function normalizeDisplacementLiters(value?: string): string | undefined {
  if (!value) return value;
  const numeric = Number(value);
  if (Number.isNaN(numeric)) return value;
  const rounded = Math.round(numeric * 10) / 10;
  return rounded === 0 ? value : String(rounded);
}

/**
 * Wait `ms` before a retry, rejecting with `signal.reason` if `signal` aborts first. Runs on the
 * global `setTimeout` rather than `node:timers/promises`, so fake timers drive it.
 */
function backoff(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Detect an NHTSA empty-result envelope on a 400 response.
 * Different endpoints use different casing:
 *   recallsByVehicle:    { Count, Message, results }  (PascalCase Count/Message)
 *   complaintsByVehicle: { count, message, results }  (lowercase)
 * We accept either casing so both paths return empty success instead of throwing.
 */
function isEmptyResultEnvelope(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  const msg =
    typeof b['Message'] === 'string' ? b['Message'] : (b['message'] as string | undefined);
  const hasResultsArray = Array.isArray(b['results']) || Array.isArray(b['Results']);
  return (
    hasResultsArray &&
    typeof msg === 'string' &&
    msg.toLowerCase().includes('results returned successfully')
  );
}

/** Internal fetchJson init — widens RequestInit.signal to allow `undefined` under exactOptionalPropertyTypes. */
type FetchInit = Omit<RequestInit, 'signal'> & { signal?: AbortSignal | undefined };

export class NhtsaService {
  readonly crashReports = createCrashReportCache();
  private readonly complaints = new ComplaintCache();
  private readonly investigations = new FlatFileCache({
    label: 'NHTSA investigations data',
    load: (read, _inSlot, deadline) =>
      loadInvestigations(read, deadline, (params, signal) =>
        this.fetchJson<unknown>(`${NHTSA_API}/investigations?${params}`, { signal }),
      ),
    timeoutMs: FLAT_FILE_LOAD_TIMEOUT_MS,
    ttlMs: ({ statusNotice }) => (statusNotice ? OPEN_LIST_RECHECK_MS : FLAT_FILE_CACHE_TTL_MS),
  });
  private readonly recallFiles = new FlatFileCache({
    label: 'NHTSA recall data',
    load: (read) =>
      loadRecallIndex(read, { post2010: FLAT_RCL_POST_2010_URL, pre2010: FLAT_RCL_PRE_2010_URL }),
    timeoutMs: FLAT_FILE_LOAD_TIMEOUT_MS,
    ttlMs: FLAT_FILE_CACHE_TTL_MS,
  });
  private readonly completion = new FlatFileCache({
    label: 'NHTSA recall completion data',
    load: loadRecallCompletion,
    timeoutMs: FLAT_FILE_LOAD_TIMEOUT_MS,
    ttlMs: FLAT_FILE_CACHE_TTL_MS,
  });

  // ── HTTP ─────────────────────────────────────────────────────────

  /** A lapsed deadline carries the runtime's message, which never names NHTSA. */
  private async fetchJson<T>(url: string, init?: FetchInit): Promise<T> {
    try {
      return await this.requestJson<T>(url, init);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'TimeoutError')) throw error;
      throw timeout(
        'NHTSA did not respond in time. Retry the request.',
        { endpoint: new URL(url).pathname },
        { cause: error },
      );
    }
  }

  private async requestJson<T>(url: string, init?: FetchInit): Promise<T> {
    const signal = init?.signal ?? undefined;
    let lastError: Error | undefined;
    const endpoint = new URL(url).pathname;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      signal?.throwIfAborted();
      if (attempt > 0) await backoff(RETRY_BASE_MS * 2 ** (attempt - 1), signal);
      const composed = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(url, { ...init, signal: composed });
      } catch (error) {
        signal?.throwIfAborted();
        /** No response at all: the runtime's message ("fetch failed") names neither upstream nor endpoint. */
        lastError =
          error instanceof DOMException && error.name === 'TimeoutError'
            ? timeout(
                `NHTSA did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`,
                { endpoint },
                { cause: error },
              )
            : serviceUnavailable('NHTSA could not be reached.', { endpoint }, { cause: error });
        continue;
      }
      if (res.ok) {
        try {
          return (await res.json()) as T;
        } catch (error) {
          signal?.throwIfAborted();
          if (composed.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
            lastError = timeout(
              'The NHTSA response body timed out.',
              { endpoint },
              { cause: error },
            );
            continue;
          }
          /**
           * A proxy can answer 200 with an HTML page. The parser's message quotes the body on
           * Node, so the failure is reported by status and endpoint, with the parse error as cause.
           */
          lastError =
            error instanceof SyntaxError
              ? serviceUnavailable(
                  `NHTSA returned HTTP ${res.status} with a body that is not JSON.`,
                  { endpoint, status: res.status },
                  { cause: error },
                )
              : serviceUnavailable(
                  'The NHTSA response ended before it could be read.',
                  { endpoint, status: res.status },
                  { cause: error },
                );
          continue;
        }
      }
      if (res.status === 429 || res.status >= 500) {
        lastError = await httpErrorFromResponse(res, { service: 'NHTSA', data: { endpoint } });
        continue;
      }
      if (res.status === 400) {
        // NHTSA returns 400 + a success envelope for valid vehicles with no records:
        // recallsByVehicle:   {"Count":0,"Message":"Results returned successfully","results":[]}
        // complaintsByVehicle: {"count":0,"message":"Results returned successfully","results":[]}
        // Detect case-insensitively — return as empty T rather than throwing.
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          signal?.throwIfAborted();
          throw await httpErrorFromResponse(res, { service: 'NHTSA', data: { endpoint } });
        }
        if (isEmptyResultEnvelope(body)) {
          return body as T;
        }
        throw await httpErrorFromResponse(res, { service: 'NHTSA', data: { endpoint } });
      }
      throw await httpErrorFromResponse(res, { service: 'NHTSA', data: { endpoint } });
    }
    throw lastError ?? new Error(`NHTSA API request failed after ${MAX_RETRIES} retries`);
  }

  // ── Recalls ──────────────────────────────────────────────────────

  /** The caller validates the safety data envelope for the chosen route. */
  getSafetyData(
    path: 'vehicles/byYmmt' | 'safetyIssues/byNhtsaId',
    params: URLSearchParams,
    signal: AbortSignal,
  ): Promise<unknown> {
    return this.fetchJson<unknown>(`${NHTSA_API}/${path}?${params}`, { signal });
  }

  /** Both report files must load before any campaign can use the new counts. */
  getRecallCompletionWithin(waitMs: number, signal?: AbortSignal) {
    return this.completion.getWithin(waitMs, signal);
  }

  /** Fetch all recalls for a specific vehicle (no pagination). */
  async getRecallsByVehicle(
    make: string,
    model: string,
    modelYear: number,
    signal?: AbortSignal,
  ): Promise<Recall[]> {
    const params = new URLSearchParams({ make, model, modelYear: String(modelYear) });
    const data = await this.fetchJson<NhtsaResponse<RawRecallByVehicle>>(
      `${NHTSA_API}/recalls/recallsByVehicle?${params}`,
      { signal },
    );
    return makeRows(data).map(normalizeRecallByVehicle);
  }

  /**
   * Look up the recall campaigns a campaign number names via the direct NHTSA endpoint, in
   * campaign-number order. A full number names one campaign; a 6-character number returns the
   * rows of every campaign it prefixes. The endpoint sends one row per affected
   * make/model/model-year, so each campaign's rows collapse into one record carrying its vehicle
   * list. Empty when no campaign matches.
   */
  async getRecallCampaigns(
    campaignNumber: string,
    signal?: AbortSignal,
  ): Promise<RecallCampaign[]> {
    const params = new URLSearchParams({ campaignNumber });
    const data = await this.fetchJson<NhtsaResponse<RawRecallCampaignDirect>>(
      `${NHTSA_API}/recalls/campaignNumber?${params}`,
      { signal },
    );
    return normalizeRecallCampaigns(makeRows(data));
  }

  /**
   * Search every campaign in the recall flat files, cached for 24 hours. Concurrent cold calls
   * share one load of both files; aborting `signal` rejects only this caller.
   */
  async searchRecallFiles(
    query: RecallSearch,
    signal?: AbortSignal,
    onStale?: (notice: string) => void,
  ): Promise<RecallSearchPage> {
    const { index, ...metadata } = await this.recallFiles.get(signal, onStale);
    return { ...index.search(query), ...metadata };
  }

  /**
   * The model names the recall files list for `make` and `modelYear` (see
   * `RecallIndex.modelNames`), from the index broad searches share. Waits at most
   * {@link REQUEST_TIMEOUT_MS} for its load: `pending` when the load is still running then (it
   * runs on for the cache), `failed` when it failed. Rejects only with `signal.reason`.
   */
  async getRecallModelNames(
    make: string,
    modelYear: number,
    signal?: AbortSignal,
  ): Promise<BoundedLoad<string[]> & { recallFilesModifiedAt?: RecallFilesModifiedAt }> {
    const index = await this.recallFiles.getWithin(REQUEST_TIMEOUT_MS, signal);
    if (index.kind !== 'ready') return index;
    const { index: records, ...metadata } = index.value;
    return { ...index, value: records.modelNames(make, modelYear), ...metadata };
  }

  // ── Complaints ───────────────────────────────────────────────────

  /** Shared, unfiltered vehicle reports. Callers must not sort or edit them in place. */
  getComplaintsByVehicle(
    make: string,
    model: string,
    modelYear: number,
    signal?: AbortSignal,
  ): Promise<Complaint[]> {
    make = requestText(make);
    model = requestText(model);
    const key = JSON.stringify([make.toLowerCase(), model.toLowerCase(), modelYear]);
    return this.complaints.get(
      key,
      async (deadline) => {
        const params = new URLSearchParams({ make, model, modelYear: String(modelYear) });
        const body = await this.fetchJson<unknown>(
          `${NHTSA_API}/complaints/complaintsByVehicle?${params}`,
          { signal: deadline },
        );
        const parsed = complaintResponse.safeParse(body);
        if (!parsed.success)
          throw serviceUnavailable('NHTSA returned an invalid complaint list. Retry the request.');
        return parsed.data.results.map((raw) => normalizeComplaint(raw, modelYear));
      },
      COMPLAINT_DOWNLOAD_TIMEOUT_MS,
      signal,
    );
  }

  /**
   * Distinct model names on NHTSA's products list for a make and model year — the names
   * complaint searches match. The route returns the same rows for every issue type.
   */
  async getProductModels(make: string, modelYear: number, signal?: AbortSignal): Promise<string[]> {
    const params = new URLSearchParams({
      modelYear: String(modelYear),
      make,
      issueType: 'c',
      max: String(PRODUCT_MODELS_MAX),
    });
    const data = await this.fetchJson<NhtsaResponse<RawProductModel>>(
      `${NHTSA_API}/products/vehicle/models?${params}`,
      { signal },
    );
    return distinctNames(makeRows(data).map((r) => r.model));
  }

  // ── Safety Ratings ───────────────────────────────────────────────

  /** Distinct model names NCAP lists for a make and model year — the names its rating search matches. */
  async getSafetyRatingModels(
    modelYear: number,
    make: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const data = await this.fetchJson<NhtsaResponse<RawSafetyRatingModel>>(
      `${NHTSA_API}/SafetyRatings/modelyear/${modelYear}/make/${encodeURIComponent(make)}`,
      { signal },
    );
    return distinctNames(makeRows(data).map((r) => r.Model));
  }

  /** Get NCAP vehicle variants for a make/model/year. */
  async getSafetyRatingVariants(
    modelYear: number,
    make: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<SafetyRatingVariant[]> {
    // NCAP rejects encoded slashes. Keep model separators literal without letting URL resolve dot segments.
    const segments = model.split('/');
    if (segments.some((part) => part === '.' || part === '..')) {
      throw validationError(
        'An NCAP model cannot contain a "." or ".." path segment. Check the model with nhtsa_lookup_vehicles operation="dataset_models".',
      );
    }
    const modelPath = segments.map(encodeURIComponent).join('/');
    const data = await this.fetchJson<NhtsaResponse<RawSafetyRatingVariant>>(
      `${NHTSA_API}/SafetyRatings/modelyear/${modelYear}/make/${encodeURIComponent(make)}/model/${modelPath}`,
      { signal },
    );
    return makeRows(data)
      .filter((r): r is RawSafetyRatingVariant & { VehicleId: number } => r.VehicleId != null)
      .map((r) => ({
        vehicleId: r.VehicleId,
        ...omitUndefined({
          vehicleDescription: normalizeOptionalString(r.VehicleDescription),
        }),
      }));
  }

  /** Get full safety rating detail for a specific vehicle ID. */
  async getSafetyRating(vehicleId: number, signal?: AbortSignal): Promise<SafetyRating | null> {
    const data = await this.fetchJson<NhtsaResponse<RawSafetyRating>>(
      `${NHTSA_API}/SafetyRatings/VehicleId/${vehicleId}`,
      { signal },
    );
    const [raw] = makeRows(data);
    if (!raw) return null;
    if (raw.VehicleId == null) throw serviceUnavailable(INCOMPLETE_RESPONSE_MESSAGE);
    return normalizeSafetyRating(raw);
  }

  // ── VIN Decode ───────────────────────────────────────────────────

  /** A successful empty lookup has no row. An explicit year refusal carries a VPIC message. */
  async decodeVin(
    vin: string,
    modelYear?: number,
    signal?: AbortSignal,
  ): Promise<DecodedVin | null> {
    const yearParam = modelYear ? `&modelyear=${modelYear}` : '';
    const data = await this.fetchJson<VpicResponse<RawVpicDecodedVin>>(
      `${VPIC_API}/vehicles/DecodeVinValues/${encodeURIComponent(vin)}?format=json${yearParam}`,
      { signal },
    );
    const [raw] = makeRows(data);
    if (!raw) return yearRefusal(vin, modelYear, data.Message) ?? null;
    return normalizeDecodedVin(raw, vin);
  }

  /**
   * Batch decode up to 50 VINs via VPIC POST endpoint. VPIC reads `VIN,year` entries joined by
   * `;` from one `DATA` field; the body is form-encoded so that syntax stays inside the field.
   */
  async decodeVinBatch(
    entries: Array<{ vin: string; modelYear?: number }>,
    signal?: AbortSignal,
  ): Promise<DecodedVin[]> {
    const body = new URLSearchParams({
      DATA: entries.map((e) => (e.modelYear ? `${e.vin},${e.modelYear}` : e.vin)).join(';'),
      format: 'json',
    }).toString();
    const data = await this.fetchJson<VpicResponse<RawVpicDecodedVin>>(
      `${VPIC_API}/vehicles/DecodeVINValuesBatch/`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal,
      },
    );
    return makeRows(data).map((result, index) => {
      const entry = entries[index];
      if (entry) {
        const refusal = yearRefusal(entry.vin, entry.modelYear, result.ErrorCode);
        if (refusal) return refusal;
      }
      return normalizeDecodedVin(result, entry?.vin);
    });
  }

  // ── Investigations ───────────────────────────────────────────────

  /**
   * Get all investigations from cache, refreshing if stale (24 h TTL). Concurrent cold calls
   * share one load of FLAT_INV.zip; aborting `signal` rejects only this caller.
   */
  async getInvestigations(
    signal?: AbortSignal,
    onNotice?: (notice: string) => void,
    onModified?: (modifiedAt: string) => void,
  ): Promise<Investigation[]> {
    const { records, investigationsFileModifiedAt, statusNotice } = await this.investigations.get(
      signal,
      onNotice,
    );
    if (statusNotice) onNotice?.(statusNotice);
    if (investigationsFileModifiedAt) onModified?.(investigationsFileModifiedAt);
    return records;
  }

  /**
   * {@link getInvestigations}, waiting at most {@link REQUEST_TIMEOUT_MS} for the shared load:
   * `pending` when it is still running then (it runs on for the cache), `failed` when it failed.
   * Rejects only with `signal.reason`.
   */
  async getInvestigationsWithin(
    signal?: AbortSignal,
  ): Promise<
    BoundedLoad<Investigation[]> & { investigationsFileModifiedAt?: string; statusNotice?: string }
  > {
    const result = await this.investigations.getWithin(REQUEST_TIMEOUT_MS, signal);
    if (result.kind !== 'ready') return result;
    const { records, ...metadata } = result.value;
    return { ...result, value: records, ...metadata };
  }

  // ── VPIC Lookups ─────────────────────────────────────────────────

  /**
   * Get every VPIC make, about 12,400 (a ~600 KB response); nhtsa_lookup_vehicles
   * operation="makes" filters it by name.
   */
  async getAllMakes(signal?: AbortSignal): Promise<VpicMake[]> {
    const data = await this.fetchJson<VpicResponse<{ Make_ID: number; Make_Name: string }>>(
      `${VPIC_API}/vehicles/GetAllMakes?format=json`,
      { signal },
    );
    return makeRows(data).map((r) => ({ makeId: r.Make_ID, makeName: r.Make_Name }));
  }

  /** Get models for a make, optionally filtered by year. */
  async getModels(make: string, modelYear?: number, signal?: AbortSignal): Promise<VpicModel[]> {
    const url = modelYear
      ? `${VPIC_API}/vehicles/GetModelsForMakeYear/make/${encodeURIComponent(make)}/modelyear/${modelYear}?format=json`
      : `${VPIC_API}/vehicles/GetModelsForMake/${encodeURIComponent(make)}?format=json`;
    const data = await this.fetchJson<
      VpicResponse<{ Make_ID: number; Make_Name: string; Model_ID: number; Model_Name: string }>
    >(url, { signal });
    return makeRows(data).map((r) => ({
      modelId: r.Model_ID,
      modelName: r.Model_Name,
      makeId: r.Make_ID,
      makeName: r.Make_Name,
    }));
  }

  /** Get vehicle types for a make (deduplicated by ID). */
  async getVehicleTypes(make: string, signal?: AbortSignal): Promise<VpicVehicleType[]> {
    const data = await this.fetchJson<
      VpicResponse<{ VehicleTypeId: number; VehicleTypeName: string }>
    >(`${VPIC_API}/vehicles/GetVehicleTypesForMake/${encodeURIComponent(make)}?format=json`, {
      signal,
    });
    const seen = new Set<number>();
    return makeRows(data)
      .filter((r) => {
        if (seen.has(r.VehicleTypeId)) return false;
        seen.add(r.VehicleTypeId);
        return true;
      })
      .map((r) => ({
        vehicleTypeId: r.VehicleTypeId,
        vehicleTypeName: r.VehicleTypeName,
      }));
  }

  /**
   * Get manufacturer details by name or ID (partial match supported). VPIC paginates this
   * endpoint at {@link VPIC_MANUFACTURER_PAGE_SIZE} records per page and exposes no match
   * total, so this walks pages until a short page arrives or {@link MANUFACTURER_RESULT_CAP}
   * is reached. A result length at the cap means more matches may remain upstream.
   */
  async getManufacturer(nameOrId: string, signal?: AbortSignal): Promise<VpicManufacturer[]> {
    const manufacturers: VpicManufacturer[] = [];
    for (let page = 1; page <= MANUFACTURER_PAGE_LIMIT; page++) {
      const data = await this.fetchJson<VpicResponse<RawVpicManufacturer>>(
        `${VPIC_API}/vehicles/GetManufacturerDetails/${encodeURIComponent(nameOrId)}?format=json&page=${page}`,
        { signal },
      );
      const results = makeRows(data);
      manufacturers.push(...results.map(normalizeVpicManufacturer));
      if (results.length < VPIC_MANUFACTURER_PAGE_SIZE) break;
    }
    return manufacturers;
  }
}

/** VPIC GetManufacturerDetails row. */
interface RawVpicManufacturer {
  Country: string;
  Mfr_ID: number;
  Mfr_Name: string;
  VehicleTypes: Array<{ IsPrimary: boolean; Name: string; Id?: number }>;
}

// ── Normalization ────────────────────────────────────────────────────

/**
 * Parse a date string that may be DD/MM/YYYY (from the recalls APIs)
 * or ISO 8601 and normalize to YYYY-MM-DD. Returns the original string
 * if parsing fails. Complaints use the opposite MM/DD/YYYY order — see
 * `normalizeComplaintDate`.
 */
function normalizeDate(raw?: string): string {
  if (!raw) return '';
  // DD/MM/YYYY — detect by slash separators with a 4-digit year at end
  const ddmmyyyy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (ddmmyyyy) {
    const [, dd = '', mm = '', yyyy] = ddmmyyyy;
    return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }
  // Already ISO-ish (YYYY-MM-DD or full ISO 8601) — extract date portion
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1] ?? raw;
  return raw;
}

/**
 * Older campaigns send their summary, consequence, and remedy as null and carry their defect
 * text in notes; some recent ones send notes as null. Null and blank text is omitted.
 */
function normalizeRecallByVehicle(r: RawRecallByVehicle): Recall {
  return {
    campaignNumber: r.NHTSACampaignNumber,
    manufacturer: r.Manufacturer,
    component: r.Component,
    ...omitUndefined({
      summary: recallText(r.Summary),
      consequence: recallText(r.Consequence),
      remedy: recallText(r.Remedy),
      notes: recallText(r.Notes),
    }),
    reportReceivedDate: normalizeDate(r.ReportReceivedDate),
    ...(r.parkIt !== undefined ? { parkIt: r.parkIt } : {}),
    ...(r.parkOutSide !== undefined ? { parkOutSide: r.parkOutSide } : {}),
    ...(r.overTheAirUpdate !== undefined ? { overTheAirUpdate: r.overTheAirUpdate } : {}),
  };
}

/** Parse an upstream model-year string; omits blanks, non-integers, and the 9999 placeholder. */
function normalizeModelYear(value?: string): number | undefined {
  const raw = normalizeOptionalString(value);
  if (!raw) return;
  const year = Number(raw);
  if (!Number.isInteger(year) || year === MODEL_YEAR_NOT_APPLICABLE) return;
  return year;
}

/** Keep named parts without a model year, including those interleaved with dated vehicles. */
function collapseAffectedVehicles(rows: RawRecallCampaignDirect[]): AffectedVehicle[] {
  const products = rows.flatMap((row) => {
    const make = normalizeOptionalString(row.Make);
    const model = normalizeOptionalString(row.Model);
    const year = normalizeModelYear(row.ModelYear);
    if (make === undefined && model === undefined && year === undefined) return [];
    return [{ product: omitUndefined({ make, model }), year }];
  });
  return groupProductYears(products).map(({ years, ...product }) => ({
    ...product,
    modelYears: years,
  }));
}

/**
 * Group the campaignNumber endpoint's rows by `NHTSACampaignNumber` — a 6-character number
 * returns the rows of several campaigns, interleaved — and collapse each group into one record,
 * ordered by campaign number.
 */
function normalizeRecallCampaigns(rows: RawRecallCampaignDirect[]): RecallCampaign[] {
  const groups = new Map<string, [RawRecallCampaignDirect, ...RawRecallCampaignDirect[]]>();
  for (const row of rows) {
    const group = groups.get(row.NHTSACampaignNumber);
    if (group) group.push(row);
    else groups.set(row.NHTSACampaignNumber, [row]);
  }
  // Grouping leaves every campaign number distinct, so no two records compare equal.
  return Array.from(groups.values(), normalizeRecallCampaign).sort((a, b) =>
    a.campaignNumber < b.campaignNumber ? -1 : 1,
  );
}

/**
 * Collapse one campaign's rows into one record. The endpoint repeats identical campaign detail
 * on every row of a campaign, so the first row supplies the campaign fields and the whole set
 * supplies `affectedVehicles`. Older campaigns send their summary, consequence, and remedy as
 * null and carry their defect text in notes; some recent ones send notes as null. Null and blank
 * text is omitted.
 */
function normalizeRecallCampaign(
  rows: [RawRecallCampaignDirect, ...RawRecallCampaignDirect[]],
): RecallCampaign {
  const [r] = rows;
  const component = normalizeOptionalString(r.Component);
  const investigationId = normalizeOptionalString(r.NHTSAActionNumber);
  return {
    campaignNumber: r.NHTSACampaignNumber,
    manufacturer: r.Manufacturer,
    ...omitUndefined({
      summary: recallText(r.Summary),
      consequence: recallText(r.Consequence),
      remedy: recallText(r.Remedy),
      notes: recallText(r.Notes),
      potentialUnitsAffected: normalizeOptionalNumber(r.PotentialNumberofUnitsAffected),
    }),
    receivedDate: normalizeDate(r.ReportReceivedDate),
    affectedVehicles: collapseAffectedVehicles(rows),
    ...(component !== undefined ? { component } : {}),
    ...(investigationId !== undefined ? { investigationId } : {}),
    ...(r.parkIt !== undefined ? { parkIt: r.parkIt } : {}),
    ...(r.parkOutSide !== undefined ? { parkOutSide: r.parkOutSide } : {}),
    ...(r.overTheAirUpdate !== undefined ? { overTheAirUpdate: r.overTheAirUpdate } : {}),
  };
}

function normalizeVpicManufacturer(r: RawVpicManufacturer): VpicManufacturer {
  const country = normalizeOptionalString(r.Country);
  const vehicleTypes = (r.VehicleTypes ?? []).flatMap((vt) => {
    const name = normalizeOptionalString(vt.Name);
    if (!name) return [];
    return [vt.Id != null ? { id: vt.Id, name } : { name }];
  });

  return {
    manufacturerId: r.Mfr_ID,
    manufacturerName: r.Mfr_Name,
    ...omitUndefined({ country }),
    vehicleTypes,
  };
}

/**
 * `modelYear` is the year the caller queried, which is also the model year of every complaint
 * the endpoint returns for that query — it is the second bound `resolveIncidentDate` needs.
 */
function normalizeComplaint(r: z.infer<typeof complaintRow>, modelYear?: number): Complaint {
  const dateComplaintFiled = normalizeComplaintDate(r.dateComplaintFiled);
  return omitUndefined({
    odiNumber: normalizeOptionalNumber(r.odiNumber),
    manufacturer: normalizeOptionalString(r.manufacturer),
    crash: typeof r.crash === 'boolean' ? r.crash : undefined,
    fire: typeof r.fire === 'boolean' ? r.fire : undefined,
    numberOfInjuries: normalizeOptionalNumber(r.numberOfInjuries),
    numberOfDeaths: normalizeOptionalNumber(r.numberOfDeaths),
    ...resolveIncidentDate(r.dateOfIncident, dateComplaintFiled, modelYear),
    dateComplaintFiled,
    vin: normalizeOptionalString(r.vin),
    components: normalizeOptionalString(r.components),
    summary: normalizeOptionalString(r.summary),
  });
}

/** NHTSA also sends zero placeholders on older vehicles that have stars. */
function rolloverScore(rating?: string, probability?: number) {
  const stars = normalizeOptionalString(rating);
  if (!stars || stars === 'Not Rated') return;
  const measured = normalizeOptionalNumber(probability);
  return { rating: stars, ...(measured && { probability: measured }) };
}

function normalizeSafetyRating(r: RawSafetyRating): SafetyRating {
  if (r.VehicleId == null) {
    throw new Error('Safety rating response missing VehicleId');
  }

  const vehicleDescription = normalizeOptionalString(r.VehicleDescription);
  const overallRating = normalizeOptionalString(r.OverallRating);
  const frontalOverall = normalizeOptionalString(r.OverallFrontCrashRating);
  const frontalDriverSide = normalizeOptionalString(r.FrontCrashDriversideRating);
  const frontalPassengerSide = normalizeOptionalString(r.FrontCrashPassengersideRating);
  const sideOverall = normalizeOptionalString(r.OverallSideCrashRating);
  const sideDriverSide = normalizeOptionalString(r.SideCrashDriversideRating);
  const sidePassengerSide = normalizeOptionalString(r.SideCrashPassengersideRating);
  const combinedBarrierPoleFront = normalizeOptionalString(
    r['combinedSideBarrierAndPoleRating-Front'],
  );
  const combinedBarrierPoleRear = normalizeOptionalString(
    r['combinedSideBarrierAndPoleRating-Rear'],
  );
  const barrierOverall = normalizeOptionalString(r['sideBarrierRating-Overall']);
  const pole = normalizeOptionalString(r.SidePoleCrashRating);
  const primary = rolloverScore(r.RolloverRating, r.RolloverPossibility);
  const secondary = rolloverScore(r.RolloverRating2, r.RolloverPossibility2);
  const rolloverDrivetrain = secondary ? (primary ? '4x4' : '4x2') : undefined;
  const unrated =
    normalizeOptionalString(r.RolloverRating) ?? normalizeOptionalString(r.RolloverRating2);
  const dynamicTipResult = normalizeOptionalString(r.dynamicTipResult);
  const make = normalizeOptionalString(r.Make);
  const model = normalizeOptionalString(r.Model);
  const modelYear = normalizeOptionalNumber(r.ModelYear);
  const electronicStabilityControl = normalizeOptionalString(r.NHTSAElectronicStabilityControl);
  const forwardCollisionWarning = normalizeOptionalString(r.NHTSAForwardCollisionWarning);
  const laneDepartureWarning = normalizeOptionalString(r.NHTSALaneDepartureWarning);
  const complaintsCount = normalizeOptionalNumber(r.ComplaintsCount);
  const recallsCount = normalizeOptionalNumber(r.RecallsCount);
  const investigationCount = normalizeOptionalNumber(r.InvestigationCount);

  return {
    vehicleId: r.VehicleId,
    ...(make && model && modelYear && { lookup: { make, model, modelYear } }),
    ...omitUndefined({
      vehicleDescription,
      overallRating,
      complaintsCount,
      recallsCount,
      investigationCount,
    }),
    frontalCrash: omitUndefined({
      overall: frontalOverall,
      driverSide: frontalDriverSide,
      passengerSide: frontalPassengerSide,
    }),
    sideCrash: omitUndefined({
      overall: sideOverall,
      driverSide: sideDriverSide,
      passengerSide: sidePassengerSide,
      combinedBarrierPoleFront,
      combinedBarrierPoleRear,
      barrierOverall,
      pole,
    }),
    rollover: {
      ...(rolloverDrivetrain && { drivetrain: rolloverDrivetrain }),
      ...(primary ?? secondary ?? omitUndefined({ rating: unrated })),
      ...(primary && secondary && { twoWheelDrive: secondary }),
      ...(dynamicTipResult && { dynamicTipResult }),
    },
    adasFeatures: omitUndefined({
      electronicStabilityControl,
      forwardCollisionWarning,
      laneDepartureWarning,
    }),
  };
}

/** VPIC puts the same rejection in the single response's Message and the batch row's ErrorCode. */
function yearRefusal(
  vin: string,
  year: number | undefined,
  message: string | undefined,
): DecodedVin | undefined {
  if (!year || year >= 1981 || !message?.trim().startsWith('ERROR:')) return;
  return { vin, modelYear: String(year), errorText: message.trim() };
}

function normalizeDecodedVin(r: RawVpicDecodedVin, fallbackVin?: string): DecodedVin {
  const vin = normalizeOptionalString(r.VIN) ?? normalizeOptionalString(fallbackVin) ?? '';
  const make = normalizeOptionalString(r.Make);
  const model = normalizeOptionalString(r.Model);
  const modelYear = normalizeOptionalString(r.ModelYear);
  const bodyClass = normalizeOptionalString(r.BodyClass);
  const vehicleType = normalizeOptionalString(r.VehicleType);
  const driveType = normalizeOptionalString(r.DriveType);
  const engineCylinders = normalizeOptionalString(r.EngineCylinders);
  const engineDisplacementL = normalizeDisplacementLiters(normalizeOptionalString(r.DisplacementL));
  const engineHP = normalizeOptionalString(r.EngineHP);
  const fuelType = normalizeOptionalString(r.FuelTypePrimary);
  const trim = normalizeOptionalString(r.Trim);
  const manufacturer = normalizeOptionalString(r.Manufacturer);
  const plantCity = normalizeOptionalString(r.PlantCity);
  const plantState = normalizeOptionalString(r.PlantState);
  const plantCountry = normalizeOptionalString(r.PlantCountry);
  const airBagLocFront = normalizeOptionalString(r.AirBagLocFront);
  const airBagLocSide = normalizeOptionalString(r.AirBagLocSide);
  const airBagLocCurtain = normalizeOptionalString(r.AirBagLocCurtain);
  const airBagLocKnee = normalizeOptionalString(r.AirBagLocKnee);
  const electronicStabilityControl = normalizeOptionalString(r.ESC);
  const abs = normalizeOptionalString(r.ABS);
  const tractionControl = normalizeOptionalString(r.TractionControl);
  const errorCode = normalizeOptionalString(r.ErrorCode);
  const errorText = normalizeOptionalString(r.ErrorText);

  return {
    vin,
    ...omitUndefined({
      make,
      model,
      modelYear,
      bodyClass,
      bodyCabType: normalizeOptionalString(r.BodyCabType),
      series: normalizeOptionalString(r.Series),
      series2: normalizeOptionalString(r.Series2),
      gvwr: normalizeOptionalString(r.GVWR),
      additionalErrorText: normalizeOptionalString(r.AdditionalErrorText),
      possibleValues: normalizeOptionalString(r.PossibleValues),
      suggestedVin: normalizeOptionalString(r.SuggestedVIN),
      vehicleType,
      driveType,
      engineCylinders,
      engineDisplacementL,
      engineHP,
      fuelType,
      trim,
      manufacturer,
      plantCity,
      plantState,
      plantCountry,
      airBagLocFront,
      airBagLocSide,
      airBagLocCurtain,
      airBagLocKnee,
      airBagLocSeatCushion: normalizeOptionalString(r.AirBagLocSeatCushion),
      electronicStabilityControl,
      abs,
      tractionControl,
      tpmsType: normalizeOptionalString(r.TPMS),
      crashImminentBraking: normalizeOptionalString(r.CIB),
      dynamicBrakeSupport: normalizeOptionalString(r.DynamicBrakeSupport),
      pedestrianAutomaticEmergencyBraking: normalizeOptionalString(
        r.PedestrianAutomaticEmergencyBraking,
      ),
      forwardCollisionWarning: normalizeOptionalString(r.ForwardCollisionWarning),
      laneDepartureWarning: normalizeOptionalString(r.LaneDepartureWarning),
      laneKeepingAssistance: normalizeOptionalString(r.LaneKeepSystem),
      laneCenteringAssistance: normalizeOptionalString(r.LaneCenteringAssistance),
      blindSpotWarning: normalizeOptionalString(r.BlindSpotMon),
      blindSpotIntervention: normalizeOptionalString(r.BlindSpotIntervention),
      rearCrossTrafficAlert: normalizeOptionalString(r.RearCrossTrafficAlert),
      backupCamera: normalizeOptionalString(r.RearVisibilitySystem),
      rearAutomaticEmergencyBraking: normalizeOptionalString(r.RearAutomaticEmergencyBraking),
      parkingAssist: normalizeOptionalString(r.ParkAssist),
      adaptiveCruiseControl: normalizeOptionalString(r.AdaptiveCruiseControl),
      errorCode,
      errorText,
    }),
  };
}

/** Format a YYYYMMDD date string from the flat file to YYYY-MM-DD; anything else is absent. */
function formatFlatDate(raw: string): string | undefined {
  if (!/^\d{8}$/.test(raw)) return;
  const y = raw.slice(0, 4);
  const m = raw.slice(4, 6);
  const d = raw.slice(6, 8);
  return `${y}-${m}-${d}`;
}

/**
 * An investigation while its rows load: the record, whose four association arrays the loader
 * always creates, and the keys of the vehicle associations it already holds.
 */
interface InvestigationDraft {
  readonly record: Investigation &
    Required<Pick<Investigation, 'components' | 'makes' | 'models' | 'years'>>;
  readonly vehicleKeys: Set<string>;
}

/**
 * Group every FLAT_INV.zip row by NHTSA action number, then order the records once, so the
 * cache holds them newest-opened first: `openDate` descending, `nhtsaId` descending within a
 * day, records with no open date last. Each record's `years` is ascending.
 */
async function loadInvestigations(
  read: ReadFlatFile,
  deadline: AbortSignal,
  fetchPage: Parameters<typeof openInvestigations>[0],
) {
  const grouped = new Map<string, InvestigationDraft>();
  // The optional list must neither hold the bulk slot nor wait behind a large archive.
  const status = new AbortController();
  // Leave time for the profile's 30-second wait to return the bulk result on list failure.
  const statusDeadline = AbortSignal.any([deadline, status.signal, AbortSignal.timeout(20_000)]);
  const [open, investigationsFileModifiedAt] = await Promise.all([
    openInvestigations(fetchPage, statusDeadline),
    read(ODI_FLAT_INV_URL, (row) => mergeFlatInvRow(row, grouped)),
  ]).finally(() => status.abort());
  const investigations = Array.from(grouped, ([id, { record }]) => {
    if (!record.closeDate && open) {
      if (open.has(id.toUpperCase())) record.listedOpen = true;
      else record.status = 'U';
    }
    record.years.sort((a, b) => a - b);
    return record;
  });
  investigations.sort(
    (a, b) =>
      descendingAbsentLast(a.openDate, b.openDate) || descendingAbsentLast(a.nhtsaId, b.nhtsaId),
  );
  return {
    records: investigations,
    ...(!open && {
      statusNotice:
        'NHTSA’s open list was unavailable or incomplete. O includes every investigation without a bulk close date, so its status is unknown. U returns no rows. Use O to find investigations without a close date.',
    }),
    ...(investigationsFileModifiedAt && { investigationsFileModifiedAt }),
  };
}

/** Descending string order, with an absent value after every present one. */
function descendingAbsentLast(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return a < b ? 1 : -1;
}

/**
 * Merge one TAB-delimited FLAT_INV row into the grouped investigations map.
 * Multiple rows share an NHTSA action number (one row per make/model/year/component
 * association) — they collapse into a single record with distinct value arrays.
 * Layout (0-indexed): 0 NHTSA ID, 1 MAKE, 2 MODEL, 3 YEAR (9999 or not four digits =
 * unknown), 4 COMPONENT, 5 MFR_NAME, 6 OPEN DATE (YYYYMMDD; anything else = absent),
 * 7 CLOSE DATE (likewise), 8 CAMPNO, 9 SUBJECT, 10 SUMMARY.
 * Every row adds its association fields, manufacturer, and campaign, each kept once in
 * first-seen order, and its make/model/year as one vehicle association. The dates, subject,
 * and summary come from an action number's first row; later rows never decode the summary
 * they repeat.
 */
function mergeFlatInvRow(row: FlatFileRow, grouped: Map<string, InvestigationDraft>): void {
  if (row.fieldCount < 6) return;
  const nhtsaId = row.field(0);
  if (!nhtsaId) return;

  let draft = grouped.get(nhtsaId);
  if (draft === undefined) {
    draft = { record: openFlatInvRecord(nhtsaId, row), vehicleKeys: new Set() };
    grouped.set(nhtsaId, draft);
  }
  const { record, vehicleKeys } = draft;

  const make = addDistinct(record.makes, row.field(1));
  const model = addDistinct(record.models, row.field(2));
  const yearStr = row.field(3);
  const year = /^\d{4}$/.test(yearStr) && yearStr !== '9999' ? Number(yearStr) : undefined;
  if (year !== undefined && !record.years.includes(year)) record.years.push(year);
  addDistinct(record.components, row.field(4));
  const manufacturer = row.field(5);
  if (manufacturer) {
    record.manufacturers ??= [];
    addDistinct(record.manufacturers, manufacturer);
  }
  const campaign = row.field(8);
  if (campaign) {
    record.recallCampaigns ??= [];
    addDistinct(record.recallCampaigns, campaign);
  }

  if (!make && !model && year === undefined) return;
  const key = `${make}\t${model}\t${year ?? ''}`;
  if (vehicleKeys.has(key)) return;
  vehicleKeys.add(key);
  record.vehicles.push({
    ...(make ? { make } : {}),
    ...(model ? { model } : {}),
    ...(year !== undefined ? { year } : {}),
  });
}

/** The record an action number's first row opens: its type, status, dates, subject, and summary. */
function openFlatInvRecord(nhtsaId: string, row: FlatFileRow): InvestigationDraft['record'] {
  const openRaw = row.field(6);
  const openDate = openRaw ? formatFlatDate(openRaw) : undefined;
  const closeRaw = row.field(7);
  const closeDate = closeRaw ? formatFlatDate(closeRaw) : undefined;
  const subject = row.field(9) || undefined;
  const summary = row.field(10) || undefined;
  const investigationType = nhtsaId.match(/^([A-Z]+)/)?.[1];

  return {
    nhtsaId,
    status: closeDate ? 'C' : 'O',
    makes: [],
    models: [],
    years: [],
    components: [],
    vehicles: [],
    ...(investigationType !== undefined ? { investigationType } : {}),
    ...(openDate !== undefined ? { openDate } : {}),
    ...(closeDate !== undefined ? { closeDate } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

/**
 * Add a nonblank `value` to `list` unless the list already holds an equal string, and return the
 * string the list holds, so a value repeated across rows is retained as one string wherever it
 * is kept. A blank `value` is returned as is and never added.
 */
function addDistinct(list: string[], value: string): string {
  if (!value) return value;
  const held = list.find((item) => item === value);
  if (held !== undefined) return held;
  list.push(value);
  return value;
}

// ── Init / Accessor ──────────────────────────────────────────────────

let _service: NhtsaService | undefined;

export function initNhtsaService(): void {
  _service = new NhtsaService();
}

export function getNhtsaService(): NhtsaService {
  if (!_service)
    throw new Error('NhtsaService not initialized — call initNhtsaService() in setup()');
  return _service;
}
