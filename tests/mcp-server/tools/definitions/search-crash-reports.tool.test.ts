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
  const filtered = await call({ severity: 'serious' });
  const exclusion =
    'Excluded 1 report with unknown severity when filtering by severity, so the count is a minimum.';
  expect(filtered.structuredContent).toMatchObject({
    reportCount: 1,
    notice: expect.stringContaining(exclusion),
  });
  expect((filtered.structuredContent as { notice: string }).notice).not.toContain(
    'Severity is unknown',
  );
  expect(readerText(filtered.content)).toContain(exclusion);
  expect(readerText(filtered.content)).not.toContain('Severity is unknown');
});

it('echoes normalized make and model in effectiveQuery while matching across separators and case', async () => {
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '13781-8739',
          Make: 'MERCEDES BENZ',
          Model: 'C-CLASS',
          'Model Year': '2023',
          'Reporting Entity': 'Waymo LLC',
          State: 'CA',
          'Incident Date': 'JUN-2024',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: 'Vehicle encountered a motorcycle-crash ahead.',
        },
      ]),
    ),
  );
  const pair = await call({ make: 'Mercedes-Benz', model: 'C-Class', limit: 1 });
  expect(pair.structuredContent).toMatchObject({
    reportCount: 1,
    effectiveQuery: 'make=Mercedes-Benz model=C-Class',
  });
  expect(readerText(pair.content)).toContain('make=Mercedes-Benz model=C-Class');
  expect(readerText(pair.content)).not.toContain('MERCEDESBENZ');

  const padded = await call({
    make: '  Mercedes\u2013Benz\u00a0 ',
    model: '  C\u2013Class  ',
    limit: 1,
  });
  expect(padded.structuredContent).toMatchObject({
    reportCount: 1,
    effectiveQuery: 'make=Mercedes-Benz model=C-Class',
  });
  expect(readerText(padded.content)).toContain('make=Mercedes-Benz model=C-Class');

  const blank = await call({ make: ' \u00a0 ', model: '' });
  expect(blank.structuredContent).toMatchObject({
    reportCount: 1,
    effectiveQuery: 'All reports',
  });
  expect(readerText(blank.content)).toContain('All reports');

  const combined = await call({
    reportId: '  13781\u20138739-1  ',
    make: 'Mercedes-Benz',
    model: 'C-Class',
    modelYear: 2023,
    reportingEntity: '  Waymo\u00a0LLC  ',
    state: ' ca ',
    query: '  motorcycle\u2013crash  ',
    system: 'driver_assistance',
    severity: 'fatality',
    dateRange: { after: '2024-01-01', before: '2024-12-31' },
  });
  const expectedQuery =
    'reportId=13781-8739 make=Mercedes-Benz model=C-Class modelYear=2023 state=CA reportingEntity=Waymo LLC query=motorcycle-crash system=driver_assistance severity=fatality dateRange(after=2024-01-01, before=2024-12-31)';
  expect(combined.structuredContent).toMatchObject({
    reportCount: 1,
    effectiveQuery: expectedQuery,
  });
  expect(readerText(combined.content)).toContain(expectedQuery);
});

