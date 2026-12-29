/**
 * @fileoverview Latest public SGO incident filings across current and archived NHTSA data.
 * @module services/nhtsa/crash-reports
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { CsvError, parse } from 'csv-parse/sync';
import { FLAT_FILE_CACHE_TTL_MS, FlatFileCache } from './flat-file.js';

const ROOT = 'https://static.nhtsa.gov/odi/ffdd/sgo-2021-01/';
const FILE_LIMIT_BYTES = 16 * 1024 * 1024;
const DEADLINE_MS = 48_000;

const text = z.string().trim();
const filing = z.object({
  'Report ID': text.regex(/^\d+-\d+$/),
  'Report Version': text.regex(/^\d+$/).transform(Number).pipe(z.int().positive()),
  'Report Type': text.min(1),
  'Same Incident ID': text,
  'Reporting Entity': text,
  'Automation System Engaged?': text,
  /** The archived files have no such column. */
  'Engagement Status': text.optional(),
  Make: text,
  Model: text,
  'Model Year': text,
  'Incident Date': text,
  State: text,
  City: text,
  'Crash With': text,
  'Highest Injury Severity Alleged': text,
  Narrative: text,
  'Narrative - CBI?': text,
});
type Filing = z.infer<typeof filing>;

/** Categories shared by the input filter and each report. */
export const crashSystem = z.enum(['driver_assistance', 'automated_driving', 'other']);

/** Only public report fields cross the tool boundary. */
export const crashReportSchema = z.object({
  reportId: z.string().describe('NHTSA report ID without the version suffix.'),
  reportVersion: z.number().describe('Latest published version.'),
  incidentId: z.string().optional().describe('Same Incident ID linking reports of one crash.'),
  reportingEntity: z.string().optional().describe('Organization filing the report.'),
  system: crashSystem.describe(
    'Highest-level automation system engaged at any time from 30 seconds before the crash through its end, as reported. "other" when the filing verified that none was engaged or leaves engagement or the system unknown.',
  ),
  filedSystem: z
    .string()
    .optional()
    .describe('System named in the filing, e.g. ADAS or ADS, even if it was not engaged.'),
  engagementStatus: z
    .string()
    .optional()
    .describe(
      'Engagement as filed, e.g. Verified Engaged, Alleged Engaged or Verified Not Engaged. Archived filings have no status.',
    ),
  engagementUnknown: z
    .boolean()
    .describe(
      'True if the filing neither identifies an engaged ADAS or ADS nor verifies that none was engaged.',
    ),
  make: z.string().optional().describe('Subject vehicle make.'),
  model: z.string().optional().describe('Subject vehicle model.'),
  modelYear: z.number().optional().describe('Subject vehicle model year.'),
  incidentMonth: z.string().optional().describe('Incident month as YYYY-MM, omitted if unknown.'),
  state: z.string().optional().describe('State or territory code.'),
  city: z.string().optional().describe('Incident city.'),
  crashWith: z.string().optional().describe('What the vehicle collided with.'),
  severity: z.string().optional().describe('Highest injury severity alleged, as filed.'),
  redactedFields: z
    .array(z.string())
    .describe('Fields with redactions or confidentiality claims, including partial redactions.'),
  narrative: z.string().optional().describe('Published narrative, when requested and available.'),
});
type CrashReport = z.infer<typeof crashReportSchema>;

const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function monthOf(date: string): string | undefined {
  if (date === 'JAN-1900' || !/^[A-Z]{3}-\d{4}$/.test(date)) return;
  const month = months.indexOf(date.slice(0, 3)) + 1;
  return month ? `${date.slice(4)}-${String(month).padStart(2, '0')}` : undefined;
}

/** Some published markers have unmatched brackets or a trailing period. */
const marker =
  /\[?REDACTED(?:, MAY CONTAIN)?(?: CONFIDENTIAL BUSINESS INFORMATION)?\]*|\[X{2,}[\]}]/gi;

