/**
 * @fileoverview SGO search through the production loader, cache and tool contract.
 * @module tests/mcp-server/tools/definitions/search-crash-reports.tool
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as config from '@/config/server-config.js';
import { searchCrashReports } from '@/mcp-server/tools/definitions/search-crash-reports.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from '../../../helpers/content.js';
import { crashCsv } from '../../../helpers/crash-csv.js';

const fetch = vi.fn<(url: string) => Promise<Response>>();
const call = (args: Parameters<typeof runToolContract<typeof searchCrashReports>>[1]) =>
  runToolContract(searchCrashReports, args);
const noCrash = { 'Report ID': '1-1', 'Report Type': 'No New or Updated Incident Reports' };
beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal(
    'fetch',
    fetch.mockReset().mockImplementation(async () => new Response(crashCsv([noCrash]))),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('selects revisions across files before matching and reads both file encodings', async () => {
  const latest = crashCsv([{ 'Report Version': '10', Narrative: 'Driver@s "left" light' }]).replace(
    '"Driver@s ""left"" light"',
    'Driver@s "left" light',
  );
  const bytes = new TextEncoder().encode(latest);
  bytes[latest.indexOf('@')] = 0x92;
  fetch.mockImplementation(async (url) => {
    if (url.endsWith('/Archive-2021-2025/SGO-2021-01_Incident_Reports_ADAS.csv'))
      return new Response(bytes);
    if (url.endsWith('_ADS.csv'))
      return new Response(
        crashCsv([
          { 'Report Version': '9', Make: 'Older' },
          { 'Report ID': '2-2', City: 'San José' },
        ]),
      );
    return new Response(crashCsv([noCrash]));
  });
  const detail = await call({ reportId: '123–456-9', includeNarrative: false });
  expect(detail.structuredContent).toMatchObject({
    reportCount: 1,
    reports: [{ reportId: '123-456', reportVersion: 10, narrative: 'Driver’s "left" light' }],
  });
  expect(readerText(detail.content)).toContain('Driver’s "left" light');
  const other = await call({ reportId: '2-2' });
  expect(other.structuredContent).toMatchObject({
    reports: [{ system: 'driver_assistance', engagementUnknown: false, city: 'San José' }],
  });
  expect(readerText(other.content)).toContain('San José');
  expect((await call({ make: 'Older' })).structuredContent).toMatchObject({ reportCount: 0 });
  expect(new Set(fetch.mock.calls.map(([url]) => url)).size).toBe(6);
  expect(fetch).toHaveBeenCalledTimes(6);
  initNhtsaService();
  await call({});
  expect(fetch).toHaveBeenCalledTimes(12);
});

it('groups both forms of severity, counts IDs once and preserves totals beyond the end', async () => {
  const labels = [
    'Fatality',
    'Serious',
    'Serious W/ Hospitalization',
    'Serious W/O Hospitalization',
    'Moderate',
    'Moderate W/ Hospitalization',
    'Moderate W/O Hospitalization',
    'Minor',
    'Minor W/ Hospitalization',
    'Minor W/O Hospitalization',
    'No Injuries Reported',
    'No Injured Reported',
    'Property Damage. No Injured Reported',
    'Unknown',
    '',
  ];
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv(
        labels.map((label, index) => ({
          'Report ID': `2-${index}`,
          'Same Incident ID': index > 12 ? ' ' : index === 0 ? 'unique' : 'shared',
          'Highest Injury Severity Alleged': label,
        })),
      ),
    ),
  );
  const totals = {
    reportCount: 15,
    incidentCount: 2,
    reportsWithoutIncidentId: 2,
    severityCounts: { fatality: 1, serious: 3, moderate: 3, minor: 3, no_injury: 3, unknown: 2 },
  };
  const page = await call({ limit: 1 });
  expect(page.structuredContent).toMatchObject({ ...totals, nextOffset: 1, returned: 1 });
  const text = readerText(page.content);
  for (const value of [
    'fatality 1',
    'no_injury 3',
    'unknown 2',
    'Reports without incident ID: 2',
    'Distinct known incidents: 2',
    'offset=1',
    'lack exposure data',
    'unverified',
  ])
    expect(text).toContain(value);
  const beyond = await call({ offset: 15 });
  expect(beyond.structuredContent).toMatchObject({ ...totals, limit: 20, reports: [] });
  expect(beyond.structuredContent).not.toHaveProperty('nextOffset');
  expect(readerText(beyond.content)).toContain('smaller offset');
  expect((await call({ severity: 'unknown' })).structuredContent).toMatchObject({
    reportCount: 2,
    incidentCount: 0,
  });
});

it('combines all filters, matches the entire boundary month and counts only otherwise matching unknown dates', async () => {
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {},
        { 'Report ID': '2-1', 'Incident Date': 'JAN-1900' },
        { 'Report ID': '2-2', 'Incident Date': '' },
        { 'Report ID': '2-3', 'Incident Date': 'MAR-2022' },
        { 'Report ID': '2-4', 'Incident Date': 'MAY-2022' },
        { 'Report ID': '2-5', 'Incident Date': '', State: 'NY' },
        { 'Report ID': '2-6', Make: 'Other' },
        { 'Report ID': '2-7', Model: 'Accord Plus' },
        { 'Report ID': '2-8', 'Model Year': '2004' },
        { 'Report ID': '2-9', 'Reporting Entity': 'Other' },
        { 'Report ID': '2-10', 'Automation System Engaged?': 'ADS' },
        { 'Report ID': '2-11', Narrative: 'first additional line, second' },
        { 'Report ID': '2-12', Narrative: 'first line' },
      ]),
    ),
  );
  const args = {
    make: 'hONda',
    model: ' ACCORD ',
    modelYear: 2003,
    state: 'wa',
    reportingEntity: 'AMPL',
    query: 'SECOND “first LINE”',
    severity: 'serious',
    system: 'driver_assistance',
    dateRange: { after: '2022-04-20', before: '2022-04-20' },
  } as const;
  const result = await call(args);
  expect(result.structuredContent).toMatchObject({
    reportCount: 1,
    excludedUndated: 2,
    reports: [{ incidentMonth: '2022-04', state: 'WA', severity: 'Serious W/O Hospitalization' }],
  });
  expect(result.structuredContent).not.toHaveProperty('reports.0.narrative');
  const text = readerText(result.content);
  for (const value of [
    'Excluded 2',
    '2022-04',
    'Serious W/O Hospitalization',
    'Example, Inc.',
    '2003',
    'Accord',
    'Seattle',
    'Vehicle',
    'shared',
  ])
    expect(text).toContain(value);
  expect(text).not.toContain('second "line"');
  const detail = await call({ ...args, includeNarrative: true });
  expect(detail.structuredContent).toMatchObject({
    reports: [{ narrative: 'First line,\nsecond "line".' }],
  });
  expect(readerText(detail.content)).toContain('First line,\nsecond "line".');
  expect(JSON.stringify(detail)).not.toContain('private@example.org');
  expect((await call({ dateRange: { after: ' ' } })).structuredContent).toMatchObject({
    excludedUndated: 0,
    reportCount: 13,
  });
});

it('distinguishes unknown engagement, confidential narratives and partial redactions', async () => {
  const marker = '[REDACTED, MAY CONTAIN CONFIDENTIAL BUSINESS INFORMATION]';
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv(
        [
          marker,
          `${marker}]`,
          'REDACTED CONFIDENTIAL BUSINESS INFORMATION]',
          `${marker}.`,
          '[XXX]',
          'Public [XXX] text',
          'Public CBI text',
          `Public ${marker} remainder`,
          '',
        ].map((Narrative, i) => ({
          'Report ID': `3-${i}`,
          Narrative,
          'Narrative - CBI?': i === 6 || i === 8 ? 'Y' : '',
          'Automation System Engaged?': i % 2 ? 'Unknown, see Narrative' : '',
        })),
      ),
    ),
  );
  const result = await call({ system: 'other', includeNarrative: true });
  expect(result.structuredContent).toMatchObject({
    reportCount: 9,
    reports: Array.from({ length: 9 }, () => ({
      redactedFields: ['narrative'],
      engagementUnknown: true,
      system: 'other',
    })),
  });
  for (const i of [0, 1, 2, 3, 4, 8])
    expect(result.structuredContent).not.toHaveProperty(`reports.${i}.narrative`);
  const text = readerText(result.content);
  for (const value of [
    'Public [XXX] text',
    'Public CBI text',
    `Public ${marker} remainder`,
    'Engagement unknown: true',
    'Redacted fields: narrative',
  ])
    expect(text).toContain(value);
  expect((await call({ query: 'public' })).structuredContent).toMatchObject({ reportCount: 3 });
});

it('counts a named system as engaged unless the filing verified otherwise or left it unknown', async () => {
  const cases = [
    ['ADAS', 'Verified Engaged', 'driver_assistance', false],
    ['ADS', 'Alleged Engaged', 'automated_driving', false],
    ['ADAS', '', 'driver_assistance', false],
    ['ADAS', 'Verified Not Engaged', 'other', false],
    ['ADS', 'Unknown - see Narrative', 'other', true],
    ['Unknown, see Narrative', 'Verified Not Engaged', 'other', false],
    ['Unknown, see Narrative', 'Verified Engaged', 'other', true],
  ] as const;
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv(
        cases.map(([named, status], i) => ({
          'Report ID': `4-${i}`,
          'Automation System Engaged?': named,
          'Engagement Status': status,
        })),
      ),
    ),
  );
  for (const [i, [named, status, system, engagementUnknown]] of cases.entries()) {
    const detail = await call({ reportId: `4-${i}` });
    expect(detail.structuredContent).toMatchObject({
      reports: [
        {
          system,
          engagementUnknown,
          filedSystem: named,
          ...(status && { engagementStatus: status }),
        },
      ],
    });
    const text = readerText(detail.content);
    expect(text).toContain(`Filed as: ${named}`);
    expect(text).toContain(`Engagement status: ${status || 'Not available'}`);
  }
  expect((await call({ system: 'driver_assistance' })).structuredContent).toMatchObject({
    reportCount: 2,
  });
});

it('reads archived filings, which name a system without an engagement status', async () => {
  fetch.mockResolvedValueOnce(new Response(crashCsv()));
  const archived = await call({ system: 'driver_assistance' });
  expect(archived.structuredContent).toMatchObject({
    reportCount: 1,
    reports: [{ filedSystem: 'ADAS', engagementUnknown: false }],
  });
  expect(archived.structuredContent).toHaveProperty('reports.0.engagementStatus', undefined);
  expect(readerText(archived.content)).toContain('Engagement status: Not available');
});

it('says how many reports leave the severity counts incomplete', async () => {
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([{}, { 'Report ID': '2-1', 'Highest Injury Severity Alleged': 'Unknown' }]),
    ),
  );
  const partial = await call({});
  const notice = 'Severity is unknown on 1 of 2 matching reports';
  expect(partial.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
  expect(readerText(partial.content)).toContain(notice);
  expect((await call({ severity: 'serious' })).structuredContent).toMatchObject({
    notice: expect.not.stringContaining('Severity is unknown'),
  });
});

it('counts a single excluded report in the singular', async () => {
  fetch.mockResolvedValueOnce(
    new Response(crashCsv([{}, { 'Report ID': '2-1', 'Incident Date': '' }])),
  );
  const result = await call({ dateRange: { after: '2022-01-01' } });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('Excluded 1 report with an unknown incident month.'),
  });
});

it('clamps large pages and distinguishes no matches from a quoted empty query', async () => {
  fetch.mockResolvedValueOnce(
    new Response(crashCsv(Array.from({ length: 51 }, (_, i) => ({ 'Report ID': `5-${i}` })))),
  );
  const page = await call({ limit: 51 });
  expect(page.structuredContent).toMatchObject({ reportCount: 51, returned: 50, nextOffset: 50 });
  expect(readerText(page.content)).toContain('continue at offset=50');
  expect(readerText((await call({ query: '""' })).content)).toContain('Supply words');
  expect(readerText((await call({ reportId: '7-7' })).content)).toContain('No reports match');
});

it.each([
  [{ reportId: '1-2-3-4' }, 'invalid_report_id', 'Use a report ID'],
  [{ dateRange: { after: '2025-02-29' } }, 'invalid_date', 'calendar-valid'],
  [
    { dateRange: { after: '2026-02-02', before: '2026-02-01' } },
    'inverted_date_range',
    'Set after',
  ],
  [{ limit: 51 }, 'limit_too_large', 'limit of 50'],
] as const)('rejects %j before fetching with actionable guidance', async (args, reason, hint) => {
  vi.spyOn(config, 'getServerConfig').mockReturnValue({
    ...config.getServerConfig(),
    clampLimits: false,
  });
  const result = await call(args);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(readerText(result.content)).toContain(hint);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  'empty',
  'header only',
  'malformed quote',
  'missing field',
  'invalid version',
  'invalid encoding',
  'oversized',
])('rejects %s data without exposing source fields', async (kind) => {
  const bodies = new Map([
    ['empty', ''],
    ['header only', crashCsv([])],
    ['malformed quote', `${crashCsv()}"`],
    ['missing field', crashCsv().replace(',"private@example.org"', '')],
    ['invalid version', crashCsv([{ 'Report Version': '1e3' }])],
  ]);
  const body =
    kind === 'oversized'
      ? new Uint8Array(16 * 1024 * 1024 + 1)
      : kind === 'invalid encoding'
        ? new Uint8Array([0xff])
        : bodies.get(kind);
  fetch.mockResolvedValueOnce(new Response(body));
  const result = await call({});
  expect(result.isError).toBe(true);
  expect(readerText(result.content)).toContain(kind === 'oversized' ? '16 MiB' : 'unreadable');
  expect(JSON.stringify(result)).not.toContain('private@example.org');
});

it('keeps the complete prior snapshot when a later source fails during refresh', async () => {
  vi.useFakeTimers();
  fetch.mockResolvedValueOnce(new Response(crashCsv()));
  expect((await call({})).structuredContent).toMatchObject({ reportCount: 1 });
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  fetch
    .mockResolvedValueOnce(new Response(crashCsv([{ 'Report ID': '2-2' }])))
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
  const refreshing = await call({});
  expect(readerText(refreshing.content)).toContain('is stale');
  await vi.advanceTimersByTimeAsync(1);
  const stale = await call({});
  expect(stale.structuredContent).toMatchObject({
    reports: [{ reportId: '123-456' }],
    notice: expect.stringContaining('Last successful load'),
  });
  expect(fetch).toHaveBeenCalledTimes(8);
});