it('discloses reports with withheld narratives excluded by query without counting partially redacted narratives', async () => {
  const cbi = '[REDACTED, MAY CONTAIN CONFIDENTIAL BUSINESS INFORMATION]';
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '13781-17613',
          'Reporting Entity': 'Tesla, Inc.',
          Make: 'TESLA',
          Model: 'Model X',
          'Model Year': '2023',
          'Incident Date': 'NOV-2026',
          State: 'CA',
          'Crash With': 'Passenger Car',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        {
          'Report ID': '13781-16390',
          'Reporting Entity': 'Tesla, Inc.',
          Make: 'TESLA',
          Model: 'Model Y',
          'Model Year': '2026',
          'Incident Date': 'AUG-2026',
          State: 'CA',
          'Crash With': 'Motorcycle',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        {
          'Report ID': '13781-17554',
          'Reporting Entity': 'Tesla, Inc.',
          'Automation System Engaged?': 'ADS',
          Make: 'TESLA',
          Model: 'Model Y',
          'Model Year': '2026',
          'Incident Date': 'OCT-2026',
          State: 'TX',
          'Crash With': 'Pickup Truck',
          'Highest Injury Severity Alleged': 'Property Damage. No Injured Reported',
          Narrative:
            'Summary: Unoccupied Tesla Cybercab struck by pickup truck. Media Article: https://[XXX]',
          'Narrative - CBI?': ' ',
        },
        {
          'Report ID': '1306-17638',
          'Reporting Entity': 'Toyota Motor Engineering & Manufacturing',
          Make: 'LEXUS',
          Model: 'RZ',
          'Model Year': '2024',
          'Incident Date': 'NOV-2026',
          State: 'FL',
          'Crash With': 'Other Fixed Object',
          'Highest Injury Severity Alleged': 'Moderate W/ Hospitalization',
          Narrative: 'On November [XXX], 2026, vehicle contacted a concrete barrier on a freeway.',
          'Narrative - CBI?': ' ',
        },
      ]),
    ),
  );

  // Zero matches + 2 withheld narratives disclosed alongside zero-match guidance; partial redaction NOT counted
  const zero = await call({ make: 'Tesla', query: 'motorcycle' });
  expect(zero.structuredContent).toMatchObject({
    reportCount: 0,
    notice: expect.stringContaining(
      'Excluded 2 reports with no published narrative when filtering by query.',
    ),
  });
  expect((zero.structuredContent as { notice: string }).notice).toContain('No reports match.');
  expect(readerText(zero.content)).toContain(
    'Excluded 2 reports with no published narrative when filtering by query.',
  );
  expect(readerText(zero.content)).toContain('No reports match.');

  // Partially redacted narrative matches query while 2 withheld narratives are still disclosed
  const partialMatch = await call({ make: 'Tesla', query: 'cybercab' });
  expect(partialMatch.structuredContent).toMatchObject({
    reportCount: 1,
    reports: [{ reportId: '13781-17554' }],
    notice: expect.stringContaining(
      'Excluded 2 reports with no published narrative when filtering by query.',
    ),
  });
  expect(readerText(partialMatch.content)).toContain(
    'Excluded 2 reports with no published narrative when filtering by query.',
  );

  // Partially redacted Lexus narrative only — 0 missing narratives whether query matches or misses
  const lexusHit = await call({ make: 'Lexus', query: 'barrier' });
  expect(lexusHit.structuredContent).toMatchObject({ reportCount: 1 });
  expect((lexusHit.structuredContent as { notice: string }).notice).not.toContain(
    'no published narrative',
  );
  expect(readerText(lexusHit.content)).not.toContain('no published narrative');

  const lexusMiss = await call({ make: 'Lexus', query: 'motorcycle' });
  expect(lexusMiss.structuredContent).toMatchObject({ reportCount: 0 });
  expect((lexusMiss.structuredContent as { notice: string }).notice).not.toContain(
    'no published narrative',
  );
  expect(readerText(lexusMiss.content)).not.toContain('no published narrative');

  // Quote-only query emits no missing-narrative or severity exclusion counts
  const emptyQuotes = await call({
    make: 'Tesla',
    query: '""',
    severity: 'fatality',
    dateRange: { after: '2026-01-01' },
  });
  expect(emptyQuotes.structuredContent).toMatchObject({
    reportCount: 0,
    excludedUndated: 0,
    notice: expect.stringContaining('Supply words in query or omit it.'),
  });
  expect((emptyQuotes.structuredContent as { notice: string }).notice).not.toContain('Excluded');
  const emptyQuotesText = readerText(emptyQuotes.content);
  expect(emptyQuotesText).toContain('Supply words in query or omit it.');
  expect(emptyQuotesText).toContain('Excluded undated reports: 0');
  expect(emptyQuotesText).not.toContain('no published narrative');
  expect(emptyQuotesText).not.toContain('unknown severity');
  expect(emptyQuotesText).not.toContain('unknown incident month');
});