function normalize(row: Filing): CrashReport {
  const redactedFields: string[] = [];
  function publicValue(field: keyof CrashReport, value: string): string | undefined {
    const remainder = value.replace(marker, '');
    if (remainder !== value || (field === 'narrative' && row['Narrative - CBI?'] === 'Y')) {
      redactedFields.push(field);
      if (!/[\p{L}\p{N}]/u.test(remainder)) return;
    }
    return value || undefined;
  }
  const filedSystem = row['Automation System Engaged?'];
  const status = row['Engagement Status'];
  const notEngaged = status === 'Verified Not Engaged';
  const system =
    notEngaged || status?.startsWith('Unknown')
      ? 'other'
      : filedSystem === 'ADAS'
        ? 'driver_assistance'
        : filedSystem === 'ADS'
          ? 'automated_driving'
          : 'other';
  const year = publicValue('modelYear', row['Model Year']);
  return {
    reportId: row['Report ID'],
    reportVersion: row['Report Version'],
    incidentId: publicValue('incidentId', row['Same Incident ID']),
    reportingEntity: publicValue('reportingEntity', row['Reporting Entity']),
    system,
    filedSystem: filedSystem || undefined,
    engagementStatus: status || undefined,
    engagementUnknown: system === 'other' && !notEngaged,
    make: publicValue('make', row.Make),
    model: publicValue('model', row.Model),
    modelYear: year && /^\d{4}$/.test(year) ? Number(year) : undefined,
    incidentMonth: monthOf(publicValue('incidentMonth', row['Incident Date']) ?? ''),
    state: publicValue('state', row.State),
    city: publicValue('city', row.City),
    crashWith: publicValue('crashWith', row['Crash With']),
    severity: publicValue('severity', row['Highest Injury Severity Alleged']),
    narrative: publicValue('narrative', row.Narrative)?.replaceAll(/\r\n?/g, '\n'),
    redactedFields,
  };
}

async function readCsv(url: string, signal: AbortSignal, latest: Map<string, Filing>) {
  const response = await fetchWithTimeout(
    url,
    DEADLINE_MS,
    requestContextService.createRequestContext({ operation: 'readCrashReports' }),
    { signal, errorBodyLimit: 0 },
  );
  const unreadable = () => serviceUnavailable('NHTSA returned an unreadable crash report file.');
  if (!response.body) throw unreadable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > FILE_LIMIT_BYTES)
      throw serviceUnavailable('NHTSA crash report file exceeds the 16 MiB read limit.');
    chunks.push(chunk);
  }
  const encoding =
    url.includes('/Archive-2021-2025/') && url.endsWith('_ADAS.csv') ? 'windows-1252' : 'utf-8';
  let csv: string;
  try {
    csv = new TextDecoder(encoding, { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch (error) {
    if (error instanceof TypeError) throw unreadable();
    throw error;
  }
  let records = 0;
  try {
    parse(csv, {
      // Both archives contain literal quotes inside otherwise unquoted narratives.
      relax_quotes: url.includes('/Archive-2021-2025/') && !url.endsWith('_OTHER.csv'),
      skip_empty_lines: true,
      columns: (names: string[]) =>
        names.map((name) => (Object.hasOwn(filing.shape, name) ? name : false)),
      on_record(record: unknown) {
        const result = filing.safeParse(record);
        if (!result.success) throw unreadable();
        const row = result.data;
        const previous = latest.get(row['Report ID']);
        if (!previous || previous['Report Version'] < row['Report Version'])
          latest.set(row['Report ID'], row);
        records++;
        return null;
      },
    });
  } catch (error) {
    // Parser diagnostics can contain entire rows, including fields outside the public projection.
    if (error instanceof CsvError) throw unreadable();
    throw error;
  }
  if (!records) throw unreadable();
}

/** Refresh all six sources atomically. A revision may move to another file. */
export function createCrashReportCache() {
  return new FlatFileCache({
    label: 'NHTSA crash report data',
    timeoutMs: DEADLINE_MS,
    ttlMs: FLAT_FILE_CACHE_TTL_MS,
    async load(_read, inSlot) {
      const latest = new Map<string, Filing>();
      for (const folder of ['', 'Archive-2021-2025/']) {
        for (const group of ['ADAS', 'ADS', 'OTHER']) {
          const url = `${ROOT}${folder}SGO-2021-01_Incident_Reports_${group}.csv`;
          await inSlot((signal) => readCsv(url, signal, latest));
        }
      }
      return [...latest.values()]
        .filter((row) => row['Report Type'] !== 'No New or Updated Incident Reports')
        .map(normalize)
        .sort(
          (a, b) =>
            (b.incidentMonth ?? '').localeCompare(a.incidentMonth ?? '') ||
            a.reportId.localeCompare(b.reportId),
        );
    },
  });
}