it('discloses unknown-severity exclusions for known severity filters and omits minimums notice for severity=unknown', async () => {
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '10-1',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Fatality',
        },
        {
          'Report ID': '10-2',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Serious',
        },
        {
          'Report ID': '10-3',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Unknown',
        },
        {
          'Report ID': '10-4',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': '',
        },
      ]),
    ),
  );

  const fatal = await call({ make: 'Tesla', severity: 'fatality' });
  const fatalNotice =
    'Excluded 2 reports with unknown severity when filtering by severity, so the count is a minimum.';
  expect(fatal.structuredContent).toMatchObject({
    reportCount: 1,
    severityCounts: {
      fatality: 1,
      serious: 0,
      moderate: 0,
      minor: 0,
      no_injury: 0,
      unknown: 0,
    },
    notice: expect.stringContaining(fatalNotice),
  });
  expect((fatal.structuredContent as { notice: string }).notice).not.toContain(
    'other severity counts are minimums',
  );
  expect(readerText(fatal.content)).toContain(fatalNotice);

  // severity="unknown" emits neither unknown-severity exclusion nor minimums notice
  const unknown = await call({ make: 'Tesla', severity: 'unknown' });
  expect(unknown.structuredContent).toMatchObject({
    reportCount: 2,
    severityCounts: {
      fatality: 0,
      serious: 0,
      moderate: 0,
      minor: 0,
      no_injury: 0,
      unknown: 2,
    },
  });
  const unknownNotice = (unknown.structuredContent as { notice: string }).notice;
  expect(unknownNotice).not.toContain('Severity is unknown');
  expect(unknownNotice).not.toContain('unknown severity');
  expect(unknownNotice).not.toContain('minimum');
  const unknownText = readerText(unknown.content);
  expect(unknownText).not.toContain('Severity is unknown');
  expect(unknownText).not.toContain('unknown severity');
  expect(unknownText).not.toContain('minimum');
});

it('rejects known mismatches first and reports unique count only when unknown exclusions overlap', async () => {
  const cbi = '[REDACTED, MAY CONTAIN CONFIDENTIAL BUSINESS INFORMATION]';
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        // Known match
        {
          'Report ID': '20-1',
          Make: 'TESLA',
          'Incident Date': 'JUN-2024',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: 'Collision involving a motorcycle.',
        },
        // Known pre-2024 date mismatch despite unknown severity and withheld narrative — must NOT be counted
        {
          'Report ID': '20-2',
          Make: 'TESLA',
          'Incident Date': 'DEC-2023',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        // Known non-fatality mismatch despite withheld narrative and missing date — must NOT be counted
        {
          'Report ID': '20-3',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Minor',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        // Known non-matching narrative despite unknown severity and missing date — must NOT be counted
        {
          'Report ID': '20-4',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: 'Collided with a guardrail.',
        },
        // Unknown narrative + unknown severity + undated (1 row excluded by all three)
        {
          'Report ID': '20-5',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        // Unknown narrative only (fatality, 2024)
        {
          'Report ID': '20-6',
          Make: 'TESLA',
          'Incident Date': 'JUL-2024',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        // Unknown severity only (matching narrative, 2024)
        {
          'Report ID': '20-7',
          Make: 'TESLA',
          'Incident Date': 'AUG-2024',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: 'Motorcycle crossed lane.',
        },
      ]),
    ),
  );

  // Overlapping exclusions across query (2), severity (2), dateRange (1) -> 3 unique reports
  const overlap = await call({
    make: 'Tesla',
    query: 'motorcycle',
    severity: 'fatality',
    dateRange: { after: '2024-01-01' },
  });
  expect(overlap.structuredContent).toMatchObject({
    reportCount: 1,
    excludedUndated: 1,
    reports: [{ reportId: '20-1' }],
  });
  const overlapNotice = (overlap.structuredContent as { notice: string }).notice;
  for (const snippet of [
    'Excluded 2 reports with no published narrative when filtering by query.',
    'Excluded 2 reports with unknown severity when filtering by severity, so the count is a minimum.',
    'Excluded 1 report with an unknown incident month.',
    'These exclusion counts overlap and cover 3 unique reports; do not sum them.',
  ]) {
    expect(overlapNotice).toContain(snippet);
    expect(readerText(overlap.content)).toContain(snippet);
  }

  // Offset past the end preserves exclusion + overlap notices alongside out-of-bounds guidance
  const pastEnd = await call({
    make: 'Tesla',
    query: 'motorcycle',
    severity: 'fatality',
    dateRange: { after: '2024-01-01' },
    offset: 5,
  });
  expect(pastEnd.structuredContent).toMatchObject({
    reportCount: 1,
    returned: 0,
    excludedUndated: 1,
  });
  expect(readerText(pastEnd.content)).toContain('3 unique reports');
  expect(readerText(pastEnd.content)).toContain('smaller offset');

  // Disjoint exclusions (missing narrative on one report, unknown severity on another) emit no overlap notice
  initNhtsaService();
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '21-1',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        {
          'Report ID': '21-2',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: 'Motorcycle crossed lane.',
        },
      ]),
    ),
  );
  const disjoint = await call({ make: 'Tesla', query: 'motorcycle', severity: 'fatality' });
  const disjointNotice = (disjoint.structuredContent as { notice: string }).notice;
  expect(disjoint.structuredContent).toMatchObject({ reportCount: 0 });
  expect(disjointNotice).toContain(
    'Excluded 1 report with no published narrative when filtering by query.',
  );
  expect(disjointNotice).toContain(
    'Excluded 1 report with unknown severity when filtering by severity, so the count is a minimum.',
  );
  expect(disjointNotice).toContain('No reports match.');
  expect(disjointNotice).not.toContain('overlap');
  expect(readerText(disjoint.content)).not.toContain('overlap');

  // Single unique overlapping report uses singular "1 unique report"
  initNhtsaService();
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '22-1',
          Make: 'TESLA',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
      ]),
    ),
  );
  const singleOverlap = await call({ make: 'Tesla', query: 'motorcycle', severity: 'fatality' });
  expect(singleOverlap.structuredContent).toMatchObject({
    reportCount: 0,
    notice: expect.stringContaining(
      'These exclusion counts overlap and cover 1 unique report; do not sum them.',
    ),
  });
  expect(readerText(singleOverlap.content)).toContain(
    'These exclusion counts overlap and cover 1 unique report; do not sum them.',
  );
});

it('counts a single excluded report in the singular', async () => {
  fetch.mockResolvedValueOnce(
    new Response(crashCsv([{}, { 'Report ID': '2-1', 'Incident Date': '' }])),
  );
  const result = await call({ dateRange: { after: '2022-01-01' } });
  const expected =
    'Excluded 1 report with an unknown incident month. Omit dateRange to include it.';
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining(expected),
  });
  expect(readerText(result.content)).toContain(expected);
});

it('qualifies the omit-dateRange guidance only when undated exclusions overlap query or severity', async () => {
  expect(searchCrashReports.output.shape.excludedUndated.description).toBe(
    'Reports not ruled out by other known filter values that were excluded because the incident month is unknown.',
  );

  const cbi = '[REDACTED, MAY CONTAIN CONFIDENTIAL BUSINESS INFORMATION]';
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        // Known match
        {
          'Report ID': '30-1',
          Make: 'TESLA',
          'Incident Date': 'JUN-2024',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: 'Collision involving a brake failure.',
        },
        // Two undated reports with unknown severity and withheld narratives (overlap dateRange + severity / query)
        {
          'Report ID': '30-2',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        {
          'Report ID': '30-3',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
      ]),
    ),
  );

  // Overlapping dateRange + severity (plural)
  const dateSeverity = await call({
    make: 'Tesla',
    severity: 'fatality',
    dateRange: { after: '2022-01-01', before: '2025-12-31' },
  });
  const pluralOverlap =
    'Excluded 2 reports with unknown incident months. Omit dateRange and any overlapping query or severity filters to include them.';
  expect(dateSeverity.structuredContent).toMatchObject({
    reportCount: 1,
    excludedUndated: 2,
    notice: expect.stringContaining(pluralOverlap),
  });
  expect((dateSeverity.structuredContent as { notice: string }).notice).not.toContain(
    'Omit dateRange to include',
  );
  expect(readerText(dateSeverity.content)).toContain(pluralOverlap);
  expect(readerText(dateSeverity.content)).not.toContain('Omit dateRange to include');

  // Non-overlapping dateRange alone keeps existing wording (plural)
  const dateOnly = await call({
    make: 'Tesla',
    dateRange: { after: '2022-01-01', before: '2025-12-31' },
  });
  const pluralDirect =
    'Excluded 2 reports with unknown incident months. Omit dateRange to include them.';
  expect(dateOnly.structuredContent).toMatchObject({
    reportCount: 1,
    excludedUndated: 2,
    notice: expect.stringContaining(pluralDirect),
  });
  expect(readerText(dateOnly.content)).toContain(pluralDirect);

  // Single overlapping dateRange + query uses singular "include it."
  initNhtsaService();
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '31-1',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
      ]),
    ),
  );
  const singleDateQuery = await call({
    make: 'Tesla',
    query: 'brake',
    dateRange: { after: '2024-01-01' },
  });
  const singularOverlap =
    'Excluded 1 report with an unknown incident month. Omit dateRange and any overlapping query or severity filters to include it.';
  expect(singleDateQuery.structuredContent).toMatchObject({
    reportCount: 0,
    excludedUndated: 1,
    notice: expect.stringContaining(singularOverlap),
  });
  expect(readerText(singleDateQuery.content)).toContain(singularOverlap);

  // Mixed: 1 undated overlapping + 1 undated non-overlapping still qualifies wording
  initNhtsaService();
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        {
          'Report ID': '32-1',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: 'Collision involving a brake failure.',
        },
        {
          'Report ID': '32-2',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: 'Collision involving a brake failure.',
        },
      ]),
    ),
  );
  const mixed = await call({
    make: 'Tesla',
    severity: 'fatality',
    dateRange: { after: '2024-01-01' },
  });
  expect(mixed.structuredContent).toMatchObject({
    reportCount: 0,
    excludedUndated: 2,
    notice: expect.stringContaining(pluralOverlap),
  });
  expect(readerText(mixed.content)).toContain(pluralOverlap);

  // 3-way disjoint exclusions keep direct "Omit dateRange to include it."
  initNhtsaService();
  fetch.mockResolvedValueOnce(
    new Response(
      crashCsv([
        // Excluded only by query (missing narrative)
        {
          'Report ID': '33-1',
          Make: 'TESLA',
          'Incident Date': 'JUN-2024',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: cbi,
          'Narrative - CBI?': 'Y',
        },
        // Excluded only by severity (unknown severity)
        {
          'Report ID': '33-2',
          Make: 'TESLA',
          'Incident Date': 'JUN-2024',
          'Highest Injury Severity Alleged': 'Unknown',
          Narrative: 'Collision involving a brake failure.',
        },
        // Excluded only by dateRange (undated, known matching severity & narrative)
        {
          'Report ID': '33-3',
          Make: 'TESLA',
          'Incident Date': '',
          'Highest Injury Severity Alleged': 'Fatality',
          Narrative: 'Collision involving a brake failure.',
        },
      ]),
    ),
  );
  const disjointThreeWay = await call({
    make: 'Tesla',
    query: 'brake',
    severity: 'fatality',
    dateRange: { after: '2024-01-01' },
  });
  const singularDirect =
    'Excluded 1 report with an unknown incident month. Omit dateRange to include it.';
  expect(disjointThreeWay.structuredContent).toMatchObject({
    reportCount: 0,
    excludedUndated: 1,
    notice: expect.stringContaining(singularDirect),
  });
  expect((disjointThreeWay.structuredContent as { notice: string }).notice).not.toContain(
    'overlap',
  );
  expect(readerText(disjointThreeWay.content)).toContain(singularDirect);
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
